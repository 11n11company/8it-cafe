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
import kotlinx.coroutines.runBlocking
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
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

class PhaseESyncAndReconciliationTest {

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    private fun buildProvisionEnvelope(companyId: String, outletId: String, configVersion: Long = 1L): JSONObject {
        val future = Instant.now().plus(7, ChronoUnit.DAYS).toString()
        val snapshot = JSONObject().apply {
            put("company", JSONObject().apply { put("id", companyId); put("name", "8it Cafe") })
            put("outlet", JSONObject().apply { put("id", outletId); put("name", "Main Outlet") })
            put("invoiceSeriesPrefix", "G1")
            put("brands", JSONArray().put(JSONObject().apply { put("id", "b-1"); put("name", "8it Cafe"); put("code", "8IT") }))
            put("categories", JSONArray().put(JSONObject().apply { put("id", "c-1"); put("brand_id", "b-1"); put("name", "Coffee") }))
            put("taxRates", JSONArray().put(JSONObject().apply { put("id", "t-5"); put("name", "GST 5%"); put("rate_bps", 500); put("is_inclusive", false) }))
            put("products", JSONArray().apply {
                put(JSONObject().apply { put("id", "p-latte"); put("brand_id", "b-1"); put("category_id", "c-1"); put("tax_rate_id", "t-5"); put("sku", "LAT"); put("name", "Caffe Latte"); put("base_price_paise", 16000) })
                put(JSONObject().apply { put("id", "p-bun"); put("brand_id", "b-1"); put("category_id", "c-1"); put("tax_rate_id", "t-5"); put("sku", "BUN"); put("name", "Bun Maskah"); put("base_price_paise", 10000) })
            })
            put("restaurantTables", JSONArray().apply {
                put(JSONObject().apply { put("id", "tbl-1"); put("table_number", 1); put("name", "Table 1"); put("billing_group_count", 1) })
                put(JSONObject().apply { put("id", "tbl-2"); put("table_number", 2); put("name", "Table 2"); put("billing_group_count", 1) })
            })
            put("tableBillingGroups", JSONArray().apply {
                put(JSONObject().apply { put("id", "bg-1"); put("table_id", "tbl-1"); put("group_index", 1); put("group_suffix", ""); put("display_label", "Table 1") })
                put(JSONObject().apply { put("id", "bg-2"); put("table_id", "tbl-2"); put("group_index", 1); put("group_suffix", ""); put("display_label", "Table 2") })
            })
            put("printers", JSONArray().apply {
                put(JSONObject().apply { put("id", "pr-kot"); put("printer_code", "KOT1"); put("printer_name", "Kitchen"); put("printer_role", "KITCHEN_KOT"); put("ip_address", "192.168.1.150"); put("port", 9100) })
                put(JSONObject().apply { put("id", "pr-cash"); put("printer_code", "RCP1"); put("printer_name", "Cashier"); put("printer_role", "COUNTER_RECEIPT"); put("ip_address", "192.168.1.151"); put("port", 9100) })
            })
            put("stockLocations", JSONArray().put(JSONObject().apply { put("id", "loc-1"); put("outlet_id", outletId); put("code", "KITCHEN"); put("name", "Main Kitchen"); put("is_default", true) }))
            put("inventoryItems", JSONArray().put(JSONObject().apply { put("id", "inv-milk"); put("sku", "MILK"); put("name", "Milk"); put("item_type", "RAW_INGREDIENT"); put("current_cost_micros", 600); put("minimum_stock_millis", 500000) }))
            put("stockBalances", JSONArray().put(JSONObject().apply { put("id", "sb-1"); put("inventory_item_id", "inv-milk"); put("location_id", "loc-1"); put("quantity_on_hand_millis", 2000000); put("reserved_quantity_millis", 0); put("average_cost_micros", 600) }))
            put("productRecipes", JSONArray().put(JSONObject().apply { put("id", "rec-latte"); put("product_id", "p-latte"); put("version", 1); put("is_active", true) }))
            put("recipeComponents", JSONArray().put(JSONObject().apply { put("id", "rc-1"); put("recipe_id", "rec-latte"); put("inventory_item_id", "inv-milk"); put("quantity_millis", 200000) }))
            put("expenseCategories", JSONArray().put(JSONObject().apply { put("id", "ec-1"); put("code", "DAIRY"); put("name", "Dairy") }))
            put("staffAuthorizations", JSONArray().apply {
                put(JSONObject().apply {
                    put("user_id", "u-cashier"); put("username", "cashier1"); put("full_name", "Cashier One")
                    put("role_code", "CASHIER"); put("pin_hash_scoped", GatewaySecurityManager.hashScopedPin("1234", "s1")); put("max_offline_until", future)
                })
                put(JSONObject().apply {
                    put("user_id", "u-waiter"); put("username", "waiter1"); put("full_name", "Waiter One")
                    put("role_code", "WAITER"); put("pin_hash_scoped", GatewaySecurityManager.hashScopedPin("2222", "s2")); put("max_offline_until", future)
                })
            })
        }
        val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        return JSONObject().apply {
            put("snapshotId", UUID.randomUUID().toString())
            put("schemaVersion", "060")
            put("configVersion", configVersion)
            put("snapshotSha256", sha)
            put("recordCounts", JSONObject().apply {
                put("brands", 1); put("categories", 1); put("taxRates", 1); put("products", 2)
                put("restaurantTables", 2); put("tableBillingGroups", 2); put("printers", 2)
                put("inventoryItems", 1); put("productRecipes", 1); put("expenseCategories", 1)
            })
            put("snapshot", snapshot)
        }
    }

    @Test
    fun `full Phase E provisioning, offline billing, interrupted push replay, attachment upload, config pull & reconciliation`() = runBlocking {
        val cloudPort = freePort()
        val companyId = "comp-e1"
        val outletId = "outlet-e1"
        val gatewayId = "gw-e1"
        val appliedOps = ConcurrentHashMap<String, JSONObject>()
        val syncedInvoices = CopyOnWriteArrayList<String>()
        val uploadedAttachments = ConcurrentHashMap<String, String>()
        var failNextPush = false
        var activeAuthGen = 1L
        var cloudConfigVersion = 1L
        var cloudOnline = true

        val cloudServer: ApplicationEngine = embeddedServer(CIO, port = cloudPort, host = "127.0.0.1") {
            routing {
                get("/api/v1/health") {
                    if (!cloudOnline) {
                        call.respondText("down", ContentType.Text.Plain, HttpStatusCode.ServiceUnavailable)
                    } else {
                        call.respondText("""{"success":true}""", ContentType.Application.Json)
                    }
                }
                post("/api/v1/sync/enroll") {
                    call.respondText(
                        """{"success":true,"data":{"gatewayId":"$gatewayId","credential":"gw-secret-token","companyId":"$companyId","outletId":"$outletId","authorityGeneration":1}}""",
                        ContentType.Application.Json, HttpStatusCode.Created
                    )
                }
                get("/api/v1/sync/provision") {
                    val env = buildProvisionEnvelope(companyId, outletId, cloudConfigVersion)
                    call.respondText(JSONObject().apply { put("success", true); put("data", env) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/sync/heartbeat") {
                    if (!cloudOnline) {
                        call.respondText("down", ContentType.Text.Plain, HttpStatusCode.ServiceUnavailable)
                    } else {
                        call.respondText("""{"success":true,"data":{"gatewayId":"$gatewayId","authorityGeneration":$activeAuthGen}}""", ContentType.Application.Json)
                    }
                }
                post("/api/v1/sync/push") {
                    val body = JSONObject(call.receiveText())
                    val reqGen = body.getLong("authorityGeneration")
                    if (reqGen != activeAuthGen) {
                        call.respondText(
                            """{"success":false,"error":{"code":"STALE_AUTHORITY_GENERATION","message":"Gateway authority generation $reqGen is stale."}}""",
                            ContentType.Application.Json, HttpStatusCode.Conflict
                        )
                        return@post
                    }
                    if (failNextPush) {
                        failNextPush = false
                        call.respondText("""{"success":false,"error":{"code":"TEMP_UNAVAILABLE","message":"Simulated mid-batch drop"}}""", ContentType.Application.Json, HttpStatusCode.ServiceUnavailable)
                        return@post
                    }
                    val ops = body.getJSONArray("operations")
                    val results = JSONArray()
                    var maxSeq = 0L
                    for (i in 0 until ops.length()) {
                        val op = ops.getJSONObject(i)
                        val opId = op.getString("operationId")
                        val seq = op.getLong("operationSeq")
                        if (seq > maxSeq) maxSeq = seq
                        val already = appliedOps.putIfAbsent(opId, op) != null
                        if (!already && op.getString("operationType") == "INVOICE_BUNDLE_SYNC") {
                            syncedInvoices.add(op.getString("aggregateId"))
                        }
                        results.put(JSONObject().apply {
                            put("operationId", opId)
                            put("operationSeq", seq)
                            put("status", if (already) "DUPLICATE_IGNORED" else "APPLIED")
                        })
                    }
                    call.respondText(
                        JSONObject().apply {
                            put("success", true)
                            put("data", JSONObject().apply { put("acknowledgedSeq", maxSeq); put("results", results) })
                        }.toString(),
                        ContentType.Application.Json
                    )
                }
                post("/api/v1/sync/attachments") {
                    val body = JSONObject(call.receiveText())
                    val expId = body.getString("expenseId")
                    val b64 = body.getString("contentBase64")
                    val expectedSha = body.getString("fileSha256")
                    val actualSha = CloudBootstrapImporter.sha256Hex(java.util.Base64.getDecoder().decode(b64))
                    assertEquals(expectedSha, actualSha)
                    uploadedAttachments[expId] = actualSha
                    call.respondText("""{"success":true,"data":{"expenseId":"$expId","attachmentSyncStatus":"UPLOADED"}}""", ContentType.Application.Json)
                }
                get("/api/v1/sync/pull") {
                    val sinceV = call.request.queryParameters["since_version"]?.toLongOrNull() ?: 0L
                    if (sinceV >= cloudConfigVersion) {
                        call.respondText("""{"success":true,"data":{"configVersion":$cloudConfigVersion,"upToDate":true}}""", ContentType.Application.Json)
                    } else {
                        val env = buildProvisionEnvelope(companyId, outletId, cloudConfigVersion)
                        val snap = env.getJSONObject("snapshot")
                        // Price bump on p-latte in cloud v2
                        snap.getJSONArray("products").getJSONObject(0).put("base_price_paise", 18000)
                        call.respondText(
                            JSONObject().apply {
                                put("success", true)
                                put("data", JSONObject().apply { put("configVersion", cloudConfigVersion); put("upToDate", false); put("snapshot", snap) })
                            }.toString(),
                            ContentType.Application.Json
                        )
                    }
                }
            }
        }.start(wait = false)

        val dbFile = File.createTempFile("phase_e_sync_", ".db").apply { deleteOnExit() }
        val attFile = File.createTempFile("receipt_att_", ".txt").apply {
            writeText("Receipt photo bytes 8it cafe")
            deleteOnExit()
        }
        val driver = JdbcGatewaySqlDriver(dbFile)
        GatewayMigrations.migrateUp(driver)

        try {
            val cloudUrl = "http://127.0.0.1:$cloudPort"
            val client = AndroidCloudSyncClient()
            val enrolled = client.enrollGateway(cloudUrl, "tok-1", "Tablet 1", "fp-1")
            val creds = GatewayCloudCredentials(cloudUrl, enrolled.getString("gatewayId"), enrolled.getString("credential"), companyId, outletId)
            val env = client.fetchProvisioningSnapshot(creds)
            val importer = CloudBootstrapImporter(driver)
            importer.importCloudProvisionEnvelope(env, cloudUrl, gatewayId)

            val sec = GatewaySecurityManager(driver) { "phase-e-jwt-secret-32-bytes-min!!".toByteArray() }
            val (_, cashier) = sec.authenticateOfflinePin("cashier1", "1234", companyId)
            val invEngine = AndroidInventoryEngine(driver)
            val seqAlloc = GatewaySequenceAllocator(driver)
            val billing = AndroidBillingEngine(driver, seqAlloc, invEngine)
            val supExp = AndroidSupplierAndExpenseEngine(driver, invEngine)

            // Go offline and perform local POS operations
            cloudOnline = false
            val invRes = billing.createAndCheckoutInvoice(
                user = cashier,
                items = listOf(BillingLineItemInput("p-latte", 1)),
                tenders = listOf(TenderInput("CASH", 16800, 20000)),
                idempotencyKey = "e-inv-1"
            )
            val expRes = supExp.createExpense(cashier, "ec-1", "Milk & cups", 5000, 0L)
            val expId = expRes.getString("expenseId")
            val attSha = CloudBootstrapImporter.sha256Hex(attFile.readBytes())
            driver.exec(
                """
                INSERT INTO expense_attachment_sync_queue (id, company_id, outlet_id, gateway_id, expense_id, local_file_path, mime_type, file_size_bytes, file_sha256, upload_status, created_at)
                VALUES ('att-1', ?, ?, ?, ?, ?, 'text/plain', ?, ?, 'PENDING', ?)
                """.trimIndent(),
                arrayOf(companyId, outletId, gatewayId, expId, attFile.absolutePath, attFile.length(), attSha, Instant.now().toString())
            )

            val worker = AndroidSyncWorker(driver, client)
            val offRes = worker.syncOnce(creds)
            assertFalse(offRes.cloudReachable)

            // Restore cloud, interrupt first push, then resume -> verify exact-once & zero pending
            cloudOnline = true
            failNextPush = true
            val intRes = worker.syncOnce(creds)
            assertNotNull(intRes.transientError)

            val okRes = worker.syncOnce(creds)
            assertTrue(okRes.cloudReachable)
            assertTrue(okRes.acknowledgedCount >= 2)
            assertEquals(1, okRes.attachmentsUploaded)
            assertEquals(1, syncedInvoices.size)
            assertEquals(attSha, uploadedAttachments[expId])

            // Verify local reconciliation reaches MATCHED with 0 pending outbox
            val reconSvc = LocalReconciliationService(driver)
            val localSum = reconSvc.computeLocalSummary(companyId)
            assertEquals(0L, localSum.pendingOutboxCount)
            assertEquals(0L, localSum.pendingAttachmentCount)
            val recCmp = reconSvc.compareWithCloud(localSum, JSONObject().apply { put("syncedInvoiceCount", 1L) })
            assertEquals("MATCHED", recCmp.getString("status"))

            // Config pull v2 updates price without modifying historical issued invoice
            cloudConfigVersion = 2L
            val pullRes = worker.syncOnce(creds)
            assertEquals(2L, pullRes.configVersion)
            val histInv = billing.getInvoice(companyId, invRes.getString("invoiceId"))
            assertEquals("168.00", histInv.getString("grand_total"))

            // Stale authority rejection test
            activeAuthGen = 2L
            billing.createAndCheckoutInvoice(
                user = cashier,
                items = listOf(BillingLineItemInput("p-bun", 1)),
                tenders = listOf(TenderInput("CASH", 10500, 10500)),
                idempotencyKey = "e-inv-2"
            )
            val staleRes = worker.syncOnce(creds)
            assertNotNull(staleRes.conflictError)
            assertTrue(staleRes.conflictError!!.contains("STALE_AUTHORITY_GENERATION"))

            // Recovery backup with portable PBKDF2 passphrase
            val recoveryKey = GatewayBackupManager.deriveRecoveryKey("cafe-recovery-2026", "8it-salt".toByteArray())
            val bkpMgr = GatewayBackupManager(driver, recoveryKey)
            val bkpDir = File(dbFile.parentFile, "e-bkp-${System.currentTimeMillis()}").apply { deleteOnExit() }
            val bkpRes = bkpMgr.createEncryptedBackup(bkpDir)
            assertTrue(bkpRes.backupFile.exists())
            assertTrue(bkpRes.invoiceCount >= 2L)
        } finally {
            cloudServer.stop(200, 500)
            driver.close()
        }
    }
}
