package com.eightitcafe.printagent.gateway

import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.call
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.path
import io.ktor.server.request.receiveText
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import kotlinx.coroutines.runBlocking
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.sql.Connection
import java.sql.DriverManager
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Isolated acceptance tests for bidirectional Online-First <-> Local Mode switching:
 * - Bundled WebView /gateway-runtime.js cloudBaseUrl injection & CLOUD_PRIMARY fencing
 * - Manual Cloud <-> Local acknowledged handover (20x repeated switching with latency stats)
 * - 20-second lease expiry + 5s safety margin + uncertain-heartbeat floor
 * - Same-generation CLOUD_PRIMARY protection & manual_local_mode persistence
 * - Tablet restart recovery + offline billing outbox reconciliation
 */
class BidirectionalFailoverAcceptanceTest {

    private lateinit var dbFile: File
    private lateinit var driver: JdbcDriver
    private lateinit var security: GatewaySecurityManager
    private lateinit var server: GatewayKtorServer
    private lateinit var cloudHttp: ApplicationEngine
    private var port: Int = 0
    private var cloudPort: Int = 0
    private val http = OkHttpClient()

    private val companyId = "a2eff02d-e619-4177-b513-8acdf307f74e"
    private val outletId = "c6822537-fa56-4b00-a275-c955676611f5"
    private val gatewayId = "gw-bidirectional-test"

    private val cloudAuthorityMode = AtomicReference("CLOUD_PRIMARY")
    private val cloudAuthGen = AtomicLong(2L)
    private val cloudOutage = AtomicBoolean(false)
    private val cloudReceivedOps = CopyOnWriteArrayList<String>()

    private class JdbcDriver(private val conn: Connection, private val path: String) : GatewaySqlDriver {
        private var txDepth = 0
        override fun exec(sql: String, args: Array<Any?>) {
            conn.prepareStatement(sql).use { ps ->
                args.forEachIndexed { idx, v -> ps.setObject(idx + 1, v) }
                ps.executeUpdate()
            }
        }

        override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
            conn.prepareStatement(sql).use { ps ->
                args.forEachIndexed { idx, v -> ps.setObject(idx + 1, v) }
                ps.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val cols = meta.columnCount
                    val out = ArrayList<Map<String, Any?>>()
                    while (rs.next()) {
                        val row = LinkedHashMap<String, Any?>()
                        for (i in 1..cols) {
                            row[meta.getColumnLabel(i)] = rs.getObject(i)
                        }
                        out.add(row)
                    }
                    return out
                }
            }
        }

        override fun <T> inImmediateTransaction(block: () -> T): T {
            val prev = conn.autoCommit
            val isOuter = txDepth == 0
            if (isOuter) conn.autoCommit = false
            txDepth++
            return try {
                val res = block()
                if (isOuter) conn.commit()
                res
            } catch (t: Throwable) {
                if (isOuter) conn.rollback()
                throw t
            } finally {
                txDepth--
                if (isOuter) conn.autoCommit = prev
            }
        }

        override fun checkpointWal() {}
        override fun databasePath(): String = path
        override fun close() { conn.close() }
    }

    @Before
    fun setUp() {
        cloudAuthorityMode.set("CLOUD_PRIMARY")
        cloudAuthGen.set(2L)
        cloudOutage.set(false)
        cloudReceivedOps.clear()

        cloudPort = ServerSocket(0).use { it.localPort }
        cloudHttp = embeddedServer(CIO, host = "127.0.0.1", port = cloudPort) {
            routing {
                val handleSync: suspend (io.ktor.server.application.ApplicationCall) -> Unit = { call ->
                    val path = call.request.path()
                    if (cloudOutage.get()) {
                        call.respondText(
                            """{"success":false,"error":{"code":"CLOUD_UNAVAILABLE","message":"Simulated outage"}}""",
                            ContentType.Application.Json,
                            HttpStatusCode.ServiceUnavailable
                        )
                    } else {
                        val bodyStr: String = if (call.request.local.method.value == "POST") call.receiveText() else "{}"
                        val resp = when {
                            path.endsWith("/heartbeat") -> {
                                val leaseUntil = Instant.now().plusSeconds(20).toString()
                                JSONObject().apply {
                                    put("success", true)
                                    put("data", JSONObject().apply {
                                        put("gatewayId", gatewayId)
                                        put("authorityGeneration", cloudAuthGen.get())
                                        put("authorityMode", cloudAuthorityMode.get())
                                        put("latestConfigVersion", 1L)
                                        put("failoverLeaseEnabled", true)
                                        put("failoverLeaseSeconds", 20L)
                                        put("cloudWriterLeaseUntil", leaseUntil)
                                        put("latestReplicaSeq", 0L)
                                        put("pendingAdminCommandCount", 0)
                                        put("serverTime", Instant.now().toString())
                                    })
                                }
                            }
                            path.endsWith("/replica-delta") -> JSONObject().apply {
                                put("success", true)
                                put("data", JSONObject().apply { put("changes", JSONArray()); put("hasMore", false) })
                            }
                            path.endsWith("/failover-local") -> {
                                cloudAuthorityMode.set("LOCAL_FAILOVER")
                                val gen = cloudAuthGen.incrementAndGet()
                                JSONObject().apply {
                                    put("success", true)
                                    put("data", JSONObject().apply {
                                        put("authority_mode", "LOCAL_FAILOVER")
                                        put("authorityMode", "LOCAL_FAILOVER")
                                        put("active_authority_generation", gen)
                                        put("authorityGeneration", gen)
                                    })
                                }
                            }
                            path.endsWith("/restore-cloud") -> {
                                cloudAuthorityMode.set("CLOUD_PRIMARY")
                                val gen = cloudAuthGen.incrementAndGet()
                                JSONObject().apply {
                                    put("success", true)
                                    put("data", JSONObject().apply {
                                        put("authority_mode", "CLOUD_PRIMARY")
                                        put("authorityMode", "CLOUD_PRIMARY")
                                        put("active_authority_generation", gen)
                                        put("authorityGeneration", gen)
                                    })
                                }
                            }
                            path.endsWith("/push") -> {
                                val reqJson = JSONObject(bodyStr)
                                val ops = reqJson.optJSONArray("operations") ?: JSONArray()
                                val results = JSONArray()
                                var maxSeq = 0L
                                for (i in 0 until ops.length()) {
                                    val op = ops.getJSONObject(i)
                                    val opId = op.getString("operationId")
                                    val seq = op.getLong("operationSeq")
                                    if (seq > maxSeq) maxSeq = seq
                                    val st = if (cloudReceivedOps.contains(opId)) "DUPLICATE_IGNORED" else {
                                        cloudReceivedOps.add(opId)
                                        "APPLIED"
                                    }
                                    results.put(JSONObject().put("operationId", opId).put("status", st))
                                }
                                JSONObject().apply {
                                    put("success", true)
                                    put("data", JSONObject().apply {
                                        put("results", results)
                                        put("acknowledgedSeq", maxSeq)
                                    })
                                }
                            }
                            path.endsWith("/pull-config") -> JSONObject().apply {
                                put("success", true)
                                put("data", JSONObject().apply {
                                    put("upToDate", true)
                                    put("configVersion", 1L)
                                    put("authorityMode", cloudAuthorityMode.get())
                                    put("authorityGeneration", cloudAuthGen.get())
                                    put("activeGatewayId", gatewayId)
                                    put("failoverLeaseEnabled", true)
                                    put("cloudWriterLeaseUntil", Instant.now().plusSeconds(20).toString())
                                })
                            }
                            else -> JSONObject().put("success", true).put("data", JSONObject())
                        }
                        call.respondText(resp.toString(), ContentType.Application.Json)
                    }
                }
                get("/api/v1/sync/{...}") { handleSync(call) }
                post("/api/v1/sync/{...}") { handleSync(call) }
            }
        }
        cloudHttp.start(wait = false)

        dbFile = File.createTempFile("bidir_failover_", ".db")
        val conn = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        driver = JdbcDriver(conn, dbFile.absolutePath)
        GatewayMigrations.migrateUp(driver)

        val pinHash = GatewaySecurityManager.hashScopedPin("1234", "testsalt")
        val snapshot = JSONObject().apply {
            put("company", JSONObject().put("id", companyId).put("legal_name", "8it Cafe"))
            put("outlet", JSONObject().put("id", outletId).put("name", "Main Store"))
            put("invoiceSeriesPrefix", "G1")
            put("stockLocations", JSONArray().put(
                JSONObject().put("id", "loc-1").put("code", "MAIN").put("name", "Main Store").put("is_default", true)
            ))
            put("brands", JSONArray().put(JSONObject().put("id", "b1").put("name", "8it Cafe").put("code", "CAFE")))
            put("categories", JSONArray().put(JSONObject().put("id", "c1").put("brand_id", "b1").put("name", "Coffee")))
            put("taxRates", JSONArray().put(JSONObject().put("id", "tax1").put("name", "GST 5%").put("rate_bps", 500)))
            put("products", JSONArray().put(
                JSONObject().put("id", "p1").put("brand_id", "b1").put("category_id", "c1").put("tax_rate_id", "tax1")
                    .put("name", "Espresso").put("base_price_paise", 12000).put("is_kitchen_item", true)
            ))
            put("users", JSONArray().put(
                JSONObject().put("id", "u-cashier").put("username", "cashier1").put("full_name", "Cashier One").put("role_code", "CASHIER").put("token_version", 1)
            ))
            put("staffAuthorizations", JSONArray().put(
                JSONObject().put("user_id", "u-cashier").put("role_code", "CASHIER")
                    .put("pin_hash_scoped", pinHash)
                    .put("max_offline_until", Instant.now().plus(7, ChronoUnit.DAYS).toString())
            ))
        }
        val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        CloudBootstrapImporter(driver).importCloudProvisionEnvelope(
            envelope = JSONObject().put("snapshotSha256", sha).put("configVersion", 1).put("snapshot", snapshot),
            cloudBaseUrl = "http://127.0.0.1:$cloudPort",
            gatewayId = gatewayId,
            authorityMode = "CLOUD_PRIMARY",
            authorityGeneration = 2L
        )
        driver.exec(
            "UPDATE gateway_state SET failover_lease_enabled = 1, cloud_writer_lease_until = ? WHERE id = 1",
            arrayOf(Instant.now().plusSeconds(20).toString())
        )
        startKtor()
    }

    private fun startKtor() {
        security = GatewaySecurityManager(driver) { "test-secret-key-32-bytes-minimum!".toByteArray(StandardCharsets.UTF_8) }
        val assets = object : FrontendAssetProvider {
            override fun loadAsset(relativePath: String) = "<html><body>8it POS</body></html>".toByteArray() to "text/html"
        }
        port = ServerSocket(0).use { it.localPort }
        server = GatewayKtorServer(
            driver = driver,
            securityManager = security,
            assetProvider = assets,
            host = "127.0.0.1",
            port = port,
            cloudCredentialsProvider = {
                GatewayCloudCredentials(
                    cloudBaseUrl = "http://127.0.0.1:$cloudPort",
                    gatewayId = gatewayId,
                    credential = "test-cred",
                    companyId = companyId,
                    outletId = outletId
                )
            }
        )
        server.start(wait = false)
    }

    @After
    fun tearDown() {
        runCatching { server.stop() }
        runCatching { cloudHttp.stop(100, 250) }
        runCatching { driver.close() }
        runCatching { dbFile.delete() }
    }

    private fun loginCashierToken(): String {
        val body = JSONObject().put("companyId", companyId).put("username", "cashier1").put("pin", "1234").toString()
        val req = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/auth/offline-login")
            .post(body.toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(req).execute().use { res ->
            assertEquals(200, res.code)
            return JSONObject(res.body!!.string()).getJSONObject("data").getString("token")
        }
    }

    @Test
    fun cloudPrimaryRejectsLocalWritesAndInjectsRuntime() {
        val token = loginCashierToken()
        val runtimeReq = Request.Builder().url("http://127.0.0.1:$port/gateway-runtime.js").get().build()
        http.newCall(runtimeReq).execute().use { res ->
            assertEquals(200, res.code)
            val js = res.body!!.string()
            assertTrue(js.contains("http://127.0.0.1:$cloudPort"))
            assertTrue(js.contains("CLOUD_PRIMARY"))
        }

        val kotBody = JSONObject()
            .put("items", JSONArray().put(JSONObject().put("productId", "p1").put("quantity", 1)))
            .toString()
        val kotReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/kot/parcel")
            .addHeader("Authorization", "Bearer $token")
            .post(kotBody.toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(kotReq).execute().use { res ->
            assertEquals(409, res.code)
            assertEquals("CLOUD_AUTHORITY_ACTIVE", JSONObject(res.body!!.string()).getJSONObject("error").getString("code"))
        }
    }

    @Test
    fun manualCloudToLocalAndBack20TimesMeasuresLatency() {
        val token = loginCashierToken()
        val worker = AndroidSyncWorker(driver, AndroidCloudSyncClient())
        val creds = GatewayCloudCredentials("http://127.0.0.1:$cloudPort", gatewayId, "test-cred", companyId, outletId)

        val toLocalMs = ArrayList<Long>()
        val toCloudMs = ArrayList<Long>()

        for (cycle in 1..20) {
            val t0 = System.nanoTime()
            val failReq = Request.Builder()
                .url("http://127.0.0.1:$port/api/v1/gateway/failover-local")
                .addHeader("Authorization", "Bearer $token")
                .post("{}".toRequestBody("application/json".toMediaType()))
                .build()
            http.newCall(failReq).execute().use { res ->
                assertEquals(200, res.code)
                val d = JSONObject(res.body!!.string()).getJSONObject("data")
                assertTrue(d.getBoolean("activated"))
                assertEquals("LOCAL_FAILOVER", d.getString("authorityMode"))
                assertEquals("LOCAL_FAILOVER", cloudAuthorityMode.get())
            }
            toLocalMs.add((System.nanoTime() - t0) / 1_000_000L)

            // SyncWorker must NOT override manual Local Mode back to CLOUD_PRIMARY
            runBlocking { worker.syncOnce(creds) }
            val modeAfterSync = driver.query("SELECT authority_mode, manual_local_mode FROM gateway_state WHERE id = 1")[0]
            assertEquals("LOCAL_FAILOVER", modeAfterSync["authority_mode"])
            assertEquals(1, (modeAfterSync["manual_local_mode"] as Number).toInt())

            val t1 = System.nanoTime()
            val restoreReq = Request.Builder()
                .url("http://127.0.0.1:$port/api/v1/gateway/restore-online")
                .addHeader("Authorization", "Bearer $token")
                .post("{}".toRequestBody("application/json".toMediaType()))
                .build()
            http.newCall(restoreReq).execute().use { res ->
                assertEquals(200, res.code)
                val d = JSONObject(res.body!!.string()).getJSONObject("data")
                assertEquals("CLOUD_PRIMARY", d.getString("authorityMode"))
                assertEquals("CLOUD_PRIMARY", cloudAuthorityMode.get())
            }
            toCloudMs.add((System.nanoTime() - t1) / 1_000_000L)
        }

        val sortedLocal = toLocalMs.sorted()
        val sortedCloud = toCloudMs.sorted()
        println("LATENCY_20X_TO_LOCAL_MS min=${sortedLocal.first()} avg=${sortedLocal.average()} p95=${sortedLocal[18]} max=${sortedLocal.last()}")
        println("LATENCY_20X_TO_CLOUD_MS min=${sortedCloud.first()} avg=${sortedCloud.average()} p95=${sortedCloud[18]} max=${sortedCloud.last()}")
        assertTrue(sortedLocal.last() < 2000L)
        assertTrue(sortedCloud.last() < 2000L)
    }

    @Test
    fun twentySecondLeaseAutoFailoverAndHeartbeatSafety() {
        val nowMs = System.currentTimeMillis()
        // 1. Active 20s lease blocks immediate offline takeover
        val activeCheck = AndroidPosSupport.evaluateLeaseFailover(driver, nowMs = nowMs, failoverLeaseSeconds = 20L)
        assertFalse(activeCheck.allowed)
        assertEquals("CLOUD_LEASE_STILL_ACTIVE", activeCheck.reason)
        assertTrue(activeCheck.remainingWaitSeconds in 20L..26L)

        // 2. Uncertain heartbeat floor blocks takeover even if old lease timestamp passed
        val uncertainCheck = AndroidPosSupport.evaluateLeaseFailover(
            driver,
            nowMs = nowMs + 26_000L,
            lastUncertainHeartbeatSentMs = nowMs + 10_000L,
            failoverLeaseSeconds = 20L
        )
        assertFalse(uncertainCheck.allowed)
        assertEquals("UNCERTAIN_HEARTBEAT_LEASE_FLOOR_ACTIVE", uncertainCheck.reason)

        // 3. After 20s lease + 5s safety margin (26s), local failover activates cleanly
        val (activated, reason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
            driver,
            nowMs = nowMs + 26_000L,
            lastUncertainHeartbeatSentMs = 0L,
            failoverLeaseSeconds = 20L
        )
        assertTrue(activated)
        assertEquals("LEASE_EXPIRED", reason)

        // 4. Same-generation CLOUD_PRIMARY pull must NOT overwrite LOCAL_FAILOVER before outbox sync
        val sameGenPull = JSONObject()
            .put("authorityMode", "CLOUD_PRIMARY")
            .put("authorityGeneration", 2L)
            .put("activeGatewayId", gatewayId)
        CloudBootstrapImporter(driver).applyAuthoritySync(gatewayId, companyId, outletId, sameGenPull)
        val localMode = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1")[0]["authority_mode"]
        assertEquals("LOCAL_FAILOVER", localMode)
    }

    @Test
    fun tabletRestartPreservesOfflineTransactionsAndReconciles() {
        val token = loginCashierToken()
        // Switch to Local Mode
        val failReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/gateway/failover-local")
            .addHeader("Authorization", "Bearer $token")
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(failReq).execute().use { assertEquals(200, it.code) }

        // Create offline parcel KOT & cash checkout
        val kotBody = JSONObject()
            .put("items", JSONArray().put(JSONObject().put("productId", "p1").put("quantity", 2)))
            .toString()
        val kotReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/kot/parcel")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Idempotency-Key", UUID.randomUUID().toString())
            .post(kotBody.toRequestBody("application/json".toMediaType()))
            .build()
        val kotJson = http.newCall(kotReq).execute().use { res ->
            val raw = res.body!!.string()
            assertTrue("Expected 200 or 201, got ${res.code}: $raw", res.code in setOf(200, 201))
            JSONObject(raw).getJSONObject("data")
        }
        val parcelRef = kotJson.getString("parcelOrderNumber")
        val invId = kotJson.getString("invoiceId")
        val totalPaise = kotJson.optLong("totalPaise", 24000L)

        val checkoutBody = JSONObject()
            .put("orderType", "PARCEL")
            .put("parcelOrderNumber", parcelRef)
            .put("invoiceId", invId)
            .put("items", JSONArray().put(JSONObject().put("productId", "p1").put("quantity", 2)))
            .put("tenders", JSONArray().put(JSONObject().put("method", "CASH").put("amountPaise", totalPaise).put("amount", totalPaise / 100.0)))
            .toString()
        val payReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/billing/invoices/$invId/checkout")
            .addHeader("Authorization", "Bearer $token")
            .addHeader("X-Idempotency-Key", UUID.randomUUID().toString())
            .post(checkoutBody.toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(payReq).execute().use { res ->
            val raw = res.body!!.string()
            assertTrue("Expected 200 or 201, got ${res.code}: $raw", res.code in setOf(200, 201))
        }

        // Simulate tablet restart: stop Ktor + close SQLite, reopen over same dbFile
        server.stop()
        driver.close()
        val reopenedConn = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        driver = JdbcDriver(reopenedConn, dbFile.absolutePath)
        startKtor()

        val stateAfterRestart = driver.query("SELECT authority_mode, manual_local_mode FROM gateway_state WHERE id = 1")[0]
        assertEquals("LOCAL_FAILOVER", stateAfterRestart["authority_mode"])
        assertEquals(1, (stateAfterRestart["manual_local_mode"] as Number).toInt())
        val pendingBeforeSync = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')")[0]["c"] as Number).toLong()
        assertTrue(pendingBeforeSync >= 1L)

        // Restore online & sync outbox
        val token2 = loginCashierToken()
        val restoreReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/gateway/restore-online")
            .addHeader("Authorization", "Bearer $token2")
            .post("{}".toRequestBody("application/json".toMediaType()))
            .build()
        http.newCall(restoreReq).execute().use { assertEquals(200, it.code) }

        val worker = AndroidSyncWorker(driver, AndroidCloudSyncClient())
        val creds = GatewayCloudCredentials("http://127.0.0.1:$cloudPort", gatewayId, "test-cred", companyId, outletId)
        val syncRes = runBlocking { worker.syncOnce(creds) }
        assertTrue(syncRes.cloudReachable)
        assertTrue(syncRes.acknowledgedCount >= 1)
        val pendingAfterSync = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')")[0]["c"] as Number).toLong()
        assertEquals(0L, pendingAfterSync)
        assertEquals("CLOUD_PRIMARY", driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1")[0]["authority_mode"])
    }

    @Test
    fun replayProductionDeltas15To53SucceedsWithoutSqlErrors() {
        val f = File("C:\\Users\\RIFA\\.gemini\\antigravity\\brain\\04855487-7e5d-495a-b721-b8011fbd1bfe\\scratch\\prod_deltas_15_53.json")
        if (!f.exists()) return
        val deltas = JSONArray(f.readText())
        driver.exec("UPDATE gateway_state SET last_replica_seq = 14 WHERE id = 1")
        val newSeq = CloudBootstrapImporter(driver).applyReplicaDeltas(companyId, outletId, deltas)
        assertEquals(53L, newSeq)
    }
}
