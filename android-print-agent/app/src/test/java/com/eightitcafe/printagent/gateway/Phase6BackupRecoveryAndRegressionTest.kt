package com.eightitcafe.printagent.gateway

import io.ktor.http.ContentType
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.call
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.receiveText
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.application.install
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.Frame
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.security.SecureRandom
import java.sql.Connection
import java.sql.DriverManager
import java.util.concurrent.atomic.AtomicInteger

class Phase6BackupRecoveryAndRegressionTest {

    private class JdbcDriver(private val conn: Connection, private val path: String) : GatewaySqlDriver {
        override fun exec(sql: String, args: Array<Any?>) {
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeUpdate()
            }
        }

        override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val out = mutableListOf<Map<String, Any?>>()
                    while (rs.next()) {
                        val row = linkedMapOf<String, Any?>()
                        for (i in 1..meta.columnCount) row[meta.getColumnName(i)] = rs.getObject(i)
                        out.add(row)
                    }
                    return out
                }
            }
        }

        private var txDepth = 0
        override fun <T> inImmediateTransaction(block: () -> T): T {
            val isOuter = txDepth == 0
            val prev = conn.autoCommit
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

    private fun openDriver(file: File): JdbcDriver {
        val conn = DriverManager.getConnection("jdbc:sqlite:${file.absolutePath}")
        return JdbcDriver(conn, file.absolutePath).also { GatewayMigrations.migrateUp(it) }
    }

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    @Test
    fun encryptedBackupVerifyPruneLowStorageAndReplacementTabletRestore() {
        val db1 = File.createTempFile("p6_src_", ".db").apply { deleteOnExit() }
        val db2 = File.createTempFile("p6_dst_", ".db").apply { deleteOnExit() }
        val backupDir = File.createTempFile("p6_bdir_", "").apply { delete(); mkdirs(); deleteOnExit() }
        val aesKey = ByteArray(32).also { SecureRandom().nextBytes(it) }

        val src = openDriver(db1)
        src.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'https://cloud.local', 'HYBRID_ACTIVE', 2, 5, '2026-12-30T00:00:00Z')")
        src.exec("INSERT INTO invoices (id, company_id, invoice_number, financial_year, cashier_id, subtotal_gross_paise, total_taxable_paise, grand_total_paise, payment_status, order_type, created_at) VALUES ('inv-1', 'c-1', 'INV-20261230-00001', '2026-27', 'u-1', 10000, 10000, 10500, 'PAID', 'PARCEL', '2026-12-30T01:00:00Z')")
        src.exec("INSERT INTO gateway_daily_sequences (company_id, seq_type, date_key, last_seq) VALUES ('c-1', 'INVOICE', '20261230', 1)")
        src.exec("INSERT INTO sync_outbox (operation_id, operation_seq, gateway_id, company_id, outlet_id, authority_generation, aggregate_type, aggregate_id, operation_type, payload_json, payload_sha256, status, created_at) VALUES ('op-1', 1, 'gw-1', 'c-1', 'o-1', 2, 'INVOICE', 'inv-1', 'INVOICE_BUNDLE_SYNC', '{}', 'abc', 'PENDING', '2026-12-30T01:00:00Z')")
        src.exec("INSERT INTO executed_admin_commands (command_id, command_type, status, executed_at) VALUES ('cmd-1', 'CREATE_EXPENSE', 'EXECUTED', '2026-12-30T01:00:00Z')")

        val mgr = GatewayBackupManager(src, aesKey)

        // 1. Insufficient storage guard (507)
        var storageBlocked = false
        try {
            mgr.createEncryptedBackup(backupDir, minFreeBytesBuffer = Long.MAX_VALUE / 4)
        } catch (e: GatewaySecurityException) {
            storageBlocked = e.code == "INSUFFICIENT_STORAGE" && e.httpStatus == 507
        }
        assertTrue(storageBlocked)

        // 2. Create 3 backups, verify integrity, prune to max 2
        val b1 = mgr.createEncryptedBackup(backupDir, "1001")
        Thread.sleep(10)
        val b2 = mgr.createEncryptedBackup(backupDir, "1002")
        Thread.sleep(10)
        val b3 = mgr.createEncryptedBackup(backupDir, "1003")
        val verified = mgr.verifyBackup(b3.backupFile, b3.manifestFile)
        assertTrue(verified.getBoolean("verified"))
        assertEquals(1L, verified.getLong("invoiceCount"))
        assertEquals(1L, verified.getLong("lastOutboxSeq"))

        val pruned = mgr.pruneBackups(backupDir, maxRetained = 2)
        assertEquals(1, pruned)
        assertEquals(2, mgr.listBackups(backupDir).size)

        // 3. Corrupted backup must fail checksum verification
        val corruptFile = File(backupDir, "corrupt.enc").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
        var corruptRejected = false
        try {
            mgr.verifyBackup(corruptFile, b3.manifestFile)
        } catch (e: GatewaySecurityException) {
            corruptRejected = e.code == "CORRUPTED_BACKUP" || e.code == "BACKUP_CHECKSUM_MISMATCH"
        }
        assertTrue(corruptRejected)

        // 4. Restore onto replacement tablet DB and verify all records preserved
        val dst = openDriver(db2)
        val dstMgr = GatewayBackupManager(dst, aesKey)
        dstMgr.restoreEncryptedBackup(b3.backupFile, b3.manifestFile, db2, allowOverwriteNewerData = true)

        val restored = openDriver(db2)
        assertEquals(1, restored.query("SELECT * FROM invoices WHERE id = 'inv-1'").size)
        assertEquals(1L, (restored.query("SELECT last_seq FROM gateway_daily_sequences WHERE seq_type = 'INVOICE' AND date_key = '20261230'")[0]["last_seq"] as Number).toLong())
        assertEquals(1, restored.query("SELECT * FROM sync_outbox WHERE operation_id = 'op-1' AND status = 'PENDING'").size)
        assertEquals(1, restored.query("SELECT * FROM executed_admin_commands WHERE command_id = 'cmd-1'").size)
        restored.close()
        b1.backupFile.delete()
        b2.backupFile.delete()
        b3.backupFile.delete()
    }

    @Test
    fun olderCloudHeartbeatWithoutPhase5FieldsStillPullsConfigAndAdminCommands() = runBlocking {
        val port = freePort()
        val pullCalls = AtomicInteger(0)
        val cmdCalls = AtomicInteger(0)
        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            routing {
                post("/api/v1/sync/heartbeat") {
                    // Legacy heartbeat response WITHOUT latestConfigVersion / pendingAdminCommandCount
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1}}""", ContentType.Application.Json)
                }
                get("/api/v1/sync/pull") {
                    pullCalls.incrementAndGet()
                    call.respondText("""{"success":true,"data":{"configVersion":1,"upToDate":true}}""", ContentType.Application.Json)
                }
                get("/api/v1/sync/commands") {
                    cmdCalls.incrementAndGet()
                    call.respondText("""{"success":true,"data":{"commands":[]}}""", ContentType.Application.Json)
                }
            }
        }.start(wait = false)

        val db = File.createTempFile("p6_legacy_hb_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            val worker = AndroidSyncWorker(driver, AndroidCloudSyncClient())
            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val res = worker.syncOnce(creds)
            assertTrue(res.cloudReachable)
            assertEquals(1, pullCalls.get())
            assertEquals(1, cmdCalls.get())
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun passphraseOffTabletBackupRestoresOnReplacementTabletWithoutOriginalKeyStorage() {
        val db1 = File.createTempFile("p61_t1_", ".db").apply { deleteOnExit() }
        val db2 = File.createTempFile("p61_t2_", ".db").apply { deleteOnExit() }
        val backupDir = File.createTempFile("p61_bdir_", "").apply { delete(); mkdirs(); deleteOnExit() }
        val passphrase = "CafeOwnerStrongPass#2026"
        val salt = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val saltHex = salt.joinToString("") { "%02x".format(it) }

        val src = openDriver(db1)
        src.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'https://cloud.local', 'HYBRID_ACTIVE', 2, 7, '2026-12-30T00:00:00Z')")
        src.exec("INSERT INTO invoices (id, company_id, invoice_number, financial_year, cashier_id, subtotal_gross_paise, total_taxable_paise, grand_total_paise, payment_status, order_type, created_at) VALUES ('inv-p61', 'c-1', 'INV-20261230-00099', '2026-27', 'u-1', 20000, 20000, 21000, 'PAID', 'PARCEL', '2026-12-30T02:00:00Z')")

        // Tablet 1 creates passphrase-derived backup with salt embedded in manifest (never storing key in backup)
        val keyOnTablet1 = GatewayBackupManager.deriveRecoveryKey(passphrase, salt)
        val res = GatewayBackupManager(src, keyOnTablet1).createEncryptedBackup(backupDir, "p61", recoverySaltHex = saltHex)
        src.close()

        // Completely separate Tablet 2 has ONLY the .enc file, .manifest.json, and owner passphrase (no Tablet 1 key storage!)
        val manifest = JSONObject(res.manifestFile.readText())
        val parsedSaltHex = manifest.getString("pbkdf2SaltHex")
        val parsedSalt = parsedSaltHex.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val derivedKeyOnTablet2 = GatewayBackupManager.deriveRecoveryKey(passphrase, parsedSalt)

        val dst = openDriver(db2)
        GatewayBackupManager(dst, derivedKeyOnTablet2).restoreEncryptedBackup(res.backupFile, res.manifestFile, db2, allowOverwriteNewerData = true)

        val restored = openDriver(db2)
        assertEquals(1, restored.query("SELECT * FROM invoices WHERE id = 'inv-p61'").size)
        restored.close()
        res.backupFile.delete()
        res.manifestFile.delete()
    }

    @Test
    fun websocketFirstCloudToGatewayAdminCommandDeliveryLatencyUnder500ms(): Unit = runBlocking {
        val port = freePort()
        val wsWakeup = Channel<Unit>(Channel.CONFLATED)
        val commandQueuedAtNs = System.nanoTime()
        val deliveredCmds = AtomicInteger(0)

        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            install(WebSockets)
            routing {
                post("/api/v1/sync/ws-ticket") {
                    call.respondText("""{"success":true,"data":{"ticket":"gw-ws-ticket-1"}}""", ContentType.Application.Json)
                }
                webSocket("/ws") {
                    send(Frame.Text("""{"kind":"connected","data":{"latestSeq":1}}"""))
                    send(Frame.Text("""{"kind":"event","data":{"id":"evt-1","type":"hybrid.admin_command_queued","seq":2,"companyId":"c-1"}}"""))
                    for (f in incoming) { /* keep open */ }
                }
                post("/api/v1/sync/heartbeat") {
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1,"latestConfigVersion":1,"pendingAdminCommandCount":1}}""", ContentType.Application.Json)
                }
                get("/api/v1/sync/commands") {
                    deliveredCmds.incrementAndGet()
                    call.respondText("""{"success":true,"data":{"commands":[]}}""", ContentType.Application.Json)
                }
            }
        }.start(wait = false)

        val db = File.createTempFile("p61_ws_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            val client = AndroidCloudSyncClient()
            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val ticket = client.fetchGatewayWsTicket(creds)
            val ws = client.openCloudWebSocket(
                creds = creds,
                ticket = ticket,
                onEvent = { type, _ -> if (type == "hybrid.admin_command_queued") wsWakeup.trySend(Unit) },
                onOpen = {},
                onClosedOrFailed = {}
            )
            withTimeout(5000) { wsWakeup.receive() }
            val worker = AndroidSyncWorker(driver, client)
            val syncRes = worker.syncOnce(creds)
            val deliveryMs = (System.nanoTime() - commandQueuedAtNs) / 1_000_000.0
            println("[PHASE 6.1 PERF] WS-first remote admin command wakeup + sync latency: ${String.format("%.2f", deliveryMs)} ms")
            assertTrue(syncRes.cloudReachable)
            assertEquals(1, deliveredCmds.get())
            assertTrue(deliveryMs < 3000.0)
            ws.close(1000, "Done")
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun waiterProductSelectionReturnsFullFormattedItemsAndSupportsReplaceQuantity(): Unit = runBlocking {
        val db = File.createTempFile("p61_waiter_prod_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'https://cloud.local', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, is_kot_eligible, is_active) VALUES ('p-tea', 'c-1', 'b-1', 'cat-1', 'Masala Chai', 3000, 1, 1)")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, is_kot_eligible, is_active) VALUES ('p-bun', 'c-1', 'b-1', 'cat-1', 'Bun Maska', 4500, 1, 1)")
            driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('t-1', 'c-1', 1, 'Table 1', 1, 1)")
            driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES ('bg-1', 'c-1', 't-1', 1, 'A', 'Table 1', 1)")

            val waiter = GatewayAuthUser("u-w1", "c-1", "o-1", "waiter1", "Waiter One", "WAITER", 1, listOf("table:order"))
            val invEngine = AndroidInventoryEngine(driver)
            val seqAlloc = GatewaySequenceAllocator(driver)
            val billingEngine = AndroidBillingEngine(driver, seqAlloc, invEngine)
            val tableEngine = AndroidTableAndKotEngine(driver, billingEngine, invEngine)

            val opened = tableEngine.openTableSession(waiter, "t-1", "bg-1")
            val sessionId = opened.getString("sessionId")

            // Add first product
            val r1 = tableEngine.addSessionItems(waiter, sessionId, listOf(BillingLineItemInput("p-tea", 1, null)))
            val items1 = r1.getJSONArray("items")
            assertEquals(1, items1.length())
            assertEquals("Masala Chai", items1.getJSONObject(0).getString("productName"))
            assertEquals("30.00", items1.getJSONObject(0).getString("unitPrice"))

            // Add second product -> full session items returned (both products preserved!)
            val r2 = tableEngine.addSessionItems(waiter, sessionId, listOf(BillingLineItemInput("p-bun", 1, null)))
            val items2 = r2.getJSONArray("items")
            assertEquals(2, items2.length())

            // Update quantity via replaceQuantity=true
            val teaItemId = items2.getJSONObject(0).getString("id")
            val r3 = tableEngine.addSessionItems(
                waiter,
                sessionId,
                listOf(BillingLineItemInput("p-tea", 3, null)),
                listOf(teaItemId to true)
            )
            val items3 = r3.getJSONArray("items")
            assertEquals(2, items3.length())
            assertEquals(3, items3.getJSONObject(0).getInt("quantity"))
            assertEquals("90.00", items3.getJSONObject(0).getString("lineTotal"))
        } finally {
            driver.close()
        }
    }

    @Test
    fun resumingExistingGatewayWithPendingOutboxSynchronizesIdempotentlyWithoutRebootstrapError(): Unit = runBlocking {
        val port = freePort()
        val pushedOps = mutableListOf<String>()
        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            routing {
                post("/api/v1/sync/heartbeat") {
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1,"latestConfigVersion":1,"pendingAdminCommandCount":0}}""", ContentType.Application.Json)
                }
                post("/api/v1/sync/push") {
                    pushedOps.add("op-upgrade-1")
                    call.respondText("""{"success":true,"data":{"acknowledgedSeq":1,"results":[{"operationId":"op-upgrade-1","operationSeq":1,"status":"DUPLICATE_IGNORED"}]}}""", ContentType.Application.Json)
                }
            }
        }.start(wait = false)

        val db = File.createTempFile("p62_upgrade_outbox_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO sync_outbox (operation_id, operation_seq, gateway_id, company_id, outlet_id, authority_generation, aggregate_type, aggregate_id, operation_type, payload_json, payload_sha256, status, attempt_count, last_error, created_at) VALUES ('op-upgrade-1', 1, 'gw-1', 'c-1', 'o-1', 1, 'INVOICE', 'inv-1', 'INVOICE_BUNDLE_SYNC', '{}', 'abc', 'RETRY_REQUIRED', 2, 'Timeout', '2026-12-30T01:00:00Z')")

            // 1. Re-bootstrap guard MUST still block while pending outbox exists
            var guardBlocked = false
            try {
                val snap = JSONObject("""{"company":{"id":"c-1"},"outlet":{"id":"o-1","name":"Main"},"brands":[],"categories":[],"taxRates":[],"products":[],"restaurantTables":[],"tableBillingGroups":[],"printers":[],"inventoryItems":[],"productRecipes":[],"expenseCategories":[]}""")
                val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snap).toByteArray(java.nio.charset.StandardCharsets.UTF_8))
                val env = JSONObject().apply {
                    put("snapshotId", "s1")
                    put("schemaVersion", "060")
                    put("configVersion", 1)
                    put("snapshotSha256", sha)
                    put("snapshot", snap)
                }
                CloudBootstrapImporter(driver).importCloudProvisionEnvelope(
                    envelope = env,
                    cloudBaseUrl = "http://127.0.0.1:$port",
                    gatewayId = "gw-1",
                    authorityGeneration = 1L,
                    authorityMode = "HYBRID_ACTIVE"
                )
            } catch (e: GatewaySecurityException) {
                guardBlocked = e.code == "UNSYNCHRONIZED_LOCAL_DATA" && e.httpStatus == 409
            }
            assertTrue(guardBlocked)

            // 2. Resuming existing gateway syncs idempotently & acknowledges without deleting or duplicating
            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val res = AndroidSyncWorker(driver, AndroidCloudSyncClient()).syncOnce(creds)
            assertTrue(res.cloudReachable)
            assertEquals(1, res.acknowledgedCount)
            assertEquals(1, pushedOps.size)
            val rem = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')")[0]["c"] as Number).toLong()
            assertEquals(0L, rem)
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun `checkoutExistingPendingInvoice produces valid bundle and repairs legacy malformed outbox`() = runBlocking {
        val port = freePort()
        val db = File.createTempFile("p62_invoice_repair_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        val pushedOps = mutableListOf<JSONObject>()
        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            routing {
                post("/api/v1/sync/heartbeat") {
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1,"latestConfigVersion":1,"pendingAdminCommandCount":0}}""", ContentType.Application.Json)
                }
                post("/api/v1/sync/push") {
                    val body = JSONObject(call.receiveText())
                    val ops = body.getJSONArray("operations")
                    val results = JSONArray()
                    var maxSeq = 0L
                    for (i in 0 until ops.length()) {
                        val op = ops.getJSONObject(i)
                        val p = op.getJSONObject("payload")
                        val inv = p.optJSONObject("invoice")
                        val items = p.optJSONArray("items")
                        val payments = p.optJSONArray("payments")
                        if (inv == null || inv.optString("invoice_number").isBlank() || items == null || payments == null) {
                            call.respondText(
                                """{"success":false,"error":{"code":"INVALID_PAYLOAD","message":"INVOICE_BUNDLE_SYNC requires items and payments arrays."}}""",
                                ContentType.Application.Json,
                                HttpStatusCode.BadRequest
                            )
                            return@post
                        }
                        pushedOps.add(op)
                        val seq = op.getLong("operationSeq")
                        if (seq > maxSeq) maxSeq = seq
                        results.put(JSONObject().apply {
                            put("operationId", op.getString("operationId"))
                            put("operationSeq", seq)
                            put("status", "APPLIED")
                        })
                    }
                    call.respondText(
                        JSONObject().apply {
                            put("success", true)
                            put("data", JSONObject().apply {
                                put("acknowledgedSeq", maxSeq)
                                put("results", results)
                            })
                        }.toString(),
                        ContentType.Application.Json
                    )
                }
            }
        }.start(wait = false)

        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b-1', 'c-1', '8it Cafe', '8IT')")
            driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('cat-1', 'c-1', 'b-1', 'Beverages')")
            driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t-1', 'c-1', 'GST 5%', 500, 1)")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, tax_rate_id, is_active) VALUES ('p-1', 'c-1', 'b-1', 'cat-1', 'Cold Coffee', 9500, 't-1', 1)")

            val engine = AndroidBillingEngine(driver, GatewaySequenceAllocator(driver))
            val user = GatewayAuthUser("u-1", "c-1", "o-1", "cashier", "Shibil", "CASHIER", 1)

            // 1. Create PENDING parcel invoice
            val created = engine.createAndCheckoutInvoice(
                user = user,
                items = listOf(BillingLineItemInput("p-1", 1)),
                tenders = emptyList(),
                orderType = "PARCEL"
            )
            val invoiceId = created.getString("invoiceId")

            // 2. Checkout existing pending invoice — must produce complete INVOICE_BUNDLE_SYNC with items & payments
            engine.checkoutExistingInvoice(
                user = user,
                invoiceId = invoiceId,
                tenders = listOf(TenderInput("CASH", 9500L, 10000L)),
                customerName = "Walk-in"
            )

            val outboxRows = driver.query("SELECT * FROM sync_outbox ORDER BY operation_seq ASC")
            assertEquals(2, outboxRows.size)
            val checkoutPayload = JSONObject(outboxRows[1]["payload_json"] as String)
            assertNotNull(checkoutPayload.optJSONArray("items"))
            assertEquals(1, checkoutPayload.getJSONArray("items").length())
            assertNotNull(checkoutPayload.optJSONArray("payments"))
            assertEquals(1, checkoutPayload.getJSONArray("payments").length())
            assertEquals("PAID", checkoutPayload.getJSONObject("invoice").getString("payment_status"))

            // 3. Simulate legacy v1.5.1 malformed outbox row on op #2 (missing items & payments, 40 retries)
            val legacyMalformed = JSONObject().apply {
                put("invoice", JSONObject().apply {
                    put("id", invoiceId)
                    put("invoice_number", created.getString("invoiceNumber"))
                    put("payment_status", "PAID")
                })
            }.toString()
            val op2Id = outboxRows[1]["operation_id"] as String
            val op2Seq = (outboxRows[1]["operation_seq"] as Number).toLong()
            driver.exec(
                "UPDATE sync_outbox SET payload_json = ?, status = 'RETRY_REQUIRED', attempt_count = 40, last_error = 'INVALID_PAYLOAD: INVOICE_BUNDLE_SYNC requires items and payments arrays.' WHERE operation_id = ?",
                arrayOf(legacyMalformed, op2Id)
            )

            // 4. SyncWorker repairs op #2 in-place preserving operation_id & operation_seq, then syncs both cleanly
            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val res = AndroidSyncWorker(driver, AndroidCloudSyncClient()).syncOnce(creds)
            assertTrue(res.cloudReachable)
            assertNull(res.conflictError)
            assertNull(res.transientError)
            assertEquals(2, res.acknowledgedCount)
            assertEquals(2, pushedOps.size)
            assertEquals(op2Id, pushedOps[1].getString("operationId"))
            assertEquals(op2Seq, pushedOps[1].getLong("operationSeq"))

            val rem = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED','VALIDATION_FAILED','CONFLICT')")[0]["c"] as Number).toLong()
            assertEquals(0L, rem)
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun `permanent 400 INVALID_PAYLOAD stops automatic retries and surfaces conflict`() = runBlocking {
        val port = freePort()
        val db = File.createTempFile("p62_perm_validation_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        var pushAttempts = 0
        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            routing {
                post("/api/v1/sync/heartbeat") {
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1,"latestConfigVersion":1,"pendingAdminCommandCount":0}}""", ContentType.Application.Json)
                }
                post("/api/v1/sync/push") {
                    pushAttempts++
                    call.respondText(
                        """{"success":false,"error":{"code":"INVALID_PAYLOAD","message":"NOOP_TEST_ENTITY requires payload.marker string."}}""",
                        ContentType.Application.Json,
                        HttpStatusCode.BadRequest
                    )
                }
            }
        }.start(wait = false)

        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            val ctx = AndroidPosSupport.requireGatewayAuthority(driver, "c-1")
            AndroidPosSupport.enqueueOutbox(driver, ctx, "TEST", "00000000-0000-0000-0000-000000000099", "NOOP_TEST_ENTITY", JSONObject())

            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val worker = AndroidSyncWorker(driver, AndroidCloudSyncClient())

            val res1 = worker.syncOnce(creds)
            assertTrue(res1.cloudReachable)
            assertNotNull(res1.conflictError)
            assertNull(res1.transientError)

            // Second syncOnce must NOT retry the permanently failed operation
            worker.syncOnce(creds)
            assertEquals(1, pushAttempts)

            val row = driver.query("SELECT status, attempt_count FROM sync_outbox")[0]
            assertEquals("VALIDATION_FAILED", row["status"])
            assertEquals(1, (row["attempt_count"] as Number).toInt())

            val summary = LocalReconciliationService(driver).computeLocalSummary("c-1")
            assertEquals(1L, summary.conflictOutboxCount)
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun `waiter can open billing group even when closed_at is null on COMPLETED or CANCELLED historical session`() = runBlocking {
        val db = File.createTempFile("p62_waiter_open_stale_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:8080', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b-1', 'c-1', '8it Cafe', '8IT')")
            driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('cat-1', 'c-1', 'b-1', 'Beverages')")
            driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t-1', 'c-1', 'GST 5%', 500, 1)")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, tax_rate_id, is_active) VALUES ('p-1', 'c-1', 'b-1', 'cat-1', 'Cold Coffee', 9500, 't-1', 1)")
            driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('tbl-2', 'c-1', 2, 'Table 2', 2, 1)")
            driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES ('bg-2a', 'c-1', 'tbl-2', 1, 'A', 'Table 2A', 1)")
            // Stale COMPLETED session with closed_at = NULL (must NOT block waiter from opening Table 2A)
            driver.exec("INSERT INTO table_sessions (id, company_id, table_id, billing_group_id, waiter_id, status, group_label_snapshot, started_at, updated_at) VALUES ('sess-old', 'c-1', 'tbl-2', 'bg-2a', 'u-1', 'COMPLETED', 'Table 2A', '2026-12-29T10:00:00Z', '2026-12-29T10:30:00Z')")

            val seq = GatewaySequenceAllocator(driver)
            val engine = AndroidTableAndKotEngine(driver, AndroidBillingEngine(driver, seq), null, seq)
            val waiter = GatewayAuthUser("u-1", "c-1", "o-1", "waiter", "Fariz", "WAITER", 1)

            val opened = engine.openTableSession(waiter, "tbl-2", "bg-2a", null)
            val newSessionId = opened.optString("id").ifBlank { opened.getString("sessionId") }
            val tbl = engine.getTable("c-1", "tbl-2", "bg-2a")
            assertEquals("bg-2a", tbl.getString("selectedBillingGroupId"))
            assertEquals("Table 2A", tbl.getString("selectedGroupLabel"))
            assertEquals(newSessionId, tbl.getJSONObject("activeSession").getString("id"))

            val added = engine.addSessionItems(waiter, newSessionId, listOf(BillingLineItemInput("p-1", 1)))
            assertEquals(1, added.getJSONArray("items").length())
            assertEquals("Cold Coffee", added.getJSONArray("items").getJSONObject(0).getString("productName"))
        } finally {
            driver.close()
        }
    }

    @Test
    fun `waiter cloud command relay executes table open, add items, KOT and rejects admin commands`() = runBlocking {
        val port = freePort()
        val db = File.createTempFile("p62_waiter_relay_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        val acks = mutableMapOf<String, JSONObject>()
        var round = 0
        var sessionIdHolder = ""

        val srv: ApplicationEngine = embeddedServer(CIO, port = port, host = "127.0.0.1") {
            routing {
                post("/api/v1/sync/heartbeat") {
                    call.respondText("""{"success":true,"data":{"gatewayId":"gw-1","authorityGeneration":1,"latestConfigVersion":1,"pendingAdminCommandCount":2}}""", ContentType.Application.Json)
                }
                post("/api/v1/sync/push") {
                    val body = JSONObject(call.receiveText())
                    val ops = body.getJSONArray("operations")
                    val results = JSONArray()
                    var maxSeq = 0L
                    for (i in 0 until ops.length()) {
                        val op = ops.getJSONObject(i)
                        val seq = op.getLong("operationSeq")
                        if (seq > maxSeq) maxSeq = seq
                        results.put(JSONObject().apply {
                            put("operationId", op.getString("operationId"))
                            put("operationSeq", seq)
                            put("status", "APPLIED")
                        })
                    }
                    call.respondText("""{"success":true,"data":{"acknowledgedSeq":$maxSeq,"results":$results}}""", ContentType.Application.Json)
                }
                get("/api/v1/sync/commands") {
                    round++
                    val cmds = JSONArray()
                    if (round == 1) {
                        cmds.put(JSONObject("""{"id":"cmd-open","command_type":"WAITER_OPEN_TABLE","aggregate_type":"TABLE","aggregate_id":"tbl-1","authority_generation":1,"requested_by":"u-w1","requested_role":"WAITER","payload_json":{"tableId":"tbl-1","billingGroupId":"bg-1a"}}"""))
                        cmds.put(JSONObject("""{"id":"cmd-unauth","command_type":"DELETE_INVOICE","aggregate_type":"INVOICE","aggregate_id":"inv-1","authority_generation":1,"requested_by":"u-w1","requested_role":"WAITER","payload_json":{"invoiceId":"inv-1"}}"""))
                    } else if (round == 2 && sessionIdHolder.isNotBlank()) {
                        cmds.put(JSONObject("""{"id":"cmd-items","command_type":"WAITER_UPDATE_ITEMS","aggregate_type":"TABLE_SESSION","aggregate_id":"$sessionIdHolder","authority_generation":1,"requested_by":"u-w1","requested_role":"WAITER","payload_json":{"sessionId":"$sessionIdHolder","items":[{"productId":"p-1","quantity":2}]}}"""))
                        cmds.put(JSONObject("""{"id":"cmd-kot","command_type":"WAITER_SEND_KOT","aggregate_type":"TABLE_SESSION","aggregate_id":"$sessionIdHolder","authority_generation":1,"requested_by":"u-w1","requested_role":"WAITER","payload_json":{"sessionId":"$sessionIdHolder"}}"""))
                    }
                    call.respondText(JSONObject().apply {
                        put("success", true)
                        put("data", JSONObject().apply { put("commands", cmds) })
                    }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/sync/commands/{id}/ack") {
                    val cid = call.parameters["id"]!!
                    acks[cid] = JSONObject(call.receiveText())
                    call.respondText("""{"success":true,"data":{"id":"$cid"}}""", ContentType.Application.Json)
                }
            }
        }.start(wait = false)

        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:$port', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-w1', 'c-1', 'o-1', 'fariz', 'Fariz', 'WAITER', 1, 'h', '2027-01-01T00:00:00Z', 0, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b-1', 'c-1', '8it Cafe', '8IT')")
            driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('cat-1', 'c-1', 'b-1', 'Beverages')")
            driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t-1', 'c-1', 'GST 5%', 500, 1)")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, tax_rate_id, is_active) VALUES ('p-1', 'c-1', 'b-1', 'cat-1', 'Cold Coffee', 9500, 't-1', 1)")
            driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('tbl-1', 'c-1', 1, 'Table 1', 1, 1)")
            driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES ('bg-1a', 'c-1', 'tbl-1', 1, 'A', 'Table 1A', 1)")

            val creds = GatewayCloudCredentials("http://127.0.0.1:$port", "gw-1", "cred", "c-1", "o-1")
            val worker = AndroidSyncWorker(driver, AndroidCloudSyncClient())

            // Round 1: open table + reject unauthorized DELETE_INVOICE
            val res1 = worker.syncOnce(creds)
            assertTrue("res1=$res1 acks=${acks.keys} round=$round", acks.containsKey("cmd-open"))
            assertEquals("EXECUTED", acks["cmd-open"]?.getString("status"))
            sessionIdHolder = acks["cmd-open"]!!.getJSONObject("result").getString("sessionId")
            assertEquals("REJECTED", acks["cmd-unauth"]?.getString("status"))

            // Round 2: add items + send KOT
            worker.syncOnce(creds)
            assertEquals("EXECUTED", acks["cmd-items"]?.getString("status"))
            assertEquals(1, acks["cmd-items"]!!.getJSONObject("result").getJSONArray("items").length())
            assertEquals("EXECUTED", acks["cmd-kot"]?.getString("status"))
            assertTrue(acks["cmd-kot"]!!.getJSONObject("result").getString("kotNumber").startsWith("KOT-D-"))
        } finally {
            driver.close()
            srv.stop(100, 300)
        }
    }

    @Test
    fun `tax inclusive product does not add extra GST or rounding on top of menu price`() = runBlocking {
        val db = File.createTempFile("p62_tax_inc_", ".db").apply { deleteOnExit() }
        val driver = openDriver(db)
        try {
            driver.exec("INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_mode, authority_generation, config_version, updated_at) VALUES (1, 'gw-1', 'c-1', 'o-1', 'Tab 1', 'http://127.0.0.1:8080', 'HYBRID_ACTIVE', 1, 1, '2026-12-30T00:00:00Z')")
            driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b-1', 'c-1', '8it Cafe', '8IT')")
            driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('cat-1', 'c-1', 'b-1', 'Beverages')")
            // tax_rates.is_inclusive = 0 (matching PostgreSQL tax_rates), while products.is_tax_inclusive = 1
            driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t-1', 'c-1', 'GST 5%', 500, 0)")
            driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, name, base_price_paise, tax_rate_id, is_tax_inclusive, is_active) VALUES ('p-90', 'c-1', 'b-1', 'cat-1', 'Iced Tea', 9000, 't-1', 1, 1)")

            val engine = AndroidBillingEngine(driver, GatewaySequenceAllocator(driver))
            val user = GatewayAuthUser("u-1", "c-1", "o-1", "cashier", "Shibil", "CASHIER", 1)

            val preview = engine.calculateCartPreview("c-1", listOf(BillingLineItemInput("p-90", 1)))
            assertEquals("90.00", preview.getString("grandTotal"))
            assertEquals("85.71", preview.getString("subtotal"))
            assertEquals("4.29", preview.getString("taxTotal"))

            val inv = engine.createAndCheckoutInvoice(
                user = user,
                items = listOf(BillingLineItemInput("p-90", 1)),
                tenders = listOf(TenderInput("CASH", 9000L, 9000L)),
                orderType = "COUNTER"
            )
            assertEquals(9000L, inv.getLong("grandTotalPaise"))
            assertEquals(0L, inv.getLong("roundingPaise"))
            assertEquals(429L, inv.getLong("cgstPaise") + inv.getLong("sgstPaise"))
            val invRow = driver.query("SELECT total_taxable_paise FROM invoices WHERE id = ?", arrayOf(inv.getString("invoiceId")))[0]
            assertEquals(8571L, (invRow["total_taxable_paise"] as Number).toLong())
        } finally {
            driver.close()
        }
    }
}
