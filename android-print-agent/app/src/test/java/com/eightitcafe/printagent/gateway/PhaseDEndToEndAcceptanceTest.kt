package com.eightitcafe.printagent.gateway

import com.eightitcafe.printagent.data.LocalJobRecord
import com.eightitcafe.printagent.data.PrintJobStore
import com.eightitcafe.printagent.data.PrinterDeviceConfig
import com.eightitcafe.printagent.network.PrintTransmissionResult
import com.eightitcafe.printagent.network.PrinterStatusResult
import com.eightitcafe.printagent.transport.PrinterTransport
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
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class InMemoryPrintJobStore : PrintJobStore {
    private val map = ConcurrentHashMap<String, LocalJobRecord>()
    override fun recordClaimed(jobId: String, claimToken: String?, jobType: String, printerIp: String, printerPort: Int) {
        map[jobId] = LocalJobRecord(jobId, claimToken, jobType, printerIp, printerPort, "CLAIMED")
    }
    override fun recordWritten(jobId: String, claimToken: String?, executionState: String, bytesWritten: Int, durationMs: Long) {
        val cur = map[jobId] ?: return
        map[jobId] = cur.copy(executionState = executionState, bytesWritten = bytesWritten, durationMs = durationMs)
    }
    override fun recordAcknowledged(jobId: String) {
        map[jobId]?.let { map[jobId] = it.copy(executionState = "ACKNOWLEDGED") }
    }
    override fun recordFailed(jobId: String, errorCode: String, errorMessage: String, durationMs: Long) {
        map[jobId]?.let { map[jobId] = it.copy(executionState = "FAILED", errorCode = errorCode, errorMessage = errorMessage, durationMs = durationMs) }
    }
    override fun recordUncertain(jobId: String, errorCode: String, errorMessage: String, durationMs: Long) {
        map[jobId]?.let { map[jobId] = it.copy(executionState = "UNCERTAIN", errorCode = errorCode, errorMessage = errorMessage, durationMs = durationMs) }
    }
    override fun getJob(jobId: String): LocalJobRecord? = map[jobId]
    override fun getPendingAcknowledgements(): List<LocalJobRecord> = emptyList()
    override fun getUncertainJobs(): List<LocalJobRecord> = map.values.filter { it.executionState == "UNCERTAIN" }
    override fun cleanupOldRecords(retentionDays: Int) {}
}

class SimulatedPrinterTransport : PrinterTransport {
    data class CapturedPrint(val ip: String, val port: Int, val role: String, val bytes: ByteArray) {
        fun text(): String = String(bytes, StandardCharsets.UTF_8)
    }
    val prints = CopyOnWriteArrayList<CapturedPrint>()
    var injectMode: String = "OK" // OK, OFFLINE, UNCERTAIN

    override suspend fun testConnection(config: PrinterDeviceConfig): Result<String> =
        if (injectMode == "OFFLINE") Result.failure(RuntimeException("Connection refused")) else Result.success("OK")

    override suspend fun queryStatus(config: PrinterDeviceConfig): PrinterStatusResult =
        if (injectMode == "OFFLINE") PrinterStatusResult.Offline() else PrinterStatusResult.Ready

    override suspend fun transmit(config: PrinterDeviceConfig, data: ByteArray, checkStatusBeforePrint: Boolean): PrintTransmissionResult {
        return when (injectMode) {
            "OFFLINE" -> PrintTransmissionResult.Failure("PRINTER_OFFLINE", "Simulated printer offline", isRetryable = true)
            "UNCERTAIN" -> PrintTransmissionResult.Uncertain("TCP_MIDSTREAM_DROP", "Socket reset mid-transmission")
            else -> {
                prints.add(CapturedPrint(config.ipAddress, config.port, config.role, data))
                PrintTransmissionResult.Success(data.size, statusConfirmed = true, executionState = "PRINTER_STATUS_CONFIRMED")
            }
        }
    }
}

class PhaseDEndToEndAcceptanceTest {

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    private fun seedDatabase(driver: GatewaySqlDriver) {
        val now = Instant.now().toString()
        val future = Instant.now().plus(7, ChronoUnit.DAYS).toString()
        driver.exec(
            "INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, gateway_series, cloud_base_url, authority_mode, updated_at) VALUES (1, 'gw-1', 'comp-1', 'outlet-1', '8it Cashier Tablet', 'G1', 'https://8it-cafe-production.up.railway.app', 'HYBRID_ACTIVE', ?)",
            arrayOf(now)
        )
        driver.exec(
            "INSERT INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-cashier', 'comp-1', 'outlet-1', 'cashier1', 'Cashier One', 'CASHIER', 1, ?, ?, 0, ?)",
            arrayOf(GatewaySecurityManager.hashScopedPin("1234", "s1"), future, now)
        )
        driver.exec(
            "INSERT INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-waiter', 'comp-1', 'outlet-1', 'waiter1', 'Waiter One', 'WAITER', 1, ?, ?, 0, ?)",
            arrayOf(GatewaySecurityManager.hashScopedPin("2222", "s2"), future, now)
        )
        driver.exec(
            "INSERT INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-admin', 'comp-1', 'outlet-1', 'admin1', 'Admin One', 'ADMIN', 1, ?, ?, 0, ?)",
            arrayOf(GatewaySecurityManager.hashScopedPin("9999", "s3"), future, now)
        )
        driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b-1', 'comp-1', '8it Cafe', '8IT')")
        driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('c-1', 'comp-1', 'b-1', 'Coffee')")
        driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t-5', 'comp-1', 'GST 5%', 500, 0)")
        driver.exec(
            "INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price_paise, is_kot_eligible) VALUES ('p-latte', 'comp-1', 'b-1', 'c-1', 't-5', 'LAT', 'Caffe Latte', 16000, 1)"
        )
        driver.exec(
            "INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price_paise, is_kot_eligible) VALUES ('p-bun', 'comp-1', 'b-1', 'c-1', 't-5', 'BUN', 'Bun Maskah', 10000, 1)"
        )
        driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count) VALUES ('tbl-1', 'comp-1', 1, 'Table 1', 1)")
        driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count) VALUES ('tbl-2', 'comp-1', 2, 'Table 2', 1)")
        driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count) VALUES ('tbl-3', 'comp-1', 3, 'Table 3', 1)")
        driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label) VALUES ('bg-1', 'comp-1', 'tbl-1', 1, '', 'Table 1')")
        driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label) VALUES ('bg-2', 'comp-1', 'tbl-2', 1, '', 'Table 2')")
        driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label) VALUES ('bg-3', 'comp-1', 'tbl-3', 1, '', 'Table 3')")
        driver.exec("INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-kot', 'comp-1', 'KOT1', 'Kitchen Printer', 'KITCHEN_KOT', '192.168.1.150', 9100, 1)")
        driver.exec("INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-cash', 'comp-1', 'RCPT1', 'Cashier Printer', 'COUNTER_RECEIPT', '192.168.1.151', 9100, 1)")
        driver.exec("INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default) VALUES ('loc-1', 'comp-1', 'outlet-1', 'KITCHEN', 'Main Kitchen', 1)")
        driver.exec("INSERT INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis) VALUES ('inv-milk', 'comp-1', 'MILK', 'Milk', 'RAW_INGREDIENT', 600, 500000)")
        driver.exec("INSERT INTO stock_balances (id, company_id, location_id, inventory_item_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at) VALUES ('sb-1', 'comp-1', 'loc-1', 'inv-milk', 2000000, 0, 600, ?)", arrayOf(now))
        driver.exec("INSERT INTO product_recipes (id, company_id, product_id, version, is_active) VALUES ('rec-latte', 'comp-1', 'p-latte', 1, 1)")
        driver.exec("INSERT INTO recipe_components (id, recipe_id, inventory_item_id, quantity_millis) VALUES ('rc-1', 'rec-latte', 'inv-milk', 200000)")
        driver.exec("INSERT INTO expense_categories (id, company_id, code, name) VALUES ('ec-1', 'comp-1', 'DAIRY', 'Dairy & Supplies')")
    }

    private val testAssetProvider = object : FrontendAssetProvider {
        override fun loadAsset(relativePath: String): Pair<ByteArray, String>? = when (relativePath) {
            "index.html" -> "<html><head><title>8it POS</title></head><body><div id='root'></div></body></html>".toByteArray() to "text/html"
            else -> null
        }
    }

    @Test
    fun `status calculator enforces offline-vs-online distinction`() {
        assertEquals(
            GatewayOperationalStatus.SETUP_REQUIRED,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(false, false, false, false, false, false))
        )
        assertEquals(
            GatewayOperationalStatus.LOCAL_GATEWAY_UNAVAILABLE,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(true, false, true, true, true, false))
        )
        assertEquals(
            GatewayOperationalStatus.PRINTER_UNAVAILABLE,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(true, true, true, true, false, false))
        )
        // Wi-Fi connected WITHOUT Internet/Railway must NEVER show Online!
        assertEquals(
            GatewayOperationalStatus.OFFLINE_BILLING_AVAILABLE,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(true, true, isWifiConnected = true, isInternetAndRailwayReachable = false, isPrinterAvailable = true, isSyncing = false))
        )
        assertEquals(
            GatewayOperationalStatus.SYNCHRONIZING,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(true, true, true, true, true, true))
        )
        assertEquals(
            GatewayOperationalStatus.ONLINE,
            GatewayStatusCalculator.resolveStatus(GatewayStatusSnapshot(true, true, true, true, true, false))
        )
    }

    @Test
    fun `complete 20-step offline POS HTTP, WebSocket, ESC-POS print & restart acceptance`() = runBlocking {
        val dbFile = File.createTempFile("phase_d_e2e_", ".db").apply { deleteOnExit() }
        val driver = JdbcGatewaySqlDriver(dbFile)
        GatewayMigrations.migrateUp(driver)
        seedDatabase(driver)

        val secret = "phase-d-secret-32-bytes-minimum!".toByteArray(StandardCharsets.UTF_8)
        val sec = GatewaySecurityManager(driver) { secret }
        val jobStore = InMemoryPrintJobStore()
        val transport = SimulatedPrinterTransport()
        val bridge = LocalGatewayPrintBridge(driver, jobStore, transport)
        val port = freePort()
        var server = GatewayKtorServer(driver, sec, testAssetProvider, "127.0.0.1", port, bridge)
        server.start(wait = false)

        val client = OkHttpClient.Builder().readTimeout(10, TimeUnit.SECONDS).build()
        val base = "http://127.0.0.1:$port"
        val jsonType = "application/json; charset=utf-8".toMediaType()

        fun post(path: String, body: String, token: String? = null, idemKey: String? = null): Pair<Int, JSONObject> {
            val req = Request.Builder().url("$base$path").post(body.toRequestBody(jsonType)).apply {
                if (token != null) header("Authorization", "Bearer $token")
                if (idemKey != null) header("X-Idempotency-Key", idemKey)
            }.build()
            client.newCall(req).execute().use { resp ->
                return resp.code to JSONObject(resp.body!!.string())
            }
        }

        fun get(path: String, token: String? = null): Pair<Int, String> {
            val req = Request.Builder().url("$base$path").get().apply {
                if (token != null) header("Authorization", "Bearer $token")
            }.build()
            client.newCall(req).execute().use { resp ->
                return resp.code to resp.body!!.string()
            }
        }

        try {
            // 1-2. Health, runtime injection, self-unregistering sw.js, and public QR 501 offline
            val (hCode, hBody) = get("/api/v1/health")
            assertEquals(200, hCode)
            assertTrue(hBody.contains("LOCAL_GATEWAY"))

            val (idxCode, idxBody) = get("/")
            assertEquals(200, idxCode)
            assertTrue(idxBody.contains("__8IT_GATEWAY_RUNTIME__"))

            val (swCode, swBody) = get("/sw.js")
            assertEquals(200, swCode)
            assertTrue(swBody.contains("8it-local-gateway-v1") && swBody.contains("startsWith('/api/')"))

            val (qrCode, qrBody) = get("/api/v1/public/menu/tbl-token-1")
            assertEquals(501, qrCode)
            assertTrue(qrBody.contains("NOT_SUPPORTED_OFFLINE"))

            // 3-4. Cashier & Waiter login + Admin login
            val (_, cLogin) = post("/api/v1/auth/login", """{"username":"cashier1","pin":"1234"}""")
            val cashierToken = cLogin.getJSONObject("data").getString("token")
            val (_, wLogin) = post("/api/v1/auth/offline-login", """{"username":"waiter1","pin":"2222"}""")
            val waiterToken = wLogin.getJSONObject("data").getString("token")
            val (_, aLogin) = post("/api/v1/auth/login", """{"username":"admin1","pin":"9999"}""")
            val adminToken = aLogin.getJSONObject("data").getString("token")

            // Connect authenticated WebSockets via /api/v1/realtime/ticket
            val (_, tRes) = post("/api/v1/realtime/ticket", "{}", waiterToken)
            val wsTicket = tRes.getJSONObject("data").getString("ticket")
            val wsEvents = CopyOnWriteArrayList<String>()
            val wsConnected = CountDownLatch(1)
            val wsKotLatch = CountDownLatch(1)
            val ws = client.newWebSocket(
                Request.Builder().url("ws://127.0.0.1:$port/ws?ticket=$wsTicket").build(),
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) { wsConnected.countDown() }
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        wsEvents.add(text)
                        if (text.contains("kot.created")) wsKotLatch.countDown()
                    }
                }
            )
            assertTrue(wsConnected.await(5, TimeUnit.SECONDS))

            // 5. Open two table sessions
            val (o1, s1Resp) = post("/api/v1/tables/tbl-1/open", """{"customerName":"Rifa"}""", waiterToken)
            assertEquals(200, o1)
            val sess1 = s1Resp.getJSONObject("data").getString("sessionId")

            val (o2, s2Resp) = post("/api/v1/tables/tbl-2/open", """{"customerName":"Arjun"}""", waiterToken)
            assertEquals(200, o2)
            val sess2 = s2Resp.getJSONObject("data").getString("sessionId")

            // 6-7. Initial KOT -> Kitchen printer TCP delivery + WS broadcast
            val (k1, _) = post("/api/v1/tables/sessions/$sess1/send-kot", """{"items":[{"productId":"p-latte","quantity":1}]}""", waiterToken)
            assertEquals(200, k1)
            assertTrue(wsKotLatch.await(5, TimeUnit.SECONDS))
            assertTrue(transport.prints.any { it.ip == "192.168.1.150" && it.text().contains("Caffe Latte") })

            // 8-9. Additional KOT on session 2
            val (k2, _) = post("/api/v1/tables/sessions/$sess2/send-kot", """{"items":[{"productId":"p-bun","quantity":2}]}""", waiterToken)
            assertEquals(200, k2)
            assertTrue(transport.prints.any { it.ip == "192.168.1.150" && it.text().contains("Bun Maskah") })

            // 10-11. Transfer session 1 -> tbl-3 -> verify TABLE TRANSFER - NO PREP
            val (trCode, _) = post("/api/v1/tables/sessions/$sess1/transfer", """{"targetTableId":"tbl-3"}""", waiterToken)
            assertEquals(200, trCode)
            assertTrue(transport.prints.any { it.ip == "192.168.1.150" && it.text().contains("TABLE TRANSFER - NO PREP") })

            // 12. Merge Table 3 and Table 2
            val (mCode, _) = post("/api/v1/tables/merge", """{"tableIds":["tbl-3","tbl-2"],"confirmMergeIfOccupied":true}""", waiterToken)
            assertEquals(200, mCode)

            // 13-15. Combined checkout with idempotency key -> Cashier receipt TCP delivery
            val checkoutBody = """{"sessionIds":["$sess1","$sess2"],"consolidatedLabel":"Table 3 + Table 2","tenders":[{"paymentMethod":"CASH","amountPaise":37800,"tenderedAmountPaise":50000}]}"""
            val (co1, co1Resp) = post("/api/v1/tables/combined-checkout", checkoutBody, cashierToken, "idem-co-1")
            assertEquals(200, co1)
            val invNum = co1Resp.getJSONObject("data").getString("invoiceNumber")
            // Idempotency replay must not create a second invoice or duplicate print
            val printCountAfterCheckout = transport.prints.size
            val (co2, co2Resp) = post("/api/v1/tables/combined-checkout", checkoutBody, cashierToken, "idem-co-1")
            assertEquals(200, co2)
            assertEquals(invNum, co2Resp.getJSONObject("data").getString("invoiceNumber"))
            assertEquals(printCountAfterCheckout, transport.prints.size)

            val receiptPrint = transport.prints.lastOrNull { it.ip == "192.168.1.151" }
            assertNotNull(receiptPrint)
            assertTrue(receiptPrint!!.text().contains("Please consume food within two hours."))
            assertTrue(receiptPrint.text().contains("Thank you for visiting! Have a wonderful day."))

            // 16. Verify local inventory deduction (2,000,000 - 200,000 = 1,800,000 millis)
            val (_, invItemsRaw) = get("/api/v1/inventory/items", cashierToken)
            assertTrue(invItemsRaw.contains("1800000"))

            // 17. Open cashier shift & record a cash-drawer expense
            val (shCode, _) = post("/api/v1/billing/cashier/shift/open", """{"openingFloatPaise":100000}""", cashierToken)
            assertEquals(200, shCode)
            val (expCode, _) = post("/api/v1/expenses", """{"categoryId":"ec-1","description":"Milk purchase","amountPaise":5000,"paidAmountPaise":5000}""", cashierToken)
            assertEquals(200, expCode)

            // 18. Verify local profitability report (Admin)
            val (repCode, repRaw) = get("/api/v1/reports/profitability", adminToken)
            assertEquals(200, repCode)
            assertTrue(repRaw.contains("grossSales"))

            // Event replay check
            val (evCode, evRaw) = get("/api/v1/realtime/events?sinceSeq=0&limit=50", waiterToken)
            assertEquals(200, evCode)
            assertTrue(JSONObject(evRaw).getJSONObject("data").getJSONArray("events").length() >= 3)

            // Test printer failure + UNCERTAIN no-auto-reprint + authorized manual reprint
            transport.injectMode = "UNCERTAIN"
            val (_, uLogin) = post("/api/v1/billing/invoices", """{"items":[{"productId":"p-bun","quantity":1}],"tenders":[{"paymentMethod":"CASH","amountPaise":10500,"tenderedAmountPaise":10500}]}""", cashierToken, "idem-unc-1")
            assertNotNull(uLogin)
            val uncertainJobs = jobStore.getUncertainJobs()
            assertEquals(1, uncertainJobs.size)
            val printsBeforeDrain = transport.prints.size
            bridge.drainPendingJobs("comp-1") // Must NOT auto-reprint UNCERTAIN!
            assertEquals(printsBeforeDrain, transport.prints.size)

            // Authorized manual reprint when printer recovers
            transport.injectMode = "OK"
            val (rpCode, _) = post("/api/v1/print-jobs/${uncertainJobs[0].jobId}/reprint", """{"reason":"Paper jam cleared"}""", cashierToken)
            assertEquals(200, rpCode)
            assertEquals(printsBeforeDrain + 1, transport.prints.size)

            ws.close(1000, "done")

            // 19-20. Restart server against same SQLite DB & verify persistence + zero duplicate prints
            server.stop()
            val port2 = freePort()
            server = GatewayKtorServer(driver, sec, testAssetProvider, "127.0.0.1", port2, bridge)
            server.start(wait = false)
            val diagReq = Request.Builder().url("http://127.0.0.1:$port2/api/v1/gateway/diagnostics").header("Authorization", "Bearer $adminToken").build()
            client.newCall(diagReq).execute().use { resp ->
                assertEquals(200, resp.code)
                val d = JSONObject(resp.body!!.string()).getJSONObject("data")
                assertTrue(d.getLong("invoiceCount") >= 2L)
                assertTrue(d.getLong("pendingOutbox") >= 2L)
            }
            val printsBeforeRestartDrain = transport.prints.size
            bridge.drainPendingJobs("comp-1")
            assertEquals(printsBeforeRestartDrain, transport.prints.size)
        } finally {
            server.stop()
            driver.close()
        }
    }
}
