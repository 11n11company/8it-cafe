package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.sql.Connection
import java.sql.DriverManager
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Real SQLite JDBC driver in WAL mode (synchronous=FULL, foreign_keys=ON) for Phase B tests.
 */
class JdbcGatewaySqlDriver(private val dbFile: File) : GatewaySqlDriver {
    private var conn: Connection = openConn()

    private fun openConn(): Connection {
        dbFile.parentFile?.mkdirs()
        val c = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        c.createStatement().use { st ->
            st.execute("PRAGMA journal_mode=WAL")
            st.execute("PRAGMA synchronous=FULL")
            st.execute("PRAGMA foreign_keys=ON")
            st.execute("PRAGMA busy_timeout=5000")
        }
        return c
    }

    private fun ensureOpen(): Connection {
        if (conn.isClosed) conn = openConn()
        return conn
    }

    @Synchronized
    override fun exec(sql: String, args: Array<Any?>) {
        val c = ensureOpen()
        c.prepareStatement(sql).use { ps ->
            for (i in args.indices) ps.setObject(i + 1, args[i])
            ps.execute()
        }
    }

    @Synchronized
    override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
        val c = ensureOpen()
        val list = mutableListOf<Map<String, Any?>>()
        c.prepareStatement(sql).use { ps ->
            for (i in args.indices) ps.setObject(i + 1, args[i])
            ps.executeQuery().use { rs ->
                val meta = rs.metaData
                val colCount = meta.columnCount
                while (rs.next()) {
                    val row = linkedMapOf<String, Any?>()
                    for (i in 1..colCount) {
                        row[meta.getColumnLabel(i)] = rs.getObject(i)
                    }
                    list.add(row)
                }
            }
        }
        return list
    }

    private var txDepth = 0

    @Synchronized
    override fun <T> inImmediateTransaction(block: () -> T): T {
        val c = ensureOpen()
        if (txDepth > 0) {
            txDepth++
            return try {
                block()
            } finally {
                txDepth--
            }
        }
        c.createStatement().use { it.execute("BEGIN IMMEDIATE") }
        txDepth = 1
        return try {
            val res = block()
            c.createStatement().use { it.execute("COMMIT") }
            res
        } catch (e: Throwable) {
            try { c.createStatement().use { it.execute("ROLLBACK") } } catch (_: Throwable) {}
            throw e
        } finally {
            txDepth = 0
        }
    }

    @Synchronized
    override fun checkpointWal() {
        ensureOpen().createStatement().use { it.execute("PRAGMA wal_checkpoint(TRUNCATE)") }
    }

    override fun databasePath(): String = dbFile.absolutePath

    @Synchronized
    override fun close() {
        if (!conn.isClosed) conn.close()
    }
}

class LocalDirFrontendAssetProvider(private val rootDir: File) : FrontendAssetProvider {
    override fun loadAsset(relativePath: String): Pair<ByteArray, String>? {
        val f = File(rootDir, relativePath.trimStart('/'))
        if (!f.exists() || !f.isFile) return null
        val mime = when {
            f.name.endsWith(".html") -> "text/html; charset=utf-8"
            f.name.endsWith(".js") -> "application/javascript; charset=utf-8"
            f.name.endsWith(".css") -> "text/css; charset=utf-8"
            else -> "application/octet-stream"
        }
        return f.readBytes() to mime
    }
}

class PhaseBGatewaySuiteTest {

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun buildValidSnapshotEnvelope(companyId: String, outletId: String, gatewayId: String, username: String, pin: String, expired: Boolean = false): String {
        val pinHash = GatewaySecurityManager.hashScopedPin(pin, "salt123")
        val maxUntil = if (expired) Instant.now().minus(1, ChronoUnit.HOURS).toString() else Instant.now().plus(24, ChronoUnit.HOURS).toString()
        val snapshot = JSONObject().apply {
            put("gateway", JSONObject().apply {
                put("gatewayId", gatewayId)
                put("companyId", companyId)
                put("outletId", outletId)
                put("gatewayName", "Android Tablet Gateway")
                put("gatewaySeries", "G1")
                put("cloudBaseUrl", "https://8it-cafe-production.up.railway.app")
                put("authorityGeneration", 1)
                put("configVersion", 2)
                put("authorityMode", "HYBRID_ACTIVE")
            })
            put("staffOfflineAuth", JSONArray().apply {
                put(JSONObject().apply {
                    put("userId", UUID.randomUUID().toString())
                    put("companyId", companyId)
                    put("outletId", outletId)
                    put("username", username)
                    put("fullName", "Cashier One")
                    put("roleCode", "ADMIN")
                    put("tokenVersion", 1)
                    put("pinHashScoped", pinHash)
                    put("maxOfflineUntil", maxUntil)
                    put("isRevoked", false)
                })
            })
            put("tables", JSONArray().apply {
                put(JSONObject().apply {
                    put("id", UUID.randomUUID().toString())
                    put("tableNumber", 1)
                    put("name", "Table 1")
                    put("billingGroupCount", 2)
                })
            })
        }
        val canonical = snapshot.toString()
        return JSONObject().apply {
            put("snapshot", snapshot)
            put("canonicalPayload", canonical)
            put("snapshotSha256", sha256Hex(canonical.toByteArray(StandardCharsets.UTF_8)))
        }.toString()
    }

    @Test
    fun `1-14 embedded Ktor server, bundled frontend, concurrent HTTP, WS auth, SQLite WAL, migrations, sequences, PIN, snapshot & isolation`() = runBlocking {
        val tempDir = File(System.getProperty("java.io.tmpdir"), "pB-suite-${UUID.randomUUID()}")
        tempDir.mkdirs()
        val dbFile = File(tempDir, "gateway.db")
        val driver = JdbcGatewaySqlDriver(dbFile)
        try {
            // 5 & 6. Schema initialization + migration rollback safety
            GatewayMigrations.migrateUp(driver)
            val migRows = driver.query("SELECT COUNT(*) AS c FROM gateway_schema_migrations")
            assertEquals(GatewayMigrations.ALL.size.toLong(), (migRows[0]["c"] as Number).toLong())

            var rolledBack = false
            try {
                driver.inImmediateTransaction {
                    driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b1', 'c1', '8it', '8IT')")
                    throw IllegalStateException("Simulated migration failure")
                }
            } catch (_: IllegalStateException) { rolledBack = true }
            assertTrue(rolledBack)
            assertEquals(0L, (driver.query("SELECT COUNT(*) AS c FROM brands")[0]["c"] as Number).toLong())

            // 13 & 14. Snapshot import & invalid checksum rejection
            val importer = ProvisioningSnapshotImporter(driver)
            val companyId = UUID.randomUUID().toString()
            val outletId = UUID.randomUUID().toString()
            val gatewayId = UUID.randomUUID().toString()

            val badEnvelope = JSONObject(buildValidSnapshotEnvelope(companyId, outletId, gatewayId, "admin1", "1234")).apply {
                put("snapshotSha256", "0000deadbeef")
            }.toString()
            var checksumRejected = false
            try { importer.importSnapshot(badEnvelope) } catch (e: GatewaySecurityException) {
                checksumRejected = e.code == "SNAPSHOT_CHECKSUM_MISMATCH"
            }
            assertTrue(checksumRejected)

            importer.importSnapshot(buildValidSnapshotEnvelope(companyId, outletId, gatewayId, "admin1", "1234"))

            // 7 & 8. Atomic business record + outbox insertion & 12 concurrent invoice sequences
            val alloc = GatewaySequenceAllocator(driver)
            val seqResults = (1..12).map {
                async {
                    val invNum = alloc.allocateNextInvoiceNumber(companyId, "G1", "20261226")
                    val invId = UUID.randomUUID().toString()
                    driver.inImmediateTransaction {
                        driver.exec(
                            """INSERT INTO invoices (id, company_id, invoice_number, financial_year, cashier_id, subtotal_gross_paise, total_taxable_paise, grand_total_paise, created_at)
                               VALUES (?, ?, ?, '2026-27', 'u1', 10000, 10000, 10500, datetime('now'))""",
                            arrayOf(invId, companyId, invNum)
                        )
                        driver.exec(
                            """INSERT INTO sync_outbox (operation_id, gateway_id, company_id, outlet_id, authority_generation, aggregate_type, aggregate_id, operation_type, payload_json, payload_sha256, created_at)
                               VALUES (?, ?, ?, ?, 1, 'INVOICE', ?, 'INVOICE_BUNDLE_SYNC', '{}', 'abc', datetime('now'))""",
                            arrayOf(UUID.randomUUID().toString(), gatewayId, companyId, outletId, invId)
                        )
                    }
                    invNum
                }
            }.awaitAll()
            assertEquals(12, seqResults.toSet().size)
            assertTrue(seqResults.contains("INV-G1-20261226-00001"))
            assertTrue(seqResults.contains("INV-G1-20261226-00012"))

            // 1-4 & 10-12. Start embedded Ktor server with bundled frontend/dist + concurrent HTTP + WS + auth + tenant isolation
            val frontendDist = File("src/main/assets/frontend")
            val assetProvider = LocalDirFrontendAssetProvider(frontendDist)
            val secMgr = GatewaySecurityManager(driver) { "test-gateway-hmac-secret-32-bytes!".toByteArray() }
            val port = freePort()
            val server = GatewayKtorServer(driver, secMgr, assetProvider, "127.0.0.1", port)
            server.start(wait = false)
            try {
                val client = OkHttpClient()
                val base = "http://127.0.0.1:$port"

                // Bundled offline frontend HTML + gateway-runtime.js
                val idxRes = client.newCall(Request.Builder().url("$base/admin/dashboard").build()).execute()
                assertEquals(200, idxRes.code)
                assertTrue(idxRes.body!!.string().contains("__8IT_GATEWAY_RUNTIME__"))

                // Concurrent HTTP requests
                val healthResponses = (1..10).map {
                    async { client.newCall(Request.Builder().url("$base/api/v1/health").build()).execute().code }
                }.awaitAll()
                assertTrue(healthResponses.all { it == 200 })

                // Unauthorized LAN access rejection
                val unauthDiag = client.newCall(Request.Builder().url("$base/api/v1/gateway/diagnostics").build()).execute()
                assertEquals(401, unauthDiag.code)

                // Company isolation on offline login
                val wrongCo = client.newCall(
                    Request.Builder().url("$base/api/v1/auth/offline-login")
                        .post("""{"username":"admin1","pin":"1234","companyId":"other-co"}""".toRequestBody("application/json".toMediaType()))
                        .build()
                ).execute()
                assertEquals(403, wrongCo.code)

                // Valid offline PIN login
                val loginRes = client.newCall(
                    Request.Builder().url("$base/api/v1/auth/offline-login")
                        .post("""{"username":"admin1","pin":"1234"}""".toRequestBody("application/json".toMediaType()))
                        .build()
                ).execute()
                assertEquals(200, loginRes.code)
                val token = JSONObject(loginRes.body!!.string()).getJSONObject("data").getString("token")

                // Authenticated diagnostics
                val authDiag = client.newCall(
                    Request.Builder().url("$base/api/v1/gateway/diagnostics").header("Authorization", "Bearer $token").build()
                ).execute()
                assertEquals(200, authDiag.code)
                assertEquals(12L, JSONObject(authDiag.body!!.string()).getJSONObject("data").getLong("pendingOutbox"))

                // Authenticated WebSocket connection
                val wsLatch = CountDownLatch(1)
                var wsConnectedMsg: String? = null
                val ws = client.newWebSocket(
                    Request.Builder().url("ws://127.0.0.1:$port/ws?ticket=$token").build(),
                    object : WebSocketListener() {
                        override fun onMessage(webSocket: WebSocket, text: String) {
                            wsConnectedMsg = text
                            wsLatch.countDown()
                        }
                    }
                )
                assertTrue(wsLatch.await(3, TimeUnit.SECONDS))
                assertTrue(wsConnectedMsg!!.contains("connected"))
                ws.close(1000, "ok")
            } finally {
                server.stop()
            }

            // 9, 18, 19. Encrypted backup, stale restore guard, and crash/restart recovery
            val aesKey = MessageDigest.getInstance("SHA-256").digest("test-aes-256-key".toByteArray())
            val backupMgr = GatewayBackupManager(driver, aesKey)
            val backupDir = File(tempDir, "backups")
            val bRes = backupMgr.createEncryptedBackup(backupDir, "t1")
            assertEquals(12L, bRes.invoiceCount)

            // Add 13th invoice -> restoring older t1 backup without override must be rejected
            val inv13 = UUID.randomUUID().toString()
            driver.inImmediateTransaction {
                driver.exec(
                    """INSERT INTO invoices (id, company_id, invoice_number, financial_year, cashier_id, subtotal_gross_paise, total_taxable_paise, grand_total_paise, created_at)
                       VALUES (?, ?, 'INV-G1-20261226-00013', '2026-27', 'u1', 10000, 10000, 10500, datetime('now'))""",
                    arrayOf(inv13, companyId)
                )
            }
            var staleRejected = false
            try {
                backupMgr.restoreEncryptedBackup(bRes.backupFile, bRes.manifestFile, dbFile, allowOverwriteNewerData = false)
            } catch (e: GatewaySecurityException) {
                staleRejected = e.code == "STALE_BACKUP_REJECTED"
            }
            assertTrue(staleRejected)

            // Re-open driver (simulating tablet restart) -> all 13 invoices + 12 pending outbox records survive
            driver.close()
            val reopened = JdbcGatewaySqlDriver(dbFile)
            assertEquals(13L, (reopened.query("SELECT COUNT(*) AS c FROM invoices")[0]["c"] as Number).toLong())
            assertEquals(12L, (reopened.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status='PENDING'")[0]["c"] as Number).toLong())
            reopened.close()
        } finally {
            driver.close()
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `20 financial parity matches Node-js reference fixtures across GST, inclusive tax, discounts, rounding, split tenders & drawer variance`() {
        val fixturesFile = File("src/test/resources/financial_parity_fixtures.json")
        assertTrue("financial_parity_fixtures.json must exist", fixturesFile.exists())
        val arr = JSONArray(fixturesFile.readText())
        assertTrue(arr.length() >= 4)

        for (i in 0 until arr.length()) {
            val f = arr.getJSONObject(i)
            val linesArr = f.getJSONArray("lines")
            val lines = (0 until linesArr.length()).map { idx ->
                val l = linesArr.getJSONObject(idx)
                ParityLineRequest(
                    unitPricePaise = l.getLong("unitPricePaise"),
                    quantity = l.getInt("quantity"),
                    gstRateBps = l.getInt("gstRateBps"),
                    isInclusive = l.getBoolean("isInclusive")
                )
            }
            val actual = FinancialParityEngine.calculateInvoiceTotals(
                lines = lines,
                discountPaise = f.getLong("discountPaise"),
                isInterstate = f.getBoolean("isInterstate")
            )
            val exp = f.getJSONObject("expected")
            val name = f.getString("name")
            assertEquals("$name grossPaise", exp.getLong("grossPaise"), actual.grossPaise)
            assertEquals("$name taxablePaise", exp.getLong("taxablePaise"), actual.taxablePaise)
            assertEquals("$name cgstPaise", exp.getLong("cgstPaise"), actual.cgstPaise)
            assertEquals("$name sgstPaise", exp.getLong("sgstPaise"), actual.sgstPaise)
            assertEquals("$name igstPaise", exp.getLong("igstPaise"), actual.igstPaise)
            assertEquals("$name roundingPaise", exp.getLong("roundingPaise"), actual.roundingPaise)
            assertEquals("$name grandTotalPaise", exp.getLong("grandTotalPaise"), actual.grandTotalPaise)
        }

        assertTrue(FinancialParityEngine.validateSplitTenders(65000L, listOf(30000L, 35000L)))
        assertFalse(FinancialParityEngine.validateSplitTenders(65000L, listOf(30000L, 30000L)))
        val (expectedCash, variance) = FinancialParityEngine.calculateCashDrawerVariance(100000L, 250000L, 20000L, 30000L, 295000L)
        assertEquals(300000L, expectedCash)
        assertEquals(-5000L, variance)
    }
}
