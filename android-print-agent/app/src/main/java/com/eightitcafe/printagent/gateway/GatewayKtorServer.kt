package com.eightitcafe.printagent.gateway

import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.receiveText
import io.ktor.server.response.header
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.routing.get
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.DefaultWebSocketSession
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import io.ktor.websocket.CloseReason
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.util.concurrent.CopyOnWriteArrayList

interface FrontendAssetProvider {
    fun loadAsset(relativePath: String): Pair<ByteArray, String>?
}

/**
 * Production-grade embedded Ktor CIO HTTP & WebSocket server for the Android POS Gateway.
 * Serves the bundled React frontend, local REST endpoints, authenticated WebSocket events,
 * and health/readiness diagnostics without requiring Railway, Vercel, or Internet access.
 */
class GatewayKtorServer(
    private val driver: GatewaySqlDriver,
    private val securityManager: GatewaySecurityManager,
    private val assetProvider: FrontendAssetProvider,
    private val host: String = "0.0.0.0",
    private val port: Int = 8443
) {
    private var engine: ApplicationEngine? = null
    private val wsSessions = CopyOnWriteArrayList<DefaultWebSocketSession>()
    private val sequenceAllocator = GatewaySequenceAllocator(driver)
    val inventoryEngine = AndroidInventoryEngine(driver)
    val billingEngine = AndroidBillingEngine(driver, sequenceAllocator, inventoryEngine)
    val tableAndKotEngine = AndroidTableAndKotEngine(driver, billingEngine, inventoryEngine)
    val supplierAndExpenseEngine = AndroidSupplierAndExpenseEngine(driver, inventoryEngine)
    val reportsEngine = AndroidReportsEngine(driver)

    private suspend fun withAuthed(call: ApplicationCall, block: suspend (GatewayAuthUser) -> JSONObject) {
        val token = call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim() ?: ""
        if (token.isEmpty()) {
            call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
            return
        }
        try {
            val user = securityManager.verifyJwt(token)
            val data = block(user)
            call.respondText(JSONObject().apply { put("success", true); put("data", data) }.toString(), ContentType.Application.Json)
        } catch (e: GatewaySecurityException) {
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", e.code); put("message", e.message) })
                }.toString(),
                ContentType.Application.Json,
                HttpStatusCode.fromValue(e.httpStatus)
            )
        }
    }

    @Volatile
    var boundPort: Int = port
        private set

    fun start(wait: Boolean = false) {
        if (engine != null) return
        val srv = embeddedServer(CIO, port = port, host = host) {
            install(WebSockets)
            routing {
                get("/api/v1/health") {
                    call.respondText(
                        """{"success":true,"data":{"status":"healthy","mode":"LOCAL_GATEWAY"}}""",
                        ContentType.Application.Json
                    )
                }

                get("/api/v1/ready") {
                    val gw = driver.query("SELECT gateway_id, authority_mode FROM gateway_state WHERE id = 1")
                    val ready = gw.isNotEmpty()
                    val code = if (ready) HttpStatusCode.OK else HttpStatusCode.ServiceUnavailable
                    call.respondText(
                        """{"success":$ready,"data":{"ready":$ready}}""",
                        ContentType.Application.Json,
                        code
                    )
                }

                get("/gateway-runtime.js") {
                    call.response.header(HttpHeaders.CacheControl, "no-store")
                    call.respondText(
                        """window.__8IT_GATEWAY_RUNTIME__={sameOrigin:true,mode:"LOCAL_GATEWAY"};""",
                        ContentType.Application.JavaScript
                    )
                }

                post("/api/v1/auth/offline-login") {
                    try {
                        val body = JSONObject(call.receiveText())
                        val username = body.optString("username", "")
                        val pin = body.optString("pin", "")
                        val companyId = if (body.has("companyId") && !body.isNull("companyId")) body.getString("companyId") else null
                        if (username.isBlank() || pin.isBlank()) {
                            call.respondText(
                                """{"success":false,"error":{"code":"VALIDATION_FAILED","message":"username and pin are required."}}""",
                                ContentType.Application.Json,
                                HttpStatusCode.BadRequest
                            )
                            return@post
                        }
                        val (token, user) = securityManager.authenticateOfflinePin(username, pin, companyId)
                        val resp = JSONObject().apply {
                            put("success", true)
                            put("data", JSONObject().apply {
                                put("token", token)
                                put("offlineMode", true)
                                put("user", JSONObject().apply {
                                    put("id", user.userId)
                                    put("username", user.username)
                                    put("fullName", user.fullName)
                                    put("role", user.roleCode)
                                    put("companyId", user.companyId)
                                    put("outletId", user.outletId)
                                })
                            })
                        }
                        call.respondText(resp.toString(), ContentType.Application.Json)
                    } catch (e: GatewaySecurityException) {
                        call.respondText(
                            JSONObject().apply {
                                put("success", false)
                                put("error", JSONObject().apply {
                                    put("code", e.code)
                                    put("message", e.message)
                                })
                            }.toString(),
                            ContentType.Application.Json,
                            HttpStatusCode.fromValue(e.httpStatus)
                        )
                    }
                }

                get("/api/v1/gateway/diagnostics") {
                    val authHeader = call.request.headers[HttpHeaders.Authorization] ?: ""
                    val token = authHeader.removePrefix("Bearer ").trim()
                    if (token.isEmpty()) {
                        call.respondText(
                            """{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}""",
                            ContentType.Application.Json,
                            HttpStatusCode.Unauthorized
                        )
                        return@get
                    }
                    try {
                        val user = securityManager.verifyJwt(token)
                        if (user.roleCode !in setOf("ADMIN", "STORE_MANAGER")) {
                            call.respondText(
                                """{"success":false,"error":{"code":"FORBIDDEN","message":"Admin role required."}}""",
                                ContentType.Application.Json,
                                HttpStatusCode.Forbidden
                            )
                            return@get
                        }
                        val pending = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val invCount = ((driver.query("SELECT COUNT(*) AS c FROM invoices").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        call.respondText(
                            """{"success":true,"data":{"pendingOutbox":$pending,"invoiceCount":$invCount,"wsClients":${wsSessions.size}}}""",
                            ContentType.Application.Json
                        )
                    } catch (e: GatewaySecurityException) {
                        call.respondText(
                            """{"success":false,"error":{"code":"${e.code}","message":"${e.message}"}}""",
                            ContentType.Application.Json,
                            HttpStatusCode.fromValue(e.httpStatus)
                        )
                    }
                }

                // --- Phase C Operational POS Routes ---
                get("/api/v1/billing/invoices") {
                    withAuthed(call) { user ->
                        JSONObject().apply { put("invoices", billingEngine.listInvoices(user.companyId)) }
                    }
                }
                post("/api/v1/billing/invoices") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val idem = call.request.headers["X-Idempotency-Key"]
                        val itemsArr = body.getJSONArray("items")
                        val items = (0 until itemsArr.length()).map { i ->
                            val o = itemsArr.getJSONObject(i)
                            BillingLineItemInput(o.getString("productId"), o.getInt("quantity"), o.optString("notes", null))
                        }
                        val tendersArr = body.optJSONArray("tenders") ?: JSONArray()
                        val tenders = (0 until tendersArr.length()).map { i ->
                            val o = tendersArr.getJSONObject(i)
                            TenderInput(o.getString("paymentMethod"), o.getLong("amountPaise"), if (o.has("tenderedAmountPaise")) o.getLong("tenderedAmountPaise") else null)
                        }
                        val data = billingEngine.createAndCheckoutInvoice(
                            user = user, items = items, tenders = tenders,
                            orderType = body.optString("orderType", "COUNTER"),
                            discountPaise = body.optLong("discountPaise", 0L),
                            packagingChargePaise = body.optLong("packagingChargePaise", 0L),
                            isInterstate = body.optBoolean("isInterstate", false),
                            customerName = if (body.has("customerName")) body.optString("customerName") else null,
                            tableSessionId = if (body.has("tableSessionId")) body.optString("tableSessionId") else null,
                            idempotencyKey = idem
                        )
                        broadcastEvent("""{"type":"invoice.created","invoiceNumber":"${data.getString("invoiceNumber")}"}""")
                        data
                    }
                }
                post("/api/v1/billing/shifts/open") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        billingEngine.openCashierShift(user, body.optLong("openingFloatPaise", 0L))
                    }
                }
                post("/api/v1/billing/shifts/close") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        billingEngine.closeCashierShift(user, body.getString("shiftId"), body.getLong("actualCashPaise"))
                    }
                }
                get("/api/v1/tables") {
                    withAuthed(call) { user -> JSONObject().apply { put("tables", tableAndKotEngine.listTables(user.companyId)) } }
                }
                post("/api/v1/tables/{id}/open") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val data = tableAndKotEngine.openTableSession(
                            user, call.parameters["id"]!!,
                            if (body.has("billingGroupId")) body.optString("billingGroupId") else null,
                            if (body.has("customerName")) body.optString("customerName") else null
                        )
                        broadcastEvent("""{"type":"table.updated","tableId":"${call.parameters["id"]}"}""")
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/kot") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val itemsArr = body.getJSONArray("items")
                        val items = (0 until itemsArr.length()).map { i ->
                            val o = itemsArr.getJSONObject(i)
                            BillingLineItemInput(o.getString("productId"), o.getInt("quantity"), o.optString("notes", null))
                        }
                        val data = tableAndKotEngine.addOrderItemsAndSendKot(user, call.parameters["id"]!!, items, if (body.has("printerId")) body.optString("printerId") else null)
                        broadcastEvent("""{"type":"kot.created","kotNumber":"${data.getString("kotNumber")}"}""")
                        data
                    }
                }
                post("/api/v1/tables/merge") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val arr = body.getJSONArray("tableIds")
                        val ids = (0 until arr.length()).map { arr.getString(it) }
                        tableAndKotEngine.mergeTables(user, ids, body.optBoolean("confirmMergeIfOccupied", false))
                    }
                }
                post("/api/v1/tables/sessions/{id}/transfer") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        tableAndKotEngine.transferTableSession(user, call.parameters["id"]!!, body.getString("targetTableId"), if (body.has("printerId")) body.optString("printerId") else null)
                    }
                }
                post("/api/v1/tables/combined-checkout") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val sArr = body.getJSONArray("sessionIds")
                        val sIds = (0 until sArr.length()).map { sArr.getString(it) }
                        val tArr = body.getJSONArray("tenders")
                        val tenders = (0 until tArr.length()).map { i ->
                            val o = tArr.getJSONObject(i)
                            TenderInput(o.getString("paymentMethod"), o.getLong("amountPaise"), if (o.has("tenderedAmountPaise")) o.getLong("tenderedAmountPaise") else null)
                        }
                        tableAndKotEngine.checkoutCombinedSessions(user, sIds, tenders, body.optString("consolidatedLabel", "Combined"), call.request.headers["X-Idempotency-Key"])
                    }
                }
                get("/api/v1/inventory/alerts/low-stock") {
                    withAuthed(call) { user -> JSONObject().apply { put("alerts", inventoryEngine.getLowStockAlerts(user.companyId)) } }
                }
                post("/api/v1/expenses") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        supplierAndExpenseEngine.createExpense(
                            user, body.getString("categoryId"), body.getString("description"),
                            body.getLong("amountPaise"), body.optLong("paidAmountPaise", 0L),
                            body.optString("paymentMethod", "CASH"), body.optString("paymentSource", "POS_CASH_DRAWER"),
                            body.optBoolean("requiresApproval", false)
                        )
                    }
                }
                get("/api/v1/reports/profitability") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                        reportsEngine.getProfitabilityAndSalesSummary(user.companyId)
                    }
                }
                get("/api/v1/public/menu/{...}") {
                    call.respondText(
                        """{"success":false,"error":{"code":"NOT_SUPPORTED_OFFLINE","message":"Digital QR menu requires internet. Please ask a waiter for assistance."}}""",
                        ContentType.Application.Json,
                        HttpStatusCode.NotImplemented
                    )
                }

                webSocket("/ws") {
                    val token = call.request.queryParameters["ticket"]
                        ?: call.request.queryParameters["token"]
                        ?: call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim()
                        ?: ""
                    if (token.isEmpty()) {
                        close(CloseReason(CloseReason.Codes.VIOLATED_POLICY, "Unauthorized"))
                        return@webSocket
                    }
                    try {
                        val user = securityManager.verifyJwt(token)
                        wsSessions.add(this)
                        send(Frame.Text("""{"type":"connected","companyId":"${user.companyId}","role":"${user.roleCode}"}"""))
                        for (frame in incoming) {
                            // Keep-alive / client acks
                        }
                    } catch (_: Exception) {
                        close(CloseReason(CloseReason.Codes.VIOLATED_POLICY, "Invalid ticket"))
                    } finally {
                        wsSessions.remove(this)
                    }
                }

                get("/{...}") {
                    val reqPath = call.request.local.uri.substringBefore('?').trimStart('/')
                    val resolved = if (reqPath.isEmpty() || !reqPath.contains('.')) "index.html" else reqPath
                    val asset = assetProvider.loadAsset(resolved)
                    if (asset == null) {
                        call.respondText("Not Found", ContentType.Text.Plain, HttpStatusCode.NotFound)
                        return@get
                    }
                    val (bytes, mime) = asset
                    if (resolved == "index.html") {
                        val html = String(bytes, Charsets.UTF_8).replace(
                            "<head>",
                            """<head><script>window.__8IT_GATEWAY_RUNTIME__={sameOrigin:true,mode:"LOCAL_GATEWAY"};</script>"""
                        )
                        call.response.header(HttpHeaders.CacheControl, "no-store")
                        call.respondText(html, ContentType.Text.Html)
                    } else {
                        call.respondBytes(bytes, ContentType.parse(mime))
                    }
                }
            }
        }
        srv.start(wait = wait)
        engine = srv
        if (port > 0) boundPort = port
    }

    suspend fun broadcastEvent(eventJson: String) {
        for (sess in wsSessions) {
            try {
                sess.send(Frame.Text(eventJson))
            } catch (_: Exception) {
                wsSessions.remove(sess)
            }
        }
    }

    fun stop() {
        engine?.stop(500, 1500)
        engine = null
        wsSessions.clear()
    }

    companion object {
        fun detectLocalLanIp(): String {
            return try {
                NetworkInterface.getNetworkInterfaces()?.toList()
                    ?.flatMap { it.inetAddresses.toList() }
                    ?.firstOrNull { !it.isLoopbackAddress && it is Inet4Address }
                    ?.hostAddress ?: "127.0.0.1"
            } catch (_: Exception) {
                "127.0.0.1"
            }
        }
    }
}
