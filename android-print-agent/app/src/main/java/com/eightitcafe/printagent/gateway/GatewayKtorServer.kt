package com.eightitcafe.printagent.gateway

import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.server.application.ApplicationCall
import io.ktor.server.application.ApplicationCallPipeline
import io.ktor.server.application.call
import io.ktor.server.application.install
import io.ktor.server.cio.CIO
import io.ktor.server.engine.ApplicationEngine
import io.ktor.server.engine.embeddedServer
import io.ktor.server.request.httpMethod
import io.ktor.server.request.receiveText
import io.ktor.server.response.header
import io.ktor.server.response.respond
import io.ktor.server.response.respondBytes
import io.ktor.server.response.respondText
import io.ktor.server.routing.delete
import io.ktor.server.routing.get
import io.ktor.server.routing.options
import io.ktor.server.routing.patch
import io.ktor.server.routing.post
import io.ktor.server.routing.routing
import io.ktor.server.websocket.WebSockets
import io.ktor.server.websocket.webSocket
import io.ktor.websocket.CloseReason
import io.ktor.websocket.DefaultWebSocketSession
import io.ktor.websocket.Frame
import io.ktor.websocket.close
import org.json.JSONArray
import org.json.JSONObject
import java.net.Inet4Address
import java.net.NetworkInterface
import java.time.Instant
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedDeque
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicLong

interface FrontendAssetProvider {
    fun loadAsset(relativePath: String): Pair<ByteArray, String>?
}

/**
 * Production-grade embedded Ktor CIO HTTP & WebSocket server for the Android POS Gateway.
 * Serves the bundled React frontend, local REST endpoints, authenticated WebSocket events
 * with monotonic sequence replay, and bridges print jobs to the native ESC/POS pipeline.
 */
class GatewayKtorServer(
    private val driver: GatewaySqlDriver,
    private val securityManager: GatewaySecurityManager,
    private val assetProvider: FrontendAssetProvider,
    private val host: String = "0.0.0.0",
    private val port: Int = 8443,
    var printBridge: LocalGatewayPrintBridge? = null,
    var caCertificatePemProvider: (() -> String?)? = null,
    var allowedCorsOrigins: Set<String> = emptySet(),
    var cloudSessionVerifier: ((cloudBaseUrl: String, token: String) -> JSONObject?)? = null,
    var cloudLoginVerifier: ((cloudBaseUrl: String, username: String, password: String, companyId: String?) -> CloudLoginResult)? = null,
    var backupDirProvider: (() -> java.io.File)? = null,
    var backupKeyProvider: (() -> ByteArray)? = null,
    var cloudCredentialsProvider: (() -> GatewayCloudCredentials?)? = null
) {
    private var engine: ApplicationEngine? = null
    private val wsSessions = CopyOnWriteArrayList<DefaultWebSocketSession>()
    private val eventSeq = AtomicLong(0L)
    private val eventReplay = ConcurrentLinkedDeque<JSONObject>()
    private val qrGuestSessions = java.util.concurrent.ConcurrentHashMap<String, JSONObject>()
    private val qrOrderIdempotency = java.util.concurrent.ConcurrentHashMap<String, JSONObject>()
    private val guestWsTickets = java.util.concurrent.ConcurrentHashMap<String, Pair<String, Long>>()
    private val localCombinedRequests = java.util.concurrent.ConcurrentHashMap<String, JSONObject>()
    private val sequenceAllocator = GatewaySequenceAllocator(driver)

    val inventoryEngine = AndroidInventoryEngine(driver)
    val billingEngine = AndroidBillingEngine(driver, sequenceAllocator, inventoryEngine)
    val tableAndKotEngine = AndroidTableAndKotEngine(driver, billingEngine, inventoryEngine)
    val supplierAndExpenseEngine = AndroidSupplierAndExpenseEngine(driver, inventoryEngine)
    val reportsEngine = AndroidReportsEngine(driver)

    private suspend fun withAuthed(call: ApplicationCall, block: suspend (GatewayAuthUser) -> Any) {
        val token = call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim() ?: ""
        if (token.isEmpty()) {
            call.respondText(
                """{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}""",
                ContentType.Application.Json,
                HttpStatusCode.Unauthorized
            )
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
        } catch (e: Exception) {
            val isBadInput = e is org.json.JSONException || e is IllegalArgumentException
            val status = if (isBadInput) HttpStatusCode.BadRequest else HttpStatusCode.InternalServerError
            val code = if (isBadInput) "VALIDATION_FAILED" else "INTERNAL_ERROR"
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", code); put("message", e.message ?: "Request failed") })
                }.toString(),
                ContentType.Application.Json,
                status
            )
        }
    }

    private suspend fun withAuthedEnvelope(call: ApplicationCall, block: suspend (GatewayAuthUser) -> JSONObject) {
        val token = call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim() ?: ""
        if (token.isEmpty()) {
            call.respondText(
                """{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}""",
                ContentType.Application.Json,
                HttpStatusCode.Unauthorized
            )
            return
        }
        try {
            val user = securityManager.verifyJwt(token)
            val envelope = block(user)
            envelope.put("success", true)
            call.respondText(envelope.toString(), ContentType.Application.Json)
        } catch (e: GatewaySecurityException) {
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", e.code); put("message", e.message) })
                }.toString(),
                ContentType.Application.Json,
                HttpStatusCode.fromValue(e.httpStatus)
            )
        } catch (e: Exception) {
            val isBadInput = e is org.json.JSONException || e is IllegalArgumentException
            val status = if (isBadInput) HttpStatusCode.BadRequest else HttpStatusCode.InternalServerError
            val code = if (isBadInput) "VALIDATION_FAILED" else "INTERNAL_ERROR"
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", code); put("message", e.message ?: "Request failed") })
                }.toString(),
                ContentType.Application.Json,
                status
            )
        }
    }

    private suspend fun drainPrints(companyId: String) {
        try {
            printBridge?.drainPendingJobs(companyId)
        } catch (_: Exception) {
            // Print errors are persisted in print_jobs & PrintJobStore; never fail committed POS mutations
        }
    }

    @Volatile
    var boundPort: Int = port
        private set

    fun start(wait: Boolean = false) {
        if (engine != null) return
        val srv = embeddedServer(CIO, port = port, host = host) {
            install(WebSockets)
            intercept(ApplicationCallPipeline.Plugins) {
                val origin = call.request.headers[HttpHeaders.Origin]
                if (!origin.isNullOrBlank()) {
                    val ownIps = NetworkInterface.getNetworkInterfaces()?.toList().orEmpty()
                        .flatMap { it.inetAddresses.toList() }
                        .filterIsInstance<Inet4Address>()
                        .filter { !it.isLoopbackAddress }
                        .mapNotNull { it.hostAddress }
                    val explicitOrigins = mutableSetOf(
                        "https://8it-cafe-frontend.vercel.app",
                        "http://localhost:5173",
                        "http://127.0.0.1:5173",
                        "http://127.0.0.1:$port",
                        "https://127.0.0.1:$port",
                        "http://localhost:$port",
                        "https://localhost:$port"
                    )
                    for (ip in ownIps) {
                        explicitOrigins.add("http://$ip:$port")
                        explicitOrigins.add("https://$ip:$port")
                    }
                    explicitOrigins.addAll(allowedCorsOrigins)
                    if (origin in explicitOrigins) {
                        call.response.header(HttpHeaders.AccessControlAllowOrigin, origin)
                        call.response.header(HttpHeaders.Vary, "Origin")
                        call.response.header(HttpHeaders.AccessControlAllowMethods, "GET, POST, PUT, PATCH, DELETE, OPTIONS")
                        call.response.header(
                            HttpHeaders.AccessControlAllowHeaders,
                            "Authorization, Content-Type, X-Idempotency-Key, X-Client-Request-Id"
                        )
                    }
                }
            }
            routing {
                options("{...}") {
                    call.respond(HttpStatusCode.NoContent)
                }
                get("/api/v1/health") {
                    call.respondText(
                        """{"success":true,"data":{"status":"healthy","mode":"LOCAL_GATEWAY"}}""",
                        ContentType.Application.Json
                    )
                }

                get("/api/v1/gateway/ca-cert") {
                    val pem = caCertificatePemProvider?.invoke()
                    if (pem.isNullOrBlank()) {
                        call.respondText("TLS certificate not active", ContentType.Text.Plain, HttpStatusCode.NotFound)
                    } else {
                        call.response.header(HttpHeaders.ContentDisposition, "attachment; filename=\"8it-gateway-ca.crt\"")
                        call.respondText(pem, ContentType.parse("application/x-pem-file"))
                    }
                }

                get("/ca.crt") {
                    val pem = caCertificatePemProvider?.invoke()
                    if (pem.isNullOrBlank()) {
                        call.respondText("TLS certificate not active", ContentType.Text.Plain, HttpStatusCode.NotFound)
                    } else {
                        call.response.header(HttpHeaders.ContentDisposition, "attachment; filename=\"8it-gateway-ca.crt\"")
                        call.respondText(pem, ContentType.parse("application/x-pem-file"))
                    }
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

                get("/api/v1/gateway/identity") {
                    val gw = driver.query(
                        """
                        SELECT gateway_id, company_id, outlet_id, gateway_name, authority_mode,
                               authority_generation, last_replica_seq, last_replica_at,
                               failover_lease_enabled, cloud_writer_lease_until
                        FROM gateway_state WHERE id = 1
                        """.trimIndent()
                    )
                    if (gw.isEmpty()) {
                        call.respondText(
                            """{"success":false,"error":{"code":"GATEWAY_NOT_PROVISIONED","message":"Local gateway is not provisioned."}}""",
                            ContentType.Application.Json,
                            HttpStatusCode.ServiceUnavailable
                        )
                        return@get
                    }
                    val row = gw[0]
                    val pendingOutbox = (driver.query(
                        "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')"
                    ).firstOrNull()?.get("cnt") as? Number)?.toInt() ?: 0
                    val payload = JSONObject().apply {
                        put("success", true)
                        put("data", JSONObject().apply {
                            put("gatewayId", row["gateway_id"])
                            put("companyId", row["company_id"])
                            put("outletId", row["outlet_id"])
                            put("gatewayName", row["gateway_name"])
                            put("authorityMode", row["authority_mode"])
                            put("authorityGeneration", (row["authority_generation"] as? Number)?.toLong() ?: 1L)
                            put("lastReplicaSeq", (row["last_replica_seq"] as? Number)?.toLong() ?: 0L)
                            put("lastReplicaAt", row["last_replica_at"] ?: JSONObject.NULL)
                            put("failoverLeaseEnabled", ((row["failover_lease_enabled"] as? Number)?.toInt() ?: 0) != 0)
                            put("cloudWriterLeaseUntil", row["cloud_writer_lease_until"] ?: JSONObject.NULL)
                            put("pendingOutboxCount", pendingOutbox)
                        })
                    }
                    call.respondText(payload.toString(), ContentType.Application.Json)
                }

                post("/api/v1/gateway/failover-local") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "CASHIER"))
                        val nowIso = java.time.Instant.now().toString()
                        val creds = cloudCredentialsProvider?.invoke()
                        var handoverResp: JSONObject? = null
                        if (creds != null) {
                            runCatching {
                                driver.exec(
                                    "UPDATE gateway_state SET authority_transition_state = 'PREPARING_LOCAL', updated_at = ? WHERE id = 1",
                                    arrayOf(nowIso)
                                )
                                val client = AndroidCloudSyncClient()
                                // Pull any final cloud delta before fencing cloud writes
                                runCatching {
                                    val gwSeq = ((driver.query("SELECT last_replica_seq FROM gateway_state WHERE id = 1").firstOrNull()?.get("last_replica_seq") as? Number)?.toLong()) ?: 0L
                                    val delta = client.fetchReplicaDelta(creds, gwSeq, 100)
                                    val changes = delta.optJSONArray("changes") ?: JSONArray()
                                    if (changes.length() > 0) {
                                        CloudBootstrapImporter(driver).applyReplicaDeltas(creds.companyId, creds.outletId, changes)
                                    }
                                }
                                handoverResp = client.failoverLocalViaGateway(creds, "MANUAL_LOCAL_HANDOVER")
                            }
                        }

                        if (handoverResp != null) {
                            val cloudGen = handoverResp!!.optLong("active_authority_generation", handoverResp!!.optLong("authorityGeneration", 1L))
                            driver.inImmediateTransaction {
                                driver.exec(
                                    """
                                    UPDATE gateway_state SET
                                        authority_mode = 'LOCAL_FAILOVER',
                                        authority_generation = MAX(authority_generation, ?),
                                        manual_local_mode = 1,
                                        authority_transition_state = 'IDLE',
                                        last_authority_error = NULL,
                                        updated_at = ?
                                    WHERE id = 1
                                    """.trimIndent(),
                                    arrayOf(cloudGen, java.time.Instant.now().toString())
                                )
                            }
                            publishCommittedEvent(user.companyId, "authority.changed", JSONObject().apply {
                                put("authorityMode", "LOCAL_FAILOVER")
                                put("manualLocalMode", true)
                                put("reason", "ACKNOWLEDGED_CLOUD_HANDOVER")
                            })
                            JSONObject().apply {
                                put("activated", true)
                                put("reason", "ACKNOWLEDGED_CLOUD_HANDOVER")
                                put("authorityMode", "LOCAL_FAILOVER")
                                put("manualLocalMode", true)
                            }
                        } else {
                            val check = AndroidPosSupport.evaluateLeaseFailover(
                                driver,
                                lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                                failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                            )
                            if (!check.allowed) {
                                driver.exec(
                                    "UPDATE gateway_state SET pending_local_takeover = 1, authority_transition_state = 'PREPARING_LOCAL', last_authority_error = ?, updated_at = ? WHERE id = 1",
                                    arrayOf(check.reason, java.time.Instant.now().toString())
                                )
                                GatewayForegroundService.triggerSyncNow()
                                throw GatewaySecurityException(
                                    "FAILOVER_WAIT_REQUIRED",
                                    409,
                                    "Safety lease active (${check.reason}). Wait ${check.remainingWaitSeconds}s."
                                )
                            }
                            val (activated, reason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                                driver,
                                lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                                failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                            )
                            if (!activated) {
                                throw GatewaySecurityException("FAILOVER_DENIED", 409, "Local failover denied: $reason")
                            }
                            driver.exec(
                                "UPDATE gateway_state SET manual_local_mode = 1, pending_local_takeover = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                                arrayOf(java.time.Instant.now().toString())
                            )
                            publishCommittedEvent(user.companyId, "authority.changed", JSONObject().apply {
                                put("authorityMode", "LOCAL_FAILOVER")
                                put("manualLocalMode", true)
                                put("reason", reason)
                            })
                            JSONObject().apply {
                                put("activated", true)
                                put("reason", reason)
                                put("authorityMode", "LOCAL_FAILOVER")
                                put("manualLocalMode", true)
                            }
                        }
                    }
                }

                post("/api/v1/gateway/restore-online") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "CASHIER"))
                        val nowIso = java.time.Instant.now().toString()
                        driver.exec(
                            "UPDATE gateway_state SET manual_local_mode = 0, authority_transition_state = 'SYNCHRONIZING', updated_at = ? WHERE id = 1",
                            arrayOf(nowIso)
                        )
                        val pending = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val conflicts = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'CONFLICT'").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val creds = cloudCredentialsProvider?.invoke()
                        var restoredImmediately = false
                        if (creds != null && pending == 0L && conflicts == 0L) {
                            runCatching {
                                val resp = AndroidCloudSyncClient().restoreCloudPrimaryViaGateway(creds, 0)
                                val restoredMode = resp.optString("authority_mode", resp.optString("authorityMode", "CLOUD_PRIMARY"))
                                val restoredGen = resp.optLong("active_authority_generation", resp.optLong("authorityGeneration", 1L))
                                if (restoredMode == "CLOUD_PRIMARY") {
                                    driver.exec(
                                        "UPDATE gateway_state SET authority_mode = 'CLOUD_PRIMARY', authority_generation = MAX(authority_generation, ?), manual_local_mode = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                                        arrayOf(restoredGen, java.time.Instant.now().toString())
                                    )
                                    restoredImmediately = true
                                    publishCommittedEvent(user.companyId, "authority.changed", JSONObject().apply {
                                        put("authorityMode", "CLOUD_PRIMARY")
                                        put("manualLocalMode", false)
                                    })
                                }
                            }
                        }
                        if (!restoredImmediately) {
                            GatewayForegroundService.triggerSyncNow()
                        }
                        val gwRow = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1").firstOrNull()
                        JSONObject().apply {
                            put("syncTriggered", true)
                            put("authorityMode", (gwRow?.get("authority_mode") as? String) ?: "CLOUD_PRIMARY")
                            put("pendingOutboxCount", pending)
                            put("manualLocalMode", false)
                        }
                    }
                }

                get("/gateway-runtime.js") {
                    call.response.header(HttpHeaders.CacheControl, "no-store")
                    val gwRow = driver.query("SELECT cloud_base_url, authority_mode FROM gateway_state WHERE id = 1").firstOrNull()
                    val cloudBase = JSONObject.quote((gwRow?.get("cloud_base_url") as? String)?.trimEnd('/') ?: "")
                    val authMode = JSONObject.quote((gwRow?.get("authority_mode") as? String) ?: "CLOUD_PRIMARY")
                    call.respondText(
                        """window.__8IT_GATEWAY_RUNTIME__={sameOrigin:true,mode:"LOCAL_GATEWAY",cloudBaseUrl:$cloudBase,authorityMode:$authMode};""",
                        ContentType.Application.JavaScript
                    )
                }

                get("/sw.js") {
                    call.response.header(HttpHeaders.CacheControl, "no-store")
                    val swCode = """
                        const CACHE_NAME = '8it-local-gateway-v1-3-5';
                        const SHELL_URLS = ['/', '/index.html', '/manifest.webmanifest', '/gateway-runtime.js', '/icons/icon.svg'];
                        self.addEventListener('install', (e) => {
                          e.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_URLS).catch(() => {})).then(() => self.skipWaiting()));
                        });
                        self.addEventListener('activate', (e) => {
                          e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
                        });
                        self.addEventListener('fetch', (e) => {
                          const req = e.request;
                          const url = new URL(req.url);
                          if (url.pathname.startsWith('/api/') || url.pathname === '/ws' || req.method !== 'GET') return;
                          if (req.mode === 'navigate') {
                            e.respondWith(fetch(req).catch(() => caches.match('/index.html') || caches.match('/')));
                            return;
                          }
                          e.respondWith(caches.match(req).then((c) => c || fetch(req).then((nr) => {
                            if (nr && nr.status === 200) {
                              const copy = nr.clone();
                              caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
                            }
                            return nr;
                          }).catch(() => c)));
                        });
                    """.trimIndent()
                    call.respondText(swCode, ContentType.Application.JavaScript)
                }

                // --- Authentication ---
                post("/api/v1/auth/offline-login") {
                    handlePinLogin(call)
                }
                post("/api/v1/auth/login") {
                    handleUnifiedLogin(call)
                }
                post("/api/v1/auth/session-exchange") {
                    handleSessionExchange(call)
                }
                get("/api/v1/auth/me") {
                    withAuthed(call) { user ->
                        JSONObject().apply {
                            put("user", userToJson(user))
                            put("offlineMode", true)
                        }
                    }
                }
                post("/api/v1/auth/logout") {
                    withAuthed(call) { JSONObject().apply { put("loggedOut", true) } }
                }
                post("/api/v1/auth/switch-cashier") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val targetUserId = body.getString("targetUserId")
                        val pin = body.getString("pin")
                        val rows = driver.query(
                            "SELECT username FROM staff_offline_auth WHERE user_id = ? AND company_id = ?",
                            arrayOf(targetUserId, user.companyId)
                        )
                        if (rows.isEmpty()) throw GatewaySecurityException("USER_NOT_FOUND", 404, "Target staff user not found.")
                        val (token, nextUser) = securityManager.authenticateOfflinePin(rows[0]["username"] as String, pin, user.companyId)
                        JSONObject().apply {
                            put("token", token)
                            put("user", userToJson(nextUser))
                            put("offlineMode", true)
                        }
                    }
                }

                // --- Realtime Ticket & Event Replay ---
                post("/api/v1/realtime/ticket") {
                    withAuthed(call) {
                        val token = call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim() ?: ""
                        JSONObject().apply {
                            put("ticket", token)
                            put("expiresInSeconds", 60)
                        }
                    }
                }
                get("/api/v1/realtime/events") {
                    withAuthed(call) { user ->
                        val sinceSeq = call.request.queryParameters["sinceSeq"]?.toLongOrNull() ?: 0L
                        val limit = (call.request.queryParameters["limit"]?.toIntOrNull() ?: 200).coerceIn(1, 500)
                        val events = JSONArray()
                        for (evt in eventReplay) {
                            if (evt.optString("companyId") == user.companyId && evt.optLong("seq") > sinceSeq) {
                                events.put(evt)
                                if (events.length() >= limit) break
                            }
                        }
                        JSONObject().apply {
                            put("events", events)
                            put("latestSeq", eventSeq.get())
                        }
                    }
                }

                // --- Gateway Diagnostics ---
                get("/api/v1/gateway/diagnostics") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER", "WAITER"))
                        val pending = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val invCount = ((driver.query("SELECT COUNT(*) AS c FROM invoices").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val pendingPrints = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE status IN ('PENDING','RETRY_WAIT','CLAIMED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val failedPrints = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE status IN ('FAILED','UNCERTAIN')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val gwState = driver.query("SELECT authority_mode, last_replica_seq, failover_lease_enabled, cloud_writer_lease_until, manual_local_mode, pending_local_takeover, authority_transition_state, last_authority_error, cloud_base_url FROM gateway_state WHERE id = 1").firstOrNull()
                        val leaseCheck = AndroidPosSupport.evaluateLeaseFailover(
                            driver,
                            lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                            failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                        )
                        JSONObject().apply {
                            put("pendingOutbox", pending)
                            put("pendingSyncOperations", pending)
                            put("authorityMode", (gwState?.get("authority_mode") as? String) ?: "CLOUD_PRIMARY")
                            put("manualLocalMode", ((gwState?.get("manual_local_mode") as? Number)?.toInt() ?: 0) != 0)
                            put("pendingLocalTakeover", ((gwState?.get("pending_local_takeover") as? Number)?.toInt() ?: 0) != 0)
                            put("authorityTransitionState", (gwState?.get("authority_transition_state") as? String) ?: "IDLE")
                            put("lastAuthorityError", gwState?.get("last_authority_error") ?: JSONObject.NULL)
                            put("cloudBaseUrl", gwState?.get("cloud_base_url") ?: JSONObject.NULL)
                            put("failoverLeaseSeconds", AndroidSyncWorker.lastKnownFailoverLeaseSeconds)
                            put("lastReplicaSeq", (gwState?.get("last_replica_seq") as? Number)?.toLong() ?: 0L)
                            put("failoverLeaseEnabled", ((gwState?.get("failover_lease_enabled") as? Number)?.toInt() ?: 0) != 0)
                            put("cloudWriterLeaseUntil", gwState?.get("cloud_writer_lease_until") ?: JSONObject.NULL)
                            put("canFailoverNow", leaseCheck.allowed)
                            put("failoverReason", leaseCheck.reason)
                            put("remainingLeaseWaitSeconds", leaseCheck.remainingWaitSeconds)
                            put("cloudConnectivity", GatewayForegroundService.isCloudReachable)
                            put("cloudWebSocketConnected", GatewayForegroundService.isCloudWsConnected)
                            put("localDatabaseAvailable", true)
                            put("lastSuccessfulSyncAt", GatewayForegroundService.lastSyncSummary)
                            put("invoiceCount", invCount)
                            put("wsClients", wsSessions.size)
                            put("pendingPrintJobs", pendingPrints)
                            put("failedOrUncertainPrintJobs", failedPrints)
                            put("lastBackupStatus", GatewayForegroundService.lastBackupStatus)
                            put("lastBackupAt", GatewayForegroundService.lastBackupAt ?: JSONObject.NULL)
                            put("lastBackupError", GatewayForegroundService.lastBackupError ?: JSONObject.NULL)
                        }
                    }
                }
                get("/api/v1/gateway/backups") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                        val backupDir = backupDirProvider?.invoke()
                            ?: throw GatewaySecurityException("BACKUP_DIR_UNAVAILABLE", 503, "Backup directory not configured.")
                        val key = backupKeyProvider?.invoke()
                            ?: throw GatewaySecurityException("BACKUP_KEY_UNAVAILABLE", 503, "Backup key not configured.")
                        val mgr = GatewayBackupManager(driver, key)
                        val items = mgr.listBackups(backupDir)
                        JSONObject().apply {
                            put("lastBackupStatus", GatewayForegroundService.lastBackupStatus)
                            put("lastBackupAt", GatewayForegroundService.lastBackupAt ?: JSONObject.NULL)
                            put("lastBackupError", GatewayForegroundService.lastBackupError ?: JSONObject.NULL)
                            put("backups", JSONArray(items))
                        }
                    }
                }
                post("/api/v1/gateway/backups/create") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                        val backupDir = backupDirProvider?.invoke()
                            ?: throw GatewaySecurityException("BACKUP_DIR_UNAVAILABLE", 503, "Backup directory not configured.")
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val passphrase = body.optString("passphrase", "").trim()
                        val salt = java.security.SecureRandom().let { r -> ByteArray(16).also { r.nextBytes(it) } }
                        val key = if (passphrase.isNotEmpty()) {
                            GatewayBackupManager.deriveRecoveryKey(passphrase, salt)
                        } else {
                            backupKeyProvider?.invoke()
                                ?: throw GatewaySecurityException("BACKUP_KEY_UNAVAILABLE", 503, "Backup key not configured.")
                        }
                        val saltHex = if (passphrase.isNotEmpty()) salt.joinToString("") { "%02x".format(it) } else null
                        val mgr = GatewayBackupManager(driver, key)
                        val res = mgr.createEncryptedBackup(backupDir, recoverySaltHex = saltHex)
                        mgr.pruneBackups(backupDir, 14)
                        JSONObject().apply {
                            put("fileName", res.backupFile.name)
                            put("manifestName", res.manifestFile.name)
                            put("sha256", res.sha256)
                            put("invoiceCount", res.invoiceCount)
                            put("lastOutboxSeq", res.lastOutboxSeq)
                            put("authorityGeneration", res.authorityGeneration)
                            if (passphrase.isNotEmpty()) {
                                put("pbkdf2SaltHex", salt.joinToString("") { "%02x".format(it) })
                            }
                        }
                    }
                }
                get("/api/v1/gateway/backups/{fileName}/download") {
                    val token = call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim() ?: ""
                    if (token.isEmpty()) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Authentication required."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@get
                    }
                    val user = securityManager.verifyJwt(token)
                    AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                    val fileName = call.parameters["fileName"] ?: ""
                    if (!fileName.matches(Regex("^gateway-backup-[A-Za-z0-9_-]+\\.(enc|manifest\\.json)$"))) {
                        call.respondText("""{"success":false,"error":{"code":"INVALID_FILENAME","message":"Invalid backup file name."}}""", ContentType.Application.Json, HttpStatusCode.BadRequest)
                        return@get
                    }
                    val backupDir = backupDirProvider?.invoke()
                    val target = backupDir?.let { java.io.File(it, fileName) }
                    if (target == null || !target.exists()) {
                        call.respondText("""{"success":false,"error":{"code":"NOT_FOUND","message":"Backup file not found."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    call.respondBytes(target.readBytes(), ContentType.Application.OctetStream)
                }

                // --- Catalog & Company Master Data ---
                get("/api/v1/company") {
                    withAuthed(call) { user ->
                        val gw = driver.query("SELECT * FROM gateway_state WHERE id = 1").firstOrNull()
                        JSONObject().apply {
                            put("id", user.companyId)
                            put("outletId", user.outletId)
                            put("name", "Seri's Hub & 8it Cafe")
                            put("legal_name", gw?.get("company_name") ?: "8itcafe")
                            put("trade_name", gw?.get("company_name") ?: "8itcafe")
                            put("gstin", gw?.get("company_gstin") ?: "32AAACA0000A1Z0")
                            put("address_line1", gw?.get("company_address") ?: "Swagathamad Kottakkal Kerala")
                            put("mode", "LOCAL_GATEWAY")
                        }
                    }
                }
                get("/api/v1/brands") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM brands WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONArray().apply {
                            for (r in rows) {
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("name", r["name"])
                                    put("code", r["code"])
                                    put("is_active", true)
                                })
                            }
                        }
                    }
                }
                get("/api/v1/categories") {
                    withAuthed(call) { user ->
                        val brandId = call.request.queryParameters["brandId"] ?: call.request.queryParameters["brand_id"]
                        val rows = if (!brandId.isNullOrBlank()) {
                            driver.query("SELECT * FROM categories WHERE company_id = ? AND brand_id = ? AND is_active = 1", arrayOf(user.companyId, brandId))
                        } else {
                            driver.query("SELECT * FROM categories WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        }
                        JSONArray().apply {
                            for (r in rows) {
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("brand_id", r["brand_id"])
                                    put("name", r["name"])
                                    put("is_active", true)
                                })
                            }
                        }
                    }
                }
                get("/api/v1/products") {
                    withAuthedEnvelope(call) { user ->
                        val categoryId = call.request.queryParameters["categoryId"] ?: call.request.queryParameters["category_id"]
                        val brandId = call.request.queryParameters["brandId"] ?: call.request.queryParameters["brand_id"]
                        val search = (call.request.queryParameters["search"] ?: call.request.queryParameters["q"])?.trim()
                        val sql = StringBuilder(
                            """
                            SELECT p.*, tr.name AS tax_name, COALESCE(tr.rate_bps, 0) AS rate_bps,
                                   CASE WHEN p.is_tax_inclusive IS NOT NULL THEN p.is_tax_inclusive ELSE COALESCE(tr.is_inclusive, 0) END AS is_inclusive
                            FROM products p
                            LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
                            WHERE p.company_id = ? AND p.is_active = 1
                            """.trimIndent()
                        )
                        val args = mutableListOf<Any?>(user.companyId)
                        if (!categoryId.isNullOrBlank()) {
                            sql.append(" AND p.category_id = ?")
                            args.add(categoryId)
                        }
                        if (!brandId.isNullOrBlank()) {
                            sql.append(" AND p.brand_id = ?")
                            args.add(brandId)
                        }
                        if (!search.isNullOrBlank()) {
                            sql.append(" AND (LOWER(p.name) LIKE LOWER(?) OR LOWER(COALESCE(p.sku, '')) LIKE LOWER(?))")
                            args.add("%$search%")
                            args.add("%$search%")
                        }
                        sql.append(" ORDER BY p.name ASC")
                        val rows = driver.query(sql.toString(), args.toTypedArray())
                        val products = JSONArray().apply {
                            for (r in rows) {
                                val priceStr = AndroidPosSupport.formatPaise((r["base_price_paise"] as Number).toLong())
                                val isKot = ((r["is_kot_eligible"] as Number).toInt()) != 0
                                val isInc = ((r["is_inclusive"] as Number).toInt()) != 0
                                val rateBps = (r["rate_bps"] as Number).toInt()
                                val ratePct = rateBps / 100.0
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("brand_id", r["brand_id"])
                                    put("category_id", r["category_id"])
                                    put("tax_rate_id", r["tax_rate_id"])
                                    put("sku", r["sku"])
                                    put("name", r["name"])
                                    put("basePrice", priceStr)
                                    put("base_price", priceStr)
                                    put("selling_price", priceStr)
                                    put("is_active", true)
                                    put("is_kot_eligible", isKot)
                                    put("is_kitchen_item", isKot)
                                    put("tax_rate_bps", rateBps)
                                    put("tax_rate_percentage", ratePct)
                                    put("tax_name", r["tax_name"] ?: "")
                                    put("is_tax_inclusive", isInc)
                                })
                            }
                        }
                        JSONObject().apply {
                            put("data", products)
                            put("pagination", JSONObject().apply {
                                put("total", products.length())
                                put("page", 1)
                                put("limit", products.length().coerceAtLeast(50))
                            })
                        }
                    }
                }
                get("/api/v1/tax-rates") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM tax_rates WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONArray().apply {
                            for (r in rows) {
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("name", r["name"])
                                    put("rate_bps", r["rate_bps"])
                                    put("is_inclusive", ((r["is_inclusive"] as Number).toInt()) != 0)
                                    put("is_active", true)
                                })
                            }
                        }
                    }
                }

                // --- Billing, Checkout, Refunds & Shifts ---
                post("/api/v1/billing/calculate") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val items = parseLineItems(body.optJSONArray("items") ?: JSONArray())
                        billingEngine.calculateCartPreview(
                            user.companyId, items,
                            body.optLong("discountPaise", 0L),
                            body.optLong("packagingChargePaise", 0L),
                            body.optBoolean("isInterstate", false)
                        )
                    }
                }
                post("/api/v1/tax-rates/calculate-preview") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val items = parseLineItems(body.optJSONArray("items") ?: JSONArray())
                        billingEngine.calculateCartPreview(
                            user.companyId, items,
                            body.optLong("discountPaise", 0L),
                            body.optLong("packagingChargePaise", 0L),
                            body.optBoolean("isInterstate", false)
                        )
                    }
                }
                get("/api/v1/billing/invoices") {
                    withAuthedEnvelope(call) { user ->
                        val limit = (call.request.queryParameters["limit"]?.toIntOrNull() ?: 50).coerceIn(1, 200)
                        val page = (call.request.queryParameters["page"]?.toIntOrNull() ?: 1).coerceAtLeast(1)
                        val status = call.request.queryParameters["status"]
                        val rawFrom = call.request.queryParameters["from"] ?: call.request.queryParameters["startDate"]
                        val rawTo = call.request.queryParameters["to"] ?: call.request.queryParameters["endDate"]
                        val preset = call.request.queryParameters["preset"] ?: call.request.queryParameters["datePreset"]
                        val (fromIso, toIso) = resolveIstDateRange(rawFrom, rawTo, preset)
                        val offset = (page - 1) * limit
                        val invoices = billingEngine.listInvoices(user.companyId, limit, offset, status, fromIso, toIso)
                        JSONObject().apply {
                            put("data", invoices)
                            put("pagination", JSONObject().apply {
                                put("total", invoices.length())
                                put("limit", limit)
                                put("offset", offset)
                            })
                        }
                    }
                }
                get("/api/v1/billing/invoices/{id}") {
                    withAuthed(call) { user -> billingEngine.getInvoice(user.companyId, call.parameters["id"]!!) }
                }
                delete("/api/v1/billing/invoices/{id}") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                        val raw = call.receiveText().trim()
                        val reason = if (raw.isNotBlank()) JSONObject(raw).optString("reason", "") else null
                        val res = billingEngine.deleteEligibleInvoice(user.companyId, user.userId, call.parameters["id"]!!, reason)
                        publishCommittedEvent(user.companyId, "invoice.deleted", res)
                        res
                    }
                }
                post("/api/v1/billing/invoices") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val idem = call.request.headers["X-Idempotency-Key"]
                        val items = parseLineItems(body.getJSONArray("items"))
                        val tenders = parseTenders(body.optJSONArray("tenders") ?: JSONArray())
                        val data = billingEngine.createAndCheckoutInvoice(
                            user = user, items = items, tenders = tenders,
                            orderType = body.optString("orderType", "COUNTER"),
                            discountPaise = body.optLong("discountPaise", 0L),
                            packagingChargePaise = body.optLong("packagingChargePaise", 0L),
                            isInterstate = body.optBoolean("isInterstate", false),
                            customerName = if (body.has("customerName")) body.optString("customerName") else null,
                            tableSessionId = if (body.has("tableSessionId")) body.optString("tableSessionId") else null,
                            printerId = if (body.has("printerId")) body.optString("printerId") else null,
                            idempotencyKey = idem,
                            parcelOrderNumber = if (body.has("parcelOrderNumber") && !body.isNull("parcelOrderNumber")) body.optString("parcelOrderNumber") else null
                        )
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "invoice.created", JSONObject().apply {
                            put("invoiceNumber", data.getString("invoiceNumber"))
                            put("orderType", body.optString("orderType", "COUNTER"))
                        })
                        data
                    }
                }
                post("/api/v1/billing/invoices/{id}/checkout") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val tenders = parseTenders(body.getJSONArray("tenders"))
                        val customerName = if (body.has("customerName") && !body.isNull("customerName")) body.optString("customerName") else null
                        val data = billingEngine.checkoutExistingInvoice(
                            user = user,
                            invoiceId = call.parameters["id"]!!,
                            tenders = tenders,
                            customerName = customerName,
                            idempotencyKey = call.request.headers["X-Idempotency-Key"]
                        )
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "invoice.updated", JSONObject().apply { put("invoiceId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/billing/invoices/{id}/payments") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val tender = if (body.has("tenders")) {
                            parseTenders(body.getJSONArray("tenders")).first()
                        } else {
                            TenderInput(
                                body.getString("paymentMethod"),
                                body.getLong("amountPaise"),
                                if (body.has("tenderedAmountPaise")) body.getLong("tenderedAmountPaise") else null
                            )
                        }
                        val data = billingEngine.recordPartialPayment(user, call.parameters["id"]!!, tender, call.request.headers["X-Idempotency-Key"])
                        publishCommittedEvent(user.companyId, "invoice.updated", JSONObject().apply { put("invoiceId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/billing/invoices/{id}/refund") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val data = billingEngine.refundInvoice(
                            user, call.parameters["id"]!!, body.getLong("amountPaise"),
                            body.optString("refundMethod", "CASH"), body.optString("reason", "Customer refund")
                        )
                        publishCommittedEvent(user.companyId, "invoice.refunded", JSONObject().apply { put("invoiceId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/billing/invoices/{id}/print-receipt") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val res = billingEngine.enqueueReceiptReprint(user, call.parameters["id"]!!, if (body.has("printerId")) body.optString("printerId") else null)
                        drainPrints(user.companyId)
                        res
                    }
                }
                get("/api/v1/billing/cashier/summary") {
                    withAuthed(call) { user -> billingEngine.getCashierSummary(user) }
                }
                post("/api/v1/billing/shifts/open") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        billingEngine.openCashierShift(user, body.optLong("openingFloatPaise", 0L))
                    }
                }
                post("/api/v1/billing/cashier/shift/open") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        billingEngine.openCashierShift(user, body.optLong("openingFloatPaise", 0L))
                    }
                }
                post("/api/v1/billing/shifts/close") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        billingEngine.closeCashierShift(user, body.getString("shiftId"), body.getLong("actualCashPaise"))
                    }
                }
                post("/api/v1/billing/cashier/shift/close") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        billingEngine.closeCashierShift(user, body.getString("shiftId"), body.getLong("actualCashPaise"))
                    }
                }
                get("/api/v1/billing/cashier/reconciliations") {
                    withAuthed(call) { user -> billingEngine.listReconciliations(user.companyId) }
                }

                // --- Tables, KOT & Parcel ---
                get("/api/v1/tables") {
                    withAuthed(call) { user -> tableAndKotEngine.listTables(user.companyId) }
                }
                get("/api/v1/tables/{id}") {
                    withAuthed(call) { user ->
                        val bgId = call.request.queryParameters["billingGroupId"] ?: call.request.queryParameters["groupId"]
                        tableAndKotEngine.getTable(user.companyId, call.parameters["id"]!!, bgId)
                    }
                }
                post("/api/v1/tables/{id}/open") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val bgId = if (body.has("billingGroupId") && !body.isNull("billingGroupId")) {
                            body.optString("billingGroupId", "").takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }
                        } else null
                        val custName = if (body.has("customerName") && !body.isNull("customerName")) {
                            body.optString("customerName", "").takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }
                        } else null
                        val data = tableAndKotEngine.openTableSession(
                            user, call.parameters["id"]!!, bgId, custName
                        )
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("tableId", call.parameters["id"]) })
                        data
                    }
                }
                patch("/api/v1/tables/sessions/{id}/customer-name") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val data = tableAndKotEngine.updateSessionCustomerName(user, call.parameters["id"]!!, body.optString("customerName", null))
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("sessionId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/items") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val itemsArr = body.getJSONArray("items")
                        val itemUpdates = (0 until itemsArr.length()).map { i ->
                            val o = itemsArr.getJSONObject(i)
                            val itemId = if (o.has("itemId") && !o.isNull("itemId")) o.optString("itemId", "").takeIf { it.isNotBlank() } else null
                            itemId to o.optBoolean("replaceQuantity", false)
                        }
                        val data = tableAndKotEngine.addSessionItems(user, call.parameters["id"]!!, parseLineItems(itemsArr), itemUpdates)
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("sessionId", call.parameters["id"]) })
                        data
                    }
                }
                delete("/api/v1/tables/sessions/{id}/items/{itemId}") {
                    withAuthed(call) { user ->
                        val data = tableAndKotEngine.cancelSessionItem(user, call.parameters["id"]!!, call.parameters["itemId"]!!)
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "item.cancelled", JSONObject().apply { put("sessionId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/kot") {
                    withAuthed(call) { user -> handleSendKot(call, user) }
                }
                post("/api/v1/tables/sessions/{id}/send-kot") {
                    withAuthed(call) { user -> handleSendKot(call, user) }
                }
                post("/api/v1/tables/sessions/{id}/request-bill") {
                    withAuthed(call) { user ->
                        val data = tableAndKotEngine.requestBill(user, call.parameters["id"]!!)
                        publishCommittedEvent(user.companyId, "bill.requested", JSONObject().apply { put("sessionId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/release") {
                    withAuthed(call) { user ->
                        val data = tableAndKotEngine.releaseSession(user, call.parameters["id"]!!)
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("sessionId", call.parameters["id"]) })
                        data
                    }
                }
                post("/api/v1/tables/merge") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val arr = body.getJSONArray("tableIds")
                        val ids = (0 until arr.length()).map { arr.getString(it) }
                        val data = tableAndKotEngine.mergeTables(user, ids, body.optBoolean("confirmMergeIfOccupied", false))
                        publishCommittedEvent(user.companyId, "table.merged", data)
                        data
                    }
                }
                post("/api/v1/tables/ops/merge") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val arr = body.getJSONArray("tableIds")
                        val ids = (0 until arr.length()).map { arr.getString(it) }
                        val data = tableAndKotEngine.mergeTables(user, ids, body.optBoolean("confirmMergeIfOccupied", false))
                        publishCommittedEvent(user.companyId, "table.merged", data)
                        data
                    }
                }
                post("/api/v1/tables/unmerge") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val data = tableAndKotEngine.unmergeGroup(user, body.getString("diningGroupId"))
                        publishCommittedEvent(user.companyId, "table.updated", data)
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/transfer") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val data = tableAndKotEngine.transferTableSession(user, call.parameters["id"]!!, body.getString("targetTableId"), if (body.has("printerId")) body.optString("printerId") else null)
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "table.transferred", data)
                        data
                    }
                }
                post("/api/v1/tables/ops/sessions/{id}/transfer") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val data = tableAndKotEngine.transferTableSession(user, call.parameters["id"]!!, body.getString("targetTableId"), if (body.has("printerId")) body.optString("printerId") else null)
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "table.transferred", data)
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/checkout") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val tenders = parseTenders(body.getJSONArray("tenders"))
                        val sessionId = call.parameters["id"]!!
                        val custName = if (!body.isNull("customerName")) body.optString("customerName", "").trim().ifBlank { null } else null
                        val data = tableAndKotEngine.checkoutCombinedSessions(
                            user = user,
                            sessionIds = listOf(sessionId),
                            tenders = tenders,
                            consolidatedLabel = null,
                            idempotencyKey = call.request.headers["X-Idempotency-Key"],
                            customerName = custName
                        )
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "invoice.created", data)
                        data
                    }
                }
                get("/api/v1/tables/sessions/{id}/kots") {
                    withAuthed(call) { user ->
                        val sessionId = call.parameters["id"]!!
                        val rows = driver.query(
                            "SELECT * FROM kots WHERE company_id = ? AND table_session_id = ? ORDER BY created_at DESC",
                            arrayOf(user.companyId, sessionId)
                        )
                        JSONArray(rows)
                    }
                }
                post("/api/v1/tables/combined-checkout") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val sArr = body.getJSONArray("sessionIds")
                        val sIds = (0 until sArr.length()).map { sArr.getString(it) }
                        val tenders = parseTenders(body.getJSONArray("tenders"))
                        val data = tableAndKotEngine.checkoutCombinedSessions(user, sIds, tenders, body.optString("consolidatedLabel", "Combined"), call.request.headers["X-Idempotency-Key"])
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "invoice.created", data)
                        data
                    }
                }
                post("/api/v1/tables/ops/combined-bill/checkout") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val sArr = body.getJSONArray("sessionIds")
                        val sIds = (0 until sArr.length()).map { sArr.getString(it) }
                        val reqId = body.optString("combinedBillRequestId", "").trim().ifBlank { null }
                        val tenders = parseTenders(body.getJSONArray("tenders"))
                        val custName = if (body.has("customerName") && !body.isNull("customerName")) body.optString("customerName") else null
                        val data = tableAndKotEngine.checkoutCombinedSessions(
                            user,
                            sIds,
                            tenders,
                            body.optString("consolidatedLabel", "Combined"),
                            call.request.headers["X-Idempotency-Key"],
                            custName
                        )
                        val nowIso = Instant.now().toString()
                        for (sid in sIds) {
                            driver.exec("UPDATE digital_menu_service_calls SET status = 'RESOLVED', resolved_at = COALESCE(resolved_at, ?) WHERE table_session_id = ? AND company_id = ? AND status IN ('PENDING','OPEN','ACKNOWLEDGED')", arrayOf(nowIso, sid, user.companyId))
                            driver.exec("UPDATE digital_menu_orders SET status = 'EXPIRED', updated_at = ? WHERE table_session_id = ? AND company_id = ? AND status IN ('PENDING_APPROVAL','REVISION_PENDING_CUSTOMER')", arrayOf(nowIso, sid, user.companyId))
                        }
                        val sIdSet = sIds.toSet()
                        for ((k, reqObj) in localCombinedRequests) {
                            if (reqObj.optString("company_id") == user.companyId && reqObj.optString("status") == "PENDING") {
                                val arr = reqObj.optJSONArray("session_ids")
                                val overlaps = arr != null && (0 until arr.length()).any { sIdSet.contains(arr.optString(it)) }
                                if ((reqId != null && k == reqId) || overlaps) {
                                    reqObj.put("status", "SETTLED")
                                    reqObj.put("settled_at", nowIso)
                                }
                            }
                        }
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "billing.combined_completed", JSONObject().apply {
                            put("sessionIds", JSONArray(sIds))
                            put("invoiceId", data.optString("id"))
                        })
                        publishCommittedEvent(user.companyId, "sale.completed", data)
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("action", "CONSOLIDATED_CHECKOUT") })
                        publishCommittedEvent(user.companyId, "invoice.created", data)
                        data
                    }
                }
                get("/api/v1/kot") {
                    withAuthed(call) { user -> tableAndKotEngine.listKots(user.companyId) }
                }
                post("/api/v1/kot/parcel") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val items = parseLineItems(body.getJSONArray("items"))
                        val data = tableAndKotEngine.sendParcelKot(
                            user = user,
                            items = items,
                            customerName = if (body.has("customerName")) body.optString("customerName") else null,
                            printerId = if (body.has("printerId")) body.optString("printerId") else null,
                            idempotencyKey = call.request.headers["X-Idempotency-Key"],
                            existingParcelOrderNumber = if (body.has("parcelOrderNumber") && !body.isNull("parcelOrderNumber")) body.optString("parcelOrderNumber") else null
                        )
                        drainPrints(user.companyId)
                        publishCommittedEvent(user.companyId, "kot.created", JSONObject().apply {
                            put("kotNumber", data.optString("kotNumber"))
                            put("invoiceId", data.optString("invoiceId"))
                        })
                        data
                    }
                }
                post("/api/v1/kot/parcel/verify-dispatch") {
                    withAuthed(call) { JSONObject().apply { put("verified", true) } }
                }
                get("/api/v1/parcel-orders") {
                    withAuthed(call) { user ->
                        val status = call.request.queryParameters["status"]
                        val preset = call.request.queryParameters["preset"] ?: call.request.queryParameters["datePreset"]
                        val rawFrom = call.request.queryParameters["startDate"] ?: call.request.queryParameters["from"]
                        val rawTo = call.request.queryParameters["endDate"] ?: call.request.queryParameters["to"]
                        val search = call.request.queryParameters["search"]
                        val (fromIso, toIso) = resolveIstDateRange(rawFrom, rawTo, preset)
                        tableAndKotEngine.listParcelOrders(user.companyId, status = status, fromIso = fromIso, toIso = toIso, search = search)
                    }
                }
                post("/api/v1/tables/sessions/{id}/cancel") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val reason = if (body.has("reason") && !body.isNull("reason")) body.optString("reason") else null
                        val data = tableAndKotEngine.cancelSession(user, call.parameters["id"]!!, reason)
                        publishCommittedEvent(user.companyId, "table.updated", data)
                        data
                    }
                }
                post("/api/v1/tables/sessions/{id}/reopen") {
                    withAuthed(call) { user ->
                        val data = tableAndKotEngine.reopenSession(user, call.parameters["id"]!!)
                        publishCommittedEvent(user.companyId, "table.updated", data)
                        data
                    }
                }
                post("/api/v1/tables/ops/combined-bill/preview") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val sArr = body.getJSONArray("sessionIds")
                        val items = mutableListOf<BillingLineItemInput>()
                        for (i in 0 until sArr.length()) {
                            val sid = sArr.getString(i)
                            val rows = driver.query("SELECT product_id, quantity, cancelled_quantity FROM table_session_items WHERE session_id = ?", arrayOf(sid))
                            for (r in rows) {
                                val netQty = (r["quantity"] as Number).toInt() - (r["cancelled_quantity"] as Number).toInt()
                                if (netQty > 0) items.add(BillingLineItemInput(r["product_id"] as String, netQty, null))
                            }
                        }
                        billingEngine.calculateCartPreview(user.companyId, items)
                    }
                }
                post("/api/v1/tables/ops/combined-bill/request") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val sArr = body.optJSONArray("sessionIds") ?: JSONArray()
                        val sIds = (0 until sArr.length()).map { sArr.getString(it) }
                        val labels = mutableListOf<String>()
                        for (sid in sIds) {
                            tableAndKotEngine.requestBill(user, sid)
                            val row = driver.query("SELECT group_label_snapshot FROM table_sessions WHERE id = ? AND company_id = ?", arrayOf(sid, user.companyId)).firstOrNull()
                            (row?.get("group_label_snapshot") as? String)?.let { labels.add(it) }
                        }
                        val reqId = UUID.randomUUID().toString()
                        val reqObj = JSONObject().apply {
                            put("id", reqId)
                            put("company_id", user.companyId)
                            put("session_ids", JSONArray(sIds))
                            put("status", "PENDING")
                            put("requested_by_name", user.fullName ?: user.username)
                            put("summary_snapshot", JSONObject().apply {
                                put("consolidatedLabel", labels.joinToString(" + ").ifBlank { "Combined Bill" })
                            })
                            put("created_at", Instant.now().toString())
                        }
                        localCombinedRequests[reqId] = reqObj
                        publishCommittedEvent(user.companyId, "billing.combined_requested", reqObj)
                        publishCommittedEvent(user.companyId, "table.updated", JSONObject().apply { put("action", "COMBINE_BILL_REQUEST") })
                        reqObj
                    }
                }
                get("/api/v1/tables/ops/combined-bill/requests") {
                    withAuthed(call) { user ->
                        val filterStatus = call.request.queryParameters["status"] ?: "PENDING"
                        JSONArray().apply {
                            for (reqObj in localCombinedRequests.values.sortedByDescending { it.optString("created_at") }) {
                                if (reqObj.optString("company_id") != user.companyId) continue
                                if (filterStatus.isNotBlank() && reqObj.optString("status") != filterStatus) continue
                                if (filterStatus == "PENDING") {
                                    val arr = reqObj.optJSONArray("session_ids")
                                    val allOpen = arr != null && arr.length() > 0 && (0 until arr.length()).all { idx ->
                                        val sid = arr.optString(idx)
                                        driver.query(
                                            "SELECT id FROM table_sessions WHERE id = ? AND company_id = ? AND closed_at IS NULL AND status NOT IN ('CLOSED','COMPLETED','CANCELLED')",
                                            arrayOf(sid, user.companyId)
                                        ).isNotEmpty()
                                    }
                                    if (!allOpen) {
                                        reqObj.put("status", "SETTLED")
                                        continue
                                    }
                                }
                                put(reqObj)
                            }
                        }
                    }
                }
                get("/api/v1/tables/ops/history") {
                    withAuthed(call) { JSONArray() }
                }
                get("/api/v1/digital-menu/orders") {
                    withAuthed(call) { user ->
                        val rows = driver.query(
                            """
                            SELECT o.*, t.table_number AS table_number, bg.display_label AS group_label
                            FROM digital_menu_orders o
                            LEFT JOIN restaurant_tables t ON t.id = o.table_id
                            LEFT JOIN table_billing_groups bg ON bg.id = o.billing_group_id
                            WHERE o.company_id = ? AND o.status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
                            ORDER BY o.created_at DESC LIMIT 50
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        JSONArray().apply {
                            for (r in rows) {
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("tableId", r["table_id"])
                                    put("tableNumber", r["table_number"])
                                    put("billingGroupId", r["billing_group_id"])
                                    put("billingGroupLabel", r["group_label"])
                                    put("customerName", r["customer_name"])
                                    put("items", JSONArray((r["items_json"] as? String) ?: "[]"))
                                    put("status", r["status"])
                                    put("notes", r["notes"])
                                    put("createdAt", r["created_at"])
                                })
                            }
                        }
                    }
                }
                post("/api/v1/digital-menu/orders/{id}/approve") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
                        val orderId = call.parameters["id"]!!
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val rows = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND company_id = ?", arrayOf(orderId, user.companyId))
                        if (rows.isEmpty()) throw GatewaySecurityException("ORDER_NOT_FOUND", 404, "Digital menu order not found.")
                        val ord = rows[0]
                        if (ord["status"] != "PENDING_APPROVAL" && ord["status"] != "REVISION_PENDING_CUSTOMER") {
                            throw GatewaySecurityException("ALREADY_PROCESSED", 409, "Order already ${ord["status"]}.")
                        }
                        val tableId = ord["table_id"] as String
                        val bgId = body.optString("billingGroupId", "").ifBlank { ord["billing_group_id"] as? String ?: "" }.ifBlank { null }
                        val custName = ord["customer_name"] as? String
                        val openRes = tableAndKotEngine.openTableSession(user, tableId, bgId, custName)
                        val sessionId = openRes.getString("sessionId")
                        val itemsArr = JSONArray(ord["items_json"] as String)
                        val kotRes = tableAndKotEngine.addOrderItemsAndSendKot(user, sessionId, parseLineItems(itemsArr), null)
                        drainPrints(user.companyId)
                        driver.exec(
                            "UPDATE digital_menu_orders SET status = 'APPROVED', billing_group_id = ?, table_session_id = ?, updated_at = ? WHERE id = ?",
                            arrayOf(bgId, sessionId, Instant.now().toString(), orderId)
                        )
                        val gTok = ord["guest_token"] as? String
                        if (!gTok.isNullOrBlank()) {
                            qrGuestSessions[gTok]?.apply {
                                put("authorizedTableSessionId", sessionId)
                                if (bgId != null) put("authorizedBillingGroupId", bgId)
                            }
                        }
                        val out = JSONObject().apply {
                            put("orderId", orderId)
                            put("status", "APPROVED")
                            put("sessionId", sessionId)
                            put("kotNumber", kotRes.optString("kotNumber"))
                        }
                        publishCommittedEvent(user.companyId, "digital_order.updated", out)
                        publishCommittedEvent(user.companyId, "table.updated", out)
                        out
                    }
                }
                post("/api/v1/digital-menu/orders/{id}/revise") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
                        val orderId = call.parameters["id"]!!
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val rows = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND company_id = ?", arrayOf(orderId, user.companyId))
                        if (rows.isEmpty()) throw GatewaySecurityException("ORDER_NOT_FOUND", 404, "Digital menu order not found.")
                        val itemsArr = body.optJSONArray("items") ?: JSONArray(rows[0]["items_json"] as? String ?: "[]")
                        val waiterNotes = body.optString("waiterNotes", body.optString("notes", ""))
                        driver.exec(
                            "UPDATE digital_menu_orders SET items_json = ?, notes = ?, status = 'REVISION_PENDING_CUSTOMER', updated_at = ? WHERE id = ? AND company_id = ?",
                            arrayOf(itemsArr.toString(), waiterNotes.ifBlank { null }, Instant.now().toString(), orderId, user.companyId)
                        )
                        val out = JSONObject().apply { put("orderId", orderId); put("status", "REVISION_PENDING_CUSTOMER") }
                        publishCommittedEvent(user.companyId, "digital_order.updated", out)
                        out
                    }
                }
                post("/api/v1/digital-menu/orders/{id}/reject") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
                        val orderId = call.parameters["id"]!!
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val reason = body.optString("reason", "").ifBlank { null }
                        driver.exec(
                            "UPDATE digital_menu_orders SET status = 'REJECTED', notes = COALESCE(?, notes), updated_at = ? WHERE id = ? AND company_id = ?",
                            arrayOf(reason, Instant.now().toString(), orderId, user.companyId)
                        )
                        val out = JSONObject().apply { put("orderId", orderId); put("status", "REJECTED") }
                        publishCommittedEvent(user.companyId, "digital_order.updated", out)
                        out
                    }
                }
                get("/api/v1/digital-menu/service-calls") {
                    withAuthed(call) { user ->
                        val rows = driver.query(
                            """
                            SELECT s.*, t.table_number AS table_number
                            FROM digital_menu_service_calls s
                            LEFT JOIN restaurant_tables t ON t.id = s.table_id
                            WHERE s.company_id = ? AND s.status IN ('OPEN', 'ACKNOWLEDGED')
                            ORDER BY s.created_at DESC LIMIT 50
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        JSONArray().apply {
                            for (r in rows) {
                                put(JSONObject().apply {
                                    put("id", r["id"])
                                    put("tableId", r["table_id"])
                                    put("tableNumber", r["table_number"])
                                    put("customerName", r["customer_name"])
                                    put("callType", r["call_type"])
                                    put("status", r["status"])
                                    put("createdAt", r["created_at"])
                                })
                            }
                        }
                    }
                }
                post("/api/v1/digital-menu/service-calls/{id}/acknowledge") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
                        val callId = call.parameters["id"]!!
                        driver.exec(
                            "UPDATE digital_menu_service_calls SET status = 'ACKNOWLEDGED' WHERE id = ? AND company_id = ? AND status = 'OPEN'",
                            arrayOf(callId, user.companyId)
                        )
                        val out = JSONObject().apply { put("id", callId); put("status", "ACKNOWLEDGED") }
                        publishCommittedEvent(user.companyId, "service_call.updated", out)
                        out
                    }
                }
                post("/api/v1/digital-menu/service-calls/{id}/resolve") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
                        val callId = call.parameters["id"]!!
                        val nowIso = Instant.now().toString()
                        driver.exec(
                            "UPDATE digital_menu_service_calls SET status = 'RESOLVED', resolved_at = ? WHERE id = ? AND company_id = ?",
                            arrayOf(nowIso, callId, user.companyId)
                        )
                        val out = JSONObject().apply { put("id", callId); put("status", "RESOLVED") }
                        publishCommittedEvent(user.companyId, "service_call.updated", out)
                        out
                    }
                }

                // --- Inventory, Suppliers, Expenses & Reports ---
                get("/api/v1/inventory/items") {
                    withAuthed(call) { user ->
                        val rows = driver.query(
                            """
                            SELECT ii.id, ii.sku, ii.name, ii.item_type, ii.current_cost_micros, ii.minimum_stock_millis,
                                   COALESCE(sb.quantity_on_hand_millis, 0) AS quantity_on_hand_millis,
                                   COALESCE(sb.reserved_quantity_millis, 0) AS reserved_quantity_millis
                            FROM inventory_items ii
                            LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = ii.company_id
                            WHERE ii.company_id = ? AND ii.is_active = 1
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        JSONArray(rows)
                    }
                }
                get("/api/v1/inventory/alerts/low-stock") {
                    withAuthed(call) { user -> inventoryEngine.getLowStockAlerts(user.companyId) }
                }
                post("/api/v1/inventory/movements") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val deltaMillis = if (body.has("deltaMillis")) body.getLong("deltaMillis") else (body.getDouble("qtyDeltaBase") * 1000.0).toLong()
                        val data = inventoryEngine.recordStockMovement(
                            user = user,
                            inventoryItemId = body.getString("inventoryItemId"),
                            locationId = body.getString("locationId"),
                            movementType = body.getString("movementType"),
                            deltaMillis = deltaMillis,
                            unitCostMicros = body.optLong("unitCostMicros", 0L)
                        )
                        publishCommittedEvent(user.companyId, "inventory.updated", data)
                        data
                    }
                }
                get("/api/v1/inventory/suppliers/overview") {
                    withAuthed(call) { user ->
                        val sups = driver.query(
                            """
                            SELECT s.*,
                                   ROUND(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.total_amount_paise ELSE 0 END), 0) / 100.0, 2) AS total_purchased,
                                   ROUND(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.paid_amount_paise ELSE 0 END), 0) / 100.0, 2) AS total_paid,
                                   ROUND(MAX(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.total_amount_paise - sp.paid_amount_paise ELSE 0 END), 0), 0) / 100.0, 2) AS outstanding_payable
                            FROM suppliers s
                            LEFT JOIN stock_purchases sp ON sp.supplier_id = s.id AND sp.company_id = s.company_id
                            WHERE s.company_id = ?
                            GROUP BY s.id
                            ORDER BY s.name ASC
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        val purRows = driver.query(
                            """
                            SELECT sp.*, s.name AS supplier_name,
                                   ROUND(COALESCE(sp.total_amount_paise, 0) / 100.0, 2) AS total_amount,
                                   ROUND(COALESCE(sp.paid_amount_paise, 0) / 100.0, 2) AS paid_amount
                            FROM stock_purchases sp
                            LEFT JOIN suppliers s ON sp.supplier_id = s.id
                            WHERE sp.company_id = ?
                            ORDER BY sp.created_at DESC LIMIT 100
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        var totalPur = 0.0
                        var totalPaid = 0.0
                        var totalOut = 0.0
                        var activeCount = 0
                        for (r in sups) {
                            if ((r["is_active"] as? Number)?.toInt() == 1) activeCount++
                            totalPur += (r["total_purchased"] as? Number)?.toDouble() ?: 0.0
                            totalPaid += (r["total_paid"] as? Number)?.toDouble() ?: 0.0
                            totalOut += (r["outstanding_payable"] as? Number)?.toDouble() ?: 0.0
                        }
                        JSONObject().apply {
                            put("overview", JSONObject().apply {
                                put("totalActiveSuppliers", activeCount)
                                put("totalSuppliers", sups.size)
                                put("totalPurchases", String.format(java.util.Locale.US, "%.2f", totalPur))
                                put("totalExpenses", "0.00")
                                put("totalPaid", String.format(java.util.Locale.US, "%.2f", totalPaid))
                                put("totalOutstanding", String.format(java.util.Locale.US, "%.2f", totalOut))
                                put("overdueAmount", "0.00")
                                put("upcomingDues", JSONArray())
                            })
                            put("suppliers", JSONArray(sups))
                            put("purchases", JSONArray(purRows))
                            put("expenses", JSONArray())
                            put("payables", JSONArray())
                            put("settlements", JSONArray())
                        }
                    }
                }
                get("/api/v1/inventory/suppliers") {
                    withAuthed(call) { user ->
                        val rows = driver.query(
                            """
                            SELECT s.*,
                                   ROUND(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.total_amount_paise ELSE 0 END), 0) / 100.0, 2) AS total_purchased,
                                   ROUND(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.paid_amount_paise ELSE 0 END), 0) / 100.0, 2) AS total_paid,
                                   ROUND(MAX(COALESCE(SUM(CASE WHEN sp.status = 'RECEIVED' THEN sp.total_amount_paise - sp.paid_amount_paise ELSE 0 END), 0), 0) / 100.0, 2) AS outstanding_payable
                            FROM suppliers s
                            LEFT JOIN stock_purchases sp ON sp.supplier_id = s.id AND sp.company_id = s.company_id
                            WHERE s.company_id = ? AND s.is_active = 1
                            GROUP BY s.id
                            ORDER BY s.name ASC
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        JSONArray(rows)
                    }
                }
                get("/api/v1/inventory/suppliers/{id}/ledger") {
                    withAuthed(call) { user ->
                        val supId = call.parameters["id"]!!
                        val sup = driver.query("SELECT * FROM suppliers WHERE id = ? AND company_id = ?", arrayOf(supId, user.companyId)).firstOrNull()
                            ?: throw GatewaySecurityException("NOT_FOUND", 404, "Supplier not found.")
                        val purs = driver.query(
                            "SELECT id, purchase_number, created_at, ROUND(total_amount_paise / 100.0, 2) AS total_amount FROM stock_purchases WHERE company_id = ? AND supplier_id = ? ORDER BY created_at ASC",
                            arrayOf(user.companyId, supId)
                        )
                        val ledger = JSONArray()
                        var running = 0.0
                        for (p in purs) {
                            val amt = (p["total_amount"] as? Number)?.toDouble() ?: 0.0
                            running += amt
                            ledger.put(JSONObject().apply {
                                put("entryType", "STOCK_PURCHASE")
                                put("date", p["created_at"])
                                put("reference", p["purchase_number"])
                                put("description", "Stock Purchase")
                                put("debitPayable", amt)
                                put("creditPaid", 0.0)
                                put("runningBalance", running)
                                put("recordedBy", "Staff")
                            })
                        }
                        JSONObject().apply {
                            put("supplier", JSONObject(sup))
                            put("currentBalance", running)
                            put("ledger", ledger)
                        }
                    }
                }
                get("/api/v1/inventory/locations") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM stock_locations WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONArray(rows)
                    }
                }
                get("/api/v1/inventory/reports/current-stock") {
                    withAuthedEnvelope(call) { user ->
                        val rows = driver.query(
                            """
                            SELECT ii.id, ii.sku, ii.name, ii.item_type, ii.current_cost_micros, ii.minimum_stock_millis,
                                   COALESCE(sb.quantity_on_hand_millis, 0) AS quantity_on_hand_millis,
                                   COALESCE(sb.reserved_quantity_millis, 0) AS reserved_quantity_millis
                            FROM inventory_items ii
                            LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = ii.company_id
                            WHERE ii.company_id = ? AND ii.is_active = 1
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        JSONObject().apply {
                            put("data", JSONArray(rows))
                            put("summary", JSONObject().apply { put("totalItems", rows.size) })
                        }
                    }
                }
                get("/api/v1/inventory/cashier/context") {
                    withAuthed(call) { user ->
                        val items = driver.query(
                            """
                            SELECT ii.*,
                                   '' AS uom_code,
                                   '' AS uom_name,
                                   ROUND(COALESCE(SUM(sb.quantity_on_hand_millis), 0) / 1000.0, 3) AS total_on_hand,
                                   ROUND(COALESCE(SUM(sb.quantity_on_hand_millis), 0) / 1000.0, 3) AS current_stock,
                                   ROUND(COALESCE(SUM(sb.reserved_quantity_millis), 0) / 1000.0, 3) AS total_reserved,
                                   ROUND(COALESCE(ii.minimum_stock_millis, 0) / 1000.0, 3) AS minimum_stock,
                                   ROUND(COALESCE(ii.current_cost_micros, 0) / 1000000.0, 4) AS current_cost
                            FROM inventory_items ii
                            LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = ii.company_id
                            WHERE ii.company_id = ? AND ii.is_active = 1
                            GROUP BY ii.id
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        val locs = driver.query("SELECT * FROM stock_locations WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        val suppliers = driver.query("SELECT * FROM suppliers WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        val uoms = driver.query("SELECT * FROM units_of_measurement WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        val purchases = driver.query(
                            """
                            SELECT sp.id, sp.supplier_id, sp.purchase_number, sp.payment_status, sp.status, sp.created_at,
                                   sp.created_at AS purchase_date,
                                   s.name AS supplier_name,
                                   ROUND(COALESCE(sp.total_amount_paise, 0) / 100.0, 2) AS total_amount,
                                   ROUND(COALESCE(sp.paid_amount_paise, 0) / 100.0, 2) AS paid_amount
                            FROM stock_purchases sp
                            LEFT JOIN suppliers s ON s.id = sp.supplier_id
                            WHERE sp.company_id = ?
                            ORDER BY sp.created_at DESC LIMIT 50
                            """.trimIndent(),
                            arrayOf(user.companyId)
                        )
                        val alerts = inventoryEngine.getLowStockAlerts(user.companyId)
                        JSONObject().apply {
                            put("items", JSONArray(items))
                            put("locations", JSONArray(locs))
                            put("suppliers", JSONArray(suppliers))
                            put("uoms", JSONArray(uoms))
                            put("uomConversions", JSONArray())
                            put("lowStockAlerts", alerts)
                            put("categories", JSONArray())
                            put("purchases", JSONArray(purchases))
                            put("stockCounts", JSONArray())
                        }
                    }
                }
                post("/api/v1/inventory/suppliers") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val name = body.getString("name").trim()
                        val code = body.optString("code", "").ifBlank {
                            name.uppercase().replace(Regex("[^A-Z0-9]+"), "_").take(24).ifBlank { "SUP" }
                        }
                        val id = java.util.UUID.randomUUID().toString()
                        driver.inImmediateTransaction {
                            driver.exec(
                                "INSERT INTO suppliers (id, company_id, code, name, is_active) VALUES (?, ?, ?, ?, 1)",
                                arrayOf(id, user.companyId, code, name)
                            )
                        }
                        val out = JSONObject().apply {
                            put("id", id)
                            put("company_id", user.companyId)
                            put("code", code)
                            put("name", name)
                            put("is_active", 1)
                        }
                        publishCommittedEvent(user.companyId, "inventory.updated", out)
                        out
                    }
                }
                post("/api/v1/inventory/suppliers/{id}/payments") {
                    withAuthed(call) { user ->
                        val supplierId = call.parameters["id"]!!
                        val body = JSONObject(call.receiveText())
                        val amountPaise = if (body.has("amountPaise")) body.getLong("amountPaise") else Math.round(body.getDouble("amount") * 100.0)
                        val data = supplierAndExpenseEngine.recordSupplierPayment(
                            user = user,
                            supplierId = supplierId,
                            purchaseId = body.optString("purchaseId", "").ifBlank { null },
                            amountPaise = amountPaise,
                            paymentMethod = body.optString("paymentMethod", "CASH"),
                            paymentSource = body.optString("paymentSource", "OWNER_CASH")
                        )
                        publishCommittedEvent(user.companyId, "inventory.updated", data)
                        data
                    }
                }
                post("/api/v1/inventory/wastage-adjustments") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val defaultLoc = driver.query("SELECT id FROM stock_locations WHERE company_id = ? AND is_active = 1 LIMIT 1", arrayOf(user.companyId))
                            .firstOrNull()?.get("id")?.toString() ?: ""
                        val locationId = body.optString("locationId", "").ifBlank { defaultLoc }
                        val results = JSONArray()
                        if (body.has("items")) {
                            val arr = body.getJSONArray("items")
                            for (i in 0 until arr.length()) {
                                val it = arr.getJSONObject(i)
                                val deltaMillis = if (it.has("deltaMillis")) it.getLong("deltaMillis") else -(kotlin.math.abs(it.optDouble("quantity", 0.0) * 1000.0)).toLong()
                                results.put(inventoryEngine.recordStockMovement(
                                    user = user,
                                    inventoryItemId = it.getString("inventoryItemId"),
                                    locationId = locationId,
                                    movementType = body.optString("adjustmentType", body.optString("movementType", "WASTAGE")),
                                    deltaMillis = deltaMillis,
                                    unitCostMicros = it.optLong("unitCostMicros", 0L)
                                ))
                            }
                        } else {
                            val deltaMillis = if (body.has("deltaMillis")) body.getLong("deltaMillis") else -(kotlin.math.abs(body.getDouble("quantity") * 1000.0)).toLong()
                            results.put(inventoryEngine.recordStockMovement(
                                user = user,
                                inventoryItemId = body.getString("inventoryItemId"),
                                locationId = locationId,
                                movementType = body.optString("movementType", "WASTAGE"),
                                deltaMillis = deltaMillis,
                                unitCostMicros = body.optLong("unitCostMicros", 0L)
                            ))
                        }
                        val out = if (results.length() == 1) results.getJSONObject(0) else JSONObject().put("items", results)
                        publishCommittedEvent(user.companyId, "inventory.updated", out)
                        out
                    }
                }
                post("/api/v1/inventory/stock-counts/submit") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val defaultLoc = driver.query("SELECT id FROM stock_locations WHERE company_id = ? AND is_active = 1 LIMIT 1", arrayOf(user.companyId))
                            .firstOrNull()?.get("id")?.toString() ?: ""
                        val locationId = body.optString("locationId", "").ifBlank { defaultLoc }
                        val lines = body.optJSONArray("lines") ?: JSONArray()
                        val recorded = JSONArray()
                        for (i in 0 until lines.length()) {
                            val ln = lines.getJSONObject(i)
                            val itemId = ln.getString("inventoryItemId")
                            val actualMillis = (ln.getDouble("countedQuantity") * 1000.0).toLong()
                            val curMillis = ((driver.query(
                                "SELECT COALESCE(quantity_on_hand_millis, 0) AS q FROM stock_balances WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                                arrayOf(user.companyId, itemId, locationId)
                            ).firstOrNull()?.get("q") as? Number)?.toLong()) ?: 0L
                            val diffMillis = actualMillis - curMillis
                            if (diffMillis != 0L) {
                                recorded.put(inventoryEngine.recordStockMovement(
                                    user = user,
                                    inventoryItemId = itemId,
                                    locationId = locationId,
                                    movementType = "CYCLE_COUNT",
                                    deltaMillis = diffMillis,
                                    unitCostMicros = 0L
                                ))
                            }
                        }
                        val resObj = JSONObject().apply {
                            put("submitted", true)
                            put("adjustedCount", recorded.length())
                        }
                        publishCommittedEvent(user.companyId, "inventory.updated", resObj)
                        resObj
                    }
                }
                post("/api/v1/inventory/purchases") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val defaultLoc = driver.query("SELECT id FROM stock_locations WHERE company_id = ? AND is_active = 1 LIMIT 1", arrayOf(user.companyId))
                            .firstOrNull()?.get("id")?.toString() ?: ""
                        val locationId = body.optString("locationId", "").ifBlank { defaultLoc }
                        val supplierId = body.optString("supplierId", "").ifBlank { "DIRECT" }
                        val itemsArr = body.getJSONArray("items")
                        val items = (0 until itemsArr.length()).map { i ->
                            val o = itemsArr.getJSONObject(i)
                            val rawQty = if (o.has("qtyBase")) o.getDouble("qtyBase") else o.optDouble("quantity", 0.0)
                            val qtyMillis = if (o.has("quantityOrderedMillis")) o.getLong("quantityOrderedMillis") else (rawQty * 1000.0).toLong()
                            val recMillis = if (o.has("quantityReceivedMillis")) o.getLong("quantityReceivedMillis") else qtyMillis
                            val costMicros = if (o.has("unitCostMicros")) o.getLong("unitCostMicros") else if (o.has("unitCostPaise")) o.getLong("unitCostPaise") * 100L else (o.optDouble("unitCost", 0.0) * 1000000.0).toLong()
                            PurchaseLineInput(o.getString("inventoryItemId"), qtyMillis, recMillis, costMicros)
                        }
                        val receiveNow = if (body.has("receiveNow")) body.getBoolean("receiveNow") else body.optString("status", "RECEIVED") == "RECEIVED"
                        val data = supplierAndExpenseEngine.createAndReceivePurchase(
                            user = user,
                            supplierId = supplierId,
                            locationId = locationId,
                            lines = items,
                            receiveNow = receiveNow
                        )
                        publishCommittedEvent(user.companyId, "inventory.updated", data)
                        data
                    }
                }
                get("/api/v1/expenses/categories") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM expense_categories WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONArray(rows)
                    }
                }
                post("/api/v1/expenses/categories") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val name = body.getString("name").trim()
                        val code = body.optString("code", "").ifBlank {
                            name.uppercase().replace(Regex("[^A-Z0-9]+"), "_").take(32).ifBlank { "CAT" }
                        }
                        val expenseClass = body.optString("expenseClass", "OPERATING").uppercase()
                        val id = java.util.UUID.randomUUID().toString()
                        driver.inImmediateTransaction {
                            driver.exec(
                                "INSERT INTO expense_categories (id, company_id, code, name, expense_class, is_active) VALUES (?, ?, ?, ?, ?, 1)",
                                arrayOf(id, user.companyId, code, name, expenseClass)
                            )
                        }
                        val out = JSONObject().apply {
                            put("id", id)
                            put("company_id", user.companyId)
                            put("code", code)
                            put("name", name)
                            put("expense_class", expenseClass)
                            put("is_active", 1)
                        }
                        publishCommittedEvent(user.companyId, "expense.updated", out)
                        out
                    }
                }
                get("/api/v1/expenses") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM expenses WHERE company_id = ? ORDER BY created_at DESC LIMIT 100", arrayOf(user.companyId))
                        JSONArray(rows)
                    }
                }
                get("/api/v1/expenses/dashboard") {
                    withAuthed(call) { user ->
                        val exps = driver.query("SELECT * FROM expenses WHERE company_id = ? ORDER BY created_at DESC LIMIT 100", arrayOf(user.companyId))
                        val cats = driver.query("SELECT * FROM expense_categories WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONObject().apply {
                            put("expenses", JSONArray(exps))
                            put("categories", JSONArray(cats))
                        }
                    }
                }
                post("/api/v1/expenses") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val amountPaise = if (body.has("amountPaise")) body.getLong("amountPaise") else Math.round(body.getDouble("amount") * 100.0)
                        val paidAmountPaise = if (body.has("paidAmountPaise")) body.getLong("paidAmountPaise") else Math.round(body.optDouble("paymentAmount", 0.0) * 100.0)
                        val data = supplierAndExpenseEngine.createExpense(
                            user, body.getString("categoryId"), body.getString("description"),
                            amountPaise, paidAmountPaise,
                            body.optString("paymentMethod", "CASH"), body.optString("paymentSource", "POS_CASH_DRAWER"),
                            body.optBoolean("requiresApproval", false)
                        )
                        publishCommittedEvent(user.companyId, "expense.created", data)
                        publishCommittedEvent(user.companyId, "expense.updated", data)
                        data
                    }
                }
                post("/api/v1/expenses/{id}/review") {
                    withAuthed(call) { user ->
                        val body = JSONObject(call.receiveText())
                        val decision = if (body.has("decision")) body.getString("decision") else if (body.optBoolean("approve", false)) "APPROVED" else "REJECTED"
                        supplierAndExpenseEngine.reviewExpense(user, call.parameters["id"]!!, decision)
                    }
                }
                get("/api/v1/reports/profitability") {
                    withAuthed(call) { user ->
                        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
                        reportsEngine.getProfitabilityAndSalesSummary(user.companyId)
                    }
                }

                // --- Printers & Print Jobs ---
                get("/api/v1/printers") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM printers WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        JSONArray(rows)
                    }
                }
                get("/api/v1/printers/alerts") {
                    withAuthed(call) { user ->
                        val bridge = printBridge
                        if (bridge != null) {
                            bridge.getPrintAlerts(user)
                        } else {
                            JSONArray()
                        }
                    }
                }
                post("/api/v1/printers/jobs/{id}/retry") {
                    withAuthed(call) { user ->
                        val bridge = printBridge ?: throw GatewaySecurityException("PRINT_BRIDGE_UNAVAILABLE", 503, "Print bridge not initialized.")
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val confirmUncertain = body.optBoolean("confirmUncertain", false)
                        val jobId = call.parameters["id"]!!
                        val retried = bridge.retryPrintJob(user, jobId, confirmUncertain)
                        drainPrints(user.companyId)
                        val afterRow = driver.query(
                            "SELECT status, last_error, updated_at FROM print_jobs WHERE id = ? AND company_id = ?",
                            arrayOf(jobId, user.companyId)
                        ).firstOrNull()
                        val finalStatus = (afterRow?.get("status") as? String) ?: "PENDING"
                        val lastErr = (afterRow?.get("last_error") as? String)?.trim()?.ifBlank { null }
                        if (finalStatus in setOf("FAILED", "RETRY_WAIT", "RETRY_REQUIRED", "UNCERTAIN")) {
                            throw GatewaySecurityException(
                                if (finalStatus == "UNCERTAIN") "PRINT_DELIVERY_UNCERTAIN" else "PRINT_RETRY_FAILED",
                                502,
                                lastErr ?: "Printer unreachable or offline"
                            )
                        }
                        retried.apply {
                            put("status", finalStatus)
                            put("last_error", JSONObject.NULL)
                            if (afterRow?.get("updated_at") != null) put("updated_at", afterRow["updated_at"])
                        }
                        if (finalStatus == "COMPLETED") {
                            publishCommittedEvent(user.companyId, "print_job.completed", retried)
                        }
                        retried
                    }
                }
                get("/api/v1/printers/monitoring") {
                    withAuthed(call) { user ->
                        val printers = driver.query("SELECT * FROM printers WHERE company_id = ? AND is_active = 1", arrayOf(user.companyId))
                        val pending = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE company_id = ? AND status IN ('PENDING','RETRY_REQUIRED')", arrayOf(user.companyId)).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        val failed = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE company_id = ? AND status = 'FAILED'", arrayOf(user.companyId)).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                        JSONObject().apply {
                            put("printers", JSONArray(printers))
                            put("pendingCount", pending)
                            put("failedCount", failed)
                        }
                    }
                }
                get("/api/v1/realtime/metrics") {
                    withAuthed(call) {
                        JSONObject().apply {
                            put("activeConnections", wsSessions.size)
                            put("eventSeq", eventSeq.get())
                            put("mode", "LOCAL_GATEWAY")
                        }
                    }
                }
                get("/api/v1/print-jobs") {
                    withAuthed(call) { user ->
                        val rows = driver.query("SELECT * FROM print_jobs WHERE company_id = ? ORDER BY created_at DESC LIMIT 50", arrayOf(user.companyId))
                        JSONArray(rows)
                    }
                }
                post("/api/v1/print-jobs/{id}/reprint") {
                    withAuthed(call) { user ->
                        val bridge = printBridge ?: throw GatewaySecurityException("PRINT_BRIDGE_UNAVAILABLE", 503, "Print bridge not initialized.")
                        val body = JSONObject(call.receiveText().ifBlank { "{}" })
                        val res = bridge.manualReprint(user, call.parameters["id"]!!, body.optString("reason", "Manual authorized reprint"))
                        drainPrints(user.companyId)
                        res
                    }
                }

                // --- Local Offline Customer QR Digital Menu ---
                get("/api/v1/public/menu/{tableToken}") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val compId = tbl["company_id"] as String
                    val tableId = tbl["id"] as String
                    val groups = driver.query(
                        """
                        SELECT bg.id, bg.display_label, bg.group_index,
                               (SELECT ts.id FROM table_sessions ts WHERE ts.billing_group_id = bg.id AND ts.closed_at IS NULL AND ts.status NOT IN ('COMPLETED','CANCELLED','CLOSED') LIMIT 1) AS active_session_id
                        FROM table_billing_groups bg
                        WHERE bg.table_id = ? AND bg.is_active = 1
                        ORDER BY bg.group_index ASC
                        """.trimIndent(),
                        arrayOf(tableId)
                    )
                    val billingGroupsArr = JSONArray().apply {
                        for (g in groups) {
                            val activeSessId = g["active_session_id"] as? String
                            put(JSONObject().apply {
                                put("id", g["id"])
                                put("displayLabel", g["display_label"])
                                put("isAvailable", activeSessId == null)
                                put("occupancyStatus", if (activeSessId == null) "AVAILABLE" else "OCCUPIED")
                            })
                        }
                    }
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    val restoredSession = if (guestTok != null) {
                        val cached = qrGuestSessions[guestTok]
                        val pendingOrder = driver.query(
                            "SELECT * FROM digital_menu_orders WHERE guest_token = ? AND table_id = ? AND status IN ('PENDING_APPROVAL','REVISION_PENDING_CUSTOMER','APPROVED') ORDER BY created_at DESC LIMIT 1",
                            arrayOf(guestTok, tableId)
                        ).firstOrNull()
                        if (cached != null && cached.optString("tableId") == tableId) {
                            JSONObject(cached.toString())
                        } else if (pendingOrder != null) {
                            JSONObject().apply {
                                put("guestSessionId", guestTok)
                                put("guestToken", guestTok)
                                put("customerName", pendingOrder["customer_name"] ?: JSONObject.NULL)
                                put("tableNumber", tbl["table_number"])
                                put("tableName", tbl["name"])
                                put("billingGroupCount", kotlin.math.max(1, groups.size))
                                put("requestedBillingGroupId", pendingOrder["billing_group_id"] ?: JSONObject.NULL)
                                put("authorizedTableSessionId", pendingOrder["table_session_id"] ?: JSONObject.NULL)
                                put("authorizedBillingGroupId", if (pendingOrder["table_session_id"] != null) pendingOrder["billing_group_id"] else JSONObject.NULL)
                                put("sessionStatus", if (pendingOrder["table_session_id"] != null) "OCCUPIED" else "RESERVED")
                            }
                        } else null
                    } else null

                    val prods = driver.query("SELECT id, brand_id, category_id, name, base_price_paise, is_kot_eligible FROM products WHERE company_id = ? AND is_active = 1", arrayOf(compId))
                    val cats = driver.query("SELECT id, brand_id, name FROM categories WHERE company_id = ? AND is_active = 1", arrayOf(compId))
                    val payload = JSONObject().apply {
                        put("success", true)
                        put("data", JSONObject().apply {
                            put("brandName", "Seri's Hub & 8it Cafe")
                            put("tableNumber", tbl["table_number"])
                            put("tableName", tbl["name"])
                            put("billingGroupCount", kotlin.math.max(1, groups.size))
                            put("billingGroups", billingGroupsArr)
                            put("restoredSession", restoredSession ?: JSONObject.NULL)
                            put("digitalOrderingEnabled", true)
                            put("browseOnlyMode", false)
                            put("orderingInstructions", "Select your items and submit. A waiter will confirm your table before sending to the kitchen.")
                            put("callWaiterEnabled", true)
                            put("callWaiterMessage", "Your waiter has been notified. Please wait, someone will assist you shortly.")
                            put("callWaiterCooldownSeconds", 60)
                            put("table", JSONObject().apply {
                                put("id", tableId)
                                put("tableNumber", tbl["table_number"])
                                put("name", tbl["name"])
                            })
                            put("categories", JSONArray(cats))
                            put("products", JSONArray().apply {
                                for (p in prods) {
                                    put(JSONObject().apply {
                                        put("id", p["id"])
                                        put("brand_id", p["brand_id"])
                                        put("category_id", p["category_id"])
                                        put("name", p["name"])
                                        put("price", AndroidPosSupport.formatPaise((p["base_price_paise"] as Number).toLong()))
                                    })
                                }
                            })
                        })
                    }
                    call.respondText(payload.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/confirm-table") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val compId = tbl["company_id"] as String
                    val tableId = tbl["id"] as String
                    val existingTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    val guestTok = existingTok ?: UUID.randomUUID().toString()
                    val cleanName = body.optString("customerName", "").trim().ifBlank { null }
                    val reqGroupId = if (body.has("requestedBillingGroupId") && !body.isNull("requestedBillingGroupId")) body.optString("requestedBillingGroupId", "").ifBlank { null } else null
                    val groups = driver.query("SELECT id, display_label FROM table_billing_groups WHERE table_id = ? AND is_active = 1 ORDER BY group_index ASC", arrayOf(tableId))
                    val resolvedGroupId = reqGroupId ?: (groups.firstOrNull()?.get("id") as? String)
                    val resolvedGroupLabel = groups.firstOrNull { it["id"] == resolvedGroupId }?.get("display_label") as? String
                    val sessObj = JSONObject().apply {
                        put("guestSessionId", guestTok)
                        put("guestToken", guestTok)
                        put("tableId", tableId)
                        put("companyId", compId)
                        put("customerName", cleanName ?: JSONObject.NULL)
                        put("tableNumber", tbl["table_number"])
                        put("tableName", tbl["name"])
                        put("billingGroupCount", kotlin.math.max(1, groups.size))
                        put("requestedBillingGroupId", resolvedGroupId ?: JSONObject.NULL)
                        put("requestedGroupLabel", resolvedGroupLabel ?: JSONObject.NULL)
                        put("authorizedTableSessionId", JSONObject.NULL)
                        put("authorizedBillingGroupId", JSONObject.NULL)
                    }
                    qrGuestSessions[guestTok] = sessObj
                    if (cleanName != null) {
                        publishCommittedEvent(compId, "table.updated", JSONObject().apply {
                            put("tableId", tableId)
                            put("tableNumber", tbl["table_number"])
                            put("customerName", cleanName)
                            put("action", "qr_visitor_named")
                        })
                    }
                    call.respondText(JSONObject().apply { put("success", true); put("data", sessObj) }.toString(), ContentType.Application.Json)
                }
                get("/api/v1/public/menu/{tableToken}/catalog") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val compId = tbl["company_id"] as String
                    val prods = driver.query("SELECT id, brand_id, category_id, name, base_price_paise, is_kot_eligible FROM products WHERE company_id = ? AND is_active = 1", arrayOf(compId))
                    val cats = driver.query("SELECT id, brand_id, name FROM categories WHERE company_id = ? AND is_active = 1", arrayOf(compId))
                    val out = JSONObject().apply {
                        put("categories", JSONArray(cats))
                        put("products", JSONArray().apply {
                            for (p in prods) {
                                put(JSONObject().apply {
                                    put("id", p["id"])
                                    put("brand_id", p["brand_id"])
                                    put("category_id", p["category_id"])
                                    put("name", p["name"])
                                    put("price", AndroidPosSupport.formatPaise((p["base_price_paise"] as Number).toLong()))
                                })
                            }
                        })
                    }
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                get("/api/v1/public/menu/{tableToken}/session") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    if (guestTok == null) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Guest session token is required."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@get
                    }
                    val tableId = tbl["id"] as String
                    val orderRows = driver.query(
                        "SELECT * FROM digital_menu_orders WHERE table_id = ? AND guest_token = ? ORDER BY created_at DESC LIMIT 50",
                        arrayOf(tableId, guestTok)
                    )
                    val cached = qrGuestSessions[guestTok]?.takeIf { it.optString("tableId") == tableId }
                    if (cached == null && orderRows.isEmpty()) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Guest session expired or closed."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@get
                    }
                    val ordersArr = JSONArray().apply {
                        for (r in orderRows) {
                            put(JSONObject().apply {
                                put("id", r["id"])
                                put("status", r["status"])
                                put("items", JSONArray((r["items_json"] as? String) ?: "[]"))
                                put("notes", r["notes"])
                                put("createdAt", r["created_at"])
                                put("updatedAt", r["updated_at"])
                            })
                        }
                    }
                    val sessJson = cached ?: JSONObject().apply {
                        put("guestSessionId", guestTok)
                        put("customerName", orderRows.firstOrNull()?.get("customer_name") ?: JSONObject.NULL)
                        put("tableNumber", tbl["table_number"])
                        put("tableName", tbl["name"])
                        put("authorizedTableSessionId", orderRows.firstOrNull()?.get("table_session_id") ?: JSONObject.NULL)
                        put("authorizedBillingGroupId", orderRows.firstOrNull()?.get("billing_group_id") ?: JSONObject.NULL)
                        put("sessionStatus", if (orderRows.firstOrNull()?.get("table_session_id") != null) "OCCUPIED" else "RESERVED")
                    }
                    val out = JSONObject().apply {
                        put("session", sessJson)
                        put("currentBill", JSONObject.NULL)
                        put("orders", ordersArr)
                    }
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                get("/api/v1/public/menu/{tableToken}/orders") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    if (guestTok == null) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Guest session token is required."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@get
                    }
                    val rows = driver.query(
                        "SELECT * FROM digital_menu_orders WHERE table_id = ? AND guest_token = ? ORDER BY created_at DESC LIMIT 50",
                        arrayOf(tbl["id"], guestTok)
                    )
                    val arr = JSONArray().apply {
                        for (r in rows) {
                            put(JSONObject().apply {
                                put("id", r["id"])
                                put("status", r["status"])
                                put("items", JSONArray((r["items_json"] as? String) ?: "[]"))
                                put("notes", r["notes"])
                                put("createdAt", r["created_at"])
                            })
                        }
                    }
                    call.respondText(JSONObject().apply { put("success", true); put("data", arr) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/orders") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    val compId = tbl["company_id"] as String
                    val idempKey = call.request.headers["X-Idempotency-Key"]?.trim()?.ifBlank { null }
                    if (idempKey != null) {
                        val existing = qrOrderIdempotency["$compId:${tbl["id"]}:$idempKey"]
                        if (existing != null) {
                            call.respondText(JSONObject().apply { put("success", true); put("data", existing) }.toString(), ContentType.Application.Json)
                            return@post
                        }
                    }
                    val body = JSONObject(call.receiveText())
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    val orderId = UUID.randomUUID().toString()
                    val nowIso = Instant.now().toString()
                    val itemsArr = body.optJSONArray("items") ?: JSONArray()
                    val notesVal = if (body.has("specialInstructions") && !body.isNull("specialInstructions")) body.optString("specialInstructions") else if (body.has("notes")) body.optString("notes") else null
                    val bgId = if (body.has("requestedBillingGroupId") && !body.isNull("requestedBillingGroupId")) body.optString("requestedBillingGroupId") else if (body.has("billingGroupId")) body.optString("billingGroupId") else null
                    val custName = if (body.has("customerName") && !body.isNull("customerName")) body.optString("customerName") else qrGuestSessions[guestTok ?: ""]?.optString("customerName")?.ifBlank { null }
                    driver.exec(
                        "INSERT INTO digital_menu_orders (id, company_id, table_id, billing_group_id, customer_name, guest_token, items_json, status, notes, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING_APPROVAL', ?, ?, ?)",
                        arrayOf(
                            orderId, compId, tbl["id"],
                            bgId,
                            custName,
                            guestTok,
                            itemsArr.toString(),
                            notesVal,
                            nowIso, nowIso
                        )
                    )
                    val out = JSONObject().apply {
                        put("id", orderId)
                        put("tableId", tbl["id"])
                        put("status", "PENDING_APPROVAL")
                    }
                    if (idempKey != null) {
                        qrOrderIdempotency["$compId:${tbl["id"]}:$idempKey"] = out
                    }
                    publishCommittedEvent(compId, "digital_order.created", out)
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/orders/{requestId}/confirm-revision") {
                    val token = call.parameters["tableToken"] ?: ""
                    val reqId = call.parameters["requestId"] ?: ""
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    val tbl = driver.query("SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1", arrayOf(token, token)).firstOrNull()
                    if (tbl == null || guestTok == null) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Unauthorized."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@post
                    }
                    val ord = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND table_id = ? AND guest_token = ?", arrayOf(reqId, tbl["id"], guestTok)).firstOrNull()
                    if (ord == null) {
                        call.respondText("""{"success":false,"error":{"code":"ORDER_NOT_FOUND","message":"Order not found."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    driver.exec("UPDATE digital_menu_orders SET status = 'PENDING_APPROVAL', updated_at = ? WHERE id = ?", arrayOf(Instant.now().toString(), reqId))
                    val out = JSONObject().apply { put("id", reqId); put("status", "PENDING_APPROVAL") }
                    publishCommittedEvent(tbl["company_id"] as String, "digital_order.updated", out)
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/orders/{requestId}/cancel") {
                    val token = call.parameters["tableToken"] ?: ""
                    val reqId = call.parameters["requestId"] ?: ""
                    val guestTok = call.request.headers["X-Guest-Token"]?.trim()?.ifBlank { null }
                    val tbl = driver.query("SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1", arrayOf(token, token)).firstOrNull()
                    if (tbl == null || guestTok == null) {
                        call.respondText("""{"success":false,"error":{"code":"UNAUTHORIZED","message":"Unauthorized."}}""", ContentType.Application.Json, HttpStatusCode.Unauthorized)
                        return@post
                    }
                    val ord = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND table_id = ? AND guest_token = ?", arrayOf(reqId, tbl["id"], guestTok)).firstOrNull()
                    if (ord == null) {
                        call.respondText("""{"success":false,"error":{"code":"ORDER_NOT_FOUND","message":"Order not found."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    driver.exec("UPDATE digital_menu_orders SET status = 'CANCELLED', updated_at = ? WHERE id = ?", arrayOf(Instant.now().toString(), reqId))
                    val out = JSONObject().apply { put("id", reqId); put("status", "CANCELLED") }
                    publishCommittedEvent(tbl["company_id"] as String, "digital_order.updated", out)
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/service-calls") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val compId = tbl["company_id"] as String
                    val callId = UUID.randomUUID().toString()
                    val nowIso = Instant.now().toString()
                    driver.exec(
                        "INSERT INTO digital_menu_service_calls (id, company_id, table_id, customer_name, call_type, status, created_at) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)",
                        arrayOf(
                            callId, compId, tbl["id"],
                            if (body.has("customerName")) body.optString("customerName") else null,
                            body.optString("callType", "WAITER"),
                            nowIso
                        )
                    )
                    val out = JSONObject().apply { put("id", callId); put("tableId", tbl["id"]); put("status", "OPEN") }
                    publishCommittedEvent(compId, "service_call.created", out)
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/service-call") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    val body = JSONObject(call.receiveText().ifBlank { "{}" })
                    val compId = tbl["company_id"] as String
                    val callId = UUID.randomUUID().toString()
                    val nowIso = Instant.now().toString()
                    driver.exec(
                        "INSERT INTO digital_menu_service_calls (id, company_id, table_id, customer_name, call_type, status, created_at) VALUES (?, ?, ?, ?, ?, 'OPEN', ?)",
                        arrayOf(
                            callId, compId, tbl["id"],
                            if (body.has("customerName")) body.optString("customerName") else null,
                            body.optString("callType", "WAITER"),
                            nowIso
                        )
                    )
                    val out = JSONObject().apply { put("id", callId); put("tableId", tbl["id"]); put("status", "OPEN") }
                    publishCommittedEvent(compId, "service_call.created", out)
                    call.respondText(JSONObject().apply { put("success", true); put("data", out) }.toString(), ContentType.Application.Json)
                }
                get("/api/v1/public/menu/{tableToken}/service-calls/active") {
                    val token = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query(
                        "SELECT * FROM restaurant_tables WHERE (qr_token = ? OR id = ?) AND is_active = 1 LIMIT 1",
                        arrayOf(token, token)
                    ).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val callId = call.request.queryParameters["callId"]?.trim()?.ifBlank { null }
                    val row = if (callId != null) {
                        driver.query("SELECT * FROM digital_menu_service_calls WHERE id = ? AND table_id = ? LIMIT 1", arrayOf(callId, tbl["id"])).firstOrNull()
                    } else {
                        driver.query("SELECT * FROM digital_menu_service_calls WHERE table_id = ? AND status IN ('OPEN','ACKNOWLEDGED') ORDER BY created_at DESC LIMIT 1", arrayOf(tbl["id"])).firstOrNull()
                    }
                    val data = row?.let {
                        JSONObject().apply {
                            put("id", it["id"])
                            put("tableId", it["table_id"])
                            put("status", it["status"])
                            put("callType", it["call_type"])
                            put("createdAt", it["created_at"])
                            put("resolvedAt", it["resolved_at"] ?: JSONObject.NULL)
                        }
                    }
                    call.respondText(JSONObject().apply { put("success", true); put("data", data ?: JSONObject.NULL) }.toString(), ContentType.Application.Json)
                }
                post("/api/v1/public/menu/{tableToken}/realtime/ticket") {
                    val tableToken = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query("SELECT id, company_id FROM restaurant_tables WHERE qr_token = ? LIMIT 1", arrayOf(tableToken)).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@post
                    }
                    val ticket = UUID.randomUUID().toString().replace("-", "") + UUID.randomUUID().toString().replace("-", "")
                    val expiresAtMs = System.currentTimeMillis() + 30_000L
                    guestWsTickets[ticket] = (tbl["company_id"] as String) to expiresAtMs
                    call.respondText(
                        JSONObject().apply {
                            put("success", true)
                            put("data", JSONObject().apply {
                                put("ticket", ticket)
                                put("expiresInSeconds", 30)
                            })
                        }.toString(),
                        ContentType.Application.Json
                    )
                }
                get("/api/v1/public/menu/{tableToken}/realtime/events") {
                    val tableToken = call.parameters["tableToken"] ?: ""
                    val tbl = driver.query("SELECT id, company_id FROM restaurant_tables WHERE qr_token = ? LIMIT 1", arrayOf(tableToken)).firstOrNull()
                    if (tbl == null) {
                        call.respondText("""{"success":false,"error":{"code":"TABLE_NOT_FOUND","message":"Invalid table QR code."}}""", ContentType.Application.Json, HttpStatusCode.NotFound)
                        return@get
                    }
                    val compId = tbl["company_id"] as String
                    val sinceSeq = call.request.queryParameters["sinceSeq"]?.toLongOrNull() ?: 0L
                    val limit = (call.request.queryParameters["limit"]?.toIntOrNull() ?: 200).coerceIn(1, 500)
                    val events = JSONArray()
                    for (evt in eventReplay) {
                        val t = evt.optString("type")
                        if (evt.optString("companyId") == compId && evt.optLong("seq") > sinceSeq &&
                            (t == "digital_order.updated" || t == "service_call.updated" || t == "order.updated" || t == "menu.availability_changed")
                        ) {
                            events.put(evt)
                            if (events.length() >= limit) break
                        }
                    }
                    call.respondText(
                        JSONObject().apply {
                            put("success", true)
                            put("data", JSONObject().apply {
                                put("events", events)
                                put("latestSeq", eventSeq.get())
                            })
                        }.toString(),
                        ContentType.Application.Json
                    )
                }

                // --- Authenticated WebSocket ---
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
                        val guestEntry = guestWsTickets.remove(token)
                        val (compId, roleCode) = if (guestEntry != null && guestEntry.second > System.currentTimeMillis()) {
                            guestEntry.first to "CUSTOMER"
                        } else {
                            val user = securityManager.verifyJwt(token)
                            user.companyId to user.roleCode
                        }
                        wsSessions.add(this)
                        send(Frame.Text("""{"kind":"connected","data":{"companyId":"$compId","role":"$roleCode","latestSeq":${eventSeq.get()}}}"""))
                        for (frame in incoming) {
                            // Keep-alive / client acks
                        }
                    } catch (_: Exception) {
                        close(CloseReason(CloseReason.Codes.VIOLATED_POLICY, "Invalid ticket"))
                    } finally {
                        wsSessions.remove(this)
                    }
                }

                // --- Bundled React POS Frontend ---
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
                        if (resolved == "sw.js") {
                            call.response.header(HttpHeaders.CacheControl, "no-store")
                        }
                        call.respondBytes(bytes, ContentType.parse(mime))
                    }
                }
            }
        }
        srv.start(wait = wait)
        engine = srv
        if (port > 0) boundPort = port
    }

    private suspend fun handlePinLogin(call: ApplicationCall) {
        try {
            val body = JSONObject(call.receiveText())
            val username = body.optString("username", "")
            val pin = body.optString("pin", body.optString("password", ""))
            val companyId = if (body.has("companyId") && !body.isNull("companyId")) body.getString("companyId") else null
            if (username.isBlank() || pin.isBlank()) {
                call.respondText(
                    """{"success":false,"error":{"code":"VALIDATION_FAILED","message":"username and pin are required."}}""",
                    ContentType.Application.Json,
                    HttpStatusCode.BadRequest
                )
                return
            }
            val (token, user) = securityManager.authenticateOfflinePin(username, pin, companyId)
            val resp = JSONObject().apply {
                put("success", true)
                put("data", JSONObject().apply {
                    put("token", token)
                    put("offlineMode", true)
                    put("localGateway", true)
                    put("user", userToJson(user))
                })
            }
            call.respondText(resp.toString(), ContentType.Application.Json)
        } catch (e: GatewaySecurityException) {
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", e.code); put("message", e.message) })
                }.toString(),
                ContentType.Application.Json,
                HttpStatusCode.fromValue(e.httpStatus)
            )
        } catch (e: Exception) {
            val isBadInput = e is org.json.JSONException || e is IllegalArgumentException
            val status = if (isBadInput) HttpStatusCode.BadRequest else HttpStatusCode.InternalServerError
            val code = if (isBadInput) "VALIDATION_FAILED" else "INTERNAL_ERROR"
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", code); put("message", e.message ?: "Request failed") })
                }.toString(),
                ContentType.Application.Json,
                status
            )
        }
    }

    private suspend fun handleUnifiedLogin(call: ApplicationCall) {
        try {
            val body = JSONObject(call.receiveText())
            val username = body.optString("username", "")
            val secret = body.optString("password", body.optString("pin", ""))
            val companyId = if (body.has("companyId") && !body.isNull("companyId")) body.optString("companyId", "").takeIf { it.isNotBlank() } else null
            if (username.isBlank() || secret.isBlank()) {
                call.respondText(
                    """{"success":false,"error":{"code":"VALIDATION_FAILED","message":"username and password are required."}}""",
                    ContentType.Application.Json,
                    HttpStatusCode.BadRequest
                )
                return
            }
            val verifier = cloudLoginVerifier ?: { cloudBaseUrl, u, p, c ->
                verifyCloudLoginViaHttp(cloudBaseUrl, u, p, c)
            }
            val outcome = securityManager.authenticateUnifiedLogin(
                username = username,
                secret = secret,
                companyId = companyId,
                cloudLoginVerifier = verifier
            )
            val resp = JSONObject().apply {
                put("success", true)
                put("data", JSONObject().apply {
                    put("token", outcome.token)
                    put("offlineMode", !outcome.cloudVerified)
                    put("localGateway", true)
                    put("cloudVerified", outcome.cloudVerified)
                    put("user", userToJson(outcome.user))
                })
            }
            call.respondText(resp.toString(), ContentType.Application.Json)
        } catch (e: GatewaySecurityException) {
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", e.code); put("message", e.message) })
                }.toString(),
                ContentType.Application.Json,
                HttpStatusCode.fromValue(e.httpStatus)
            )
        } catch (e: Exception) {
            val isBadInput = e is org.json.JSONException || e is IllegalArgumentException
            val status = if (isBadInput) HttpStatusCode.BadRequest else HttpStatusCode.InternalServerError
            val code = if (isBadInput) "VALIDATION_FAILED" else "INTERNAL_ERROR"
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", code); put("message", e.message ?: "Request failed") })
                }.toString(),
                ContentType.Application.Json,
                status
            )
        }
    }

    private fun verifyCloudLoginViaHttp(
        cloudBaseUrl: String,
        username: String,
        password: String,
        companyId: String?
    ): CloudLoginResult {
        if (cloudBaseUrl.isBlank()) {
            return CloudLoginResult.Unreachable("Cloud URL is not configured on this gateway.")
        }
        return try {
            val client = okhttp3.OkHttpClient.Builder()
                .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
                .readTimeout(8, java.util.concurrent.TimeUnit.SECONDS)
                .build()
            val payload = JSONObject().apply {
                put("username", username)
                put("password", password)
                if (!companyId.isNullOrBlank()) {
                    put("companyId", companyId)
                }
            }
            val jsonMedia = okhttp3.MediaType.Companion.run { "application/json; charset=utf-8".toMediaType() }
            val body = okhttp3.RequestBody.Companion.run { payload.toString().toRequestBody(jsonMedia) }
            val req = okhttp3.Request.Builder()
                .url("${cloudBaseUrl.trimEnd('/')}/api/v1/auth/login")
                .post(body)
                .build()
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string() ?: "{}"
                val parsed = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                if (resp.isSuccessful && parsed.optBoolean("success", false)) {
                    val data = parsed.optJSONObject("data") ?: return CloudLoginResult.Unreachable("Invalid cloud login payload.")
                    val user = data.optJSONObject("user") ?: return CloudLoginResult.Unreachable("Missing user in cloud login payload.")
                    return CloudLoginResult.Success(user)
                }
                if (resp.code in 400..499) {
                    val err = parsed.optJSONObject("error")
                    return CloudLoginResult.Rejected(
                        httpStatus = resp.code,
                        code = err?.optString("code", "INVALID_CREDENTIALS") ?: "INVALID_CREDENTIALS",
                        message = err?.optString("message", "Invalid username or password") ?: "Invalid username or password"
                    )
                }
                CloudLoginResult.Unreachable("Cloud returned HTTP ${resp.code}")
            }
        } catch (e: Exception) {
            CloudLoginResult.Unreachable(e.message ?: "Cloud connection failed")
        }
    }

    private suspend fun handleSessionExchange(call: ApplicationCall) {
        try {
            val body = JSONObject(call.receiveText())
            val cloudToken = body.optString("cloudToken", "").ifBlank {
                call.request.headers[HttpHeaders.Authorization]?.removePrefix("Bearer ")?.trim().orEmpty()
            }
            val localSecret = body.optString("localSecret", "").takeIf { it.isNotBlank() }
            if (cloudToken.isBlank()) {
                call.respondText(
                    """{"success":false,"error":{"code":"VALIDATION_FAILED","message":"cloudToken is required."}}""",
                    ContentType.Application.Json,
                    HttpStatusCode.BadRequest
                )
                return
            }
            val verifier = cloudSessionVerifier ?: { cloudBaseUrl, token ->
                verifyCloudSessionViaHttp(cloudBaseUrl, token)
            }
            val (token, user) = securityManager.issueSessionFromCloudExchange(
                cloudToken = cloudToken,
                optionalLocalSecret = localSecret,
                cloudVerifier = verifier
            )
            val resp = JSONObject().apply {
                put("success", true)
                put("data", JSONObject().apply {
                    put("token", token)
                    put("offlineMode", true)
                    put("localGateway", true)
                    put("user", userToJson(user))
                })
            }
            call.respondText(resp.toString(), ContentType.Application.Json)
        } catch (e: GatewaySecurityException) {
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", e.code); put("message", e.message) })
                }.toString(),
                ContentType.Application.Json,
                HttpStatusCode.fromValue(e.httpStatus)
            )
        } catch (e: Exception) {
            val isBadInput = e is org.json.JSONException || e is IllegalArgumentException
            val status = if (isBadInput) HttpStatusCode.BadRequest else HttpStatusCode.InternalServerError
            val code = if (isBadInput) "VALIDATION_FAILED" else "INTERNAL_ERROR"
            call.respondText(
                JSONObject().apply {
                    put("success", false)
                    put("error", JSONObject().apply { put("code", code); put("message", e.message ?: "Request failed") })
                }.toString(),
                ContentType.Application.Json,
                status
            )
        }
    }

    private fun verifyCloudSessionViaHttp(cloudBaseUrl: String, token: String): JSONObject? {
        if (cloudBaseUrl.isBlank()) return null
        return try {
            val client = okhttp3.OkHttpClient()
            val req = okhttp3.Request.Builder()
                .url("${cloudBaseUrl.trimEnd('/')}/api/v1/auth/me")
                .get()
                .header("Authorization", "Bearer $token")
                .build()
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) return null
                val json = JSONObject(resp.body?.string() ?: return null)
                val data = json.optJSONObject("data") ?: return null
                data.optJSONObject("user") ?: data
            }
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun handleSendKot(call: ApplicationCall, user: GatewayAuthUser): JSONObject {
        val raw = call.receiveText().trim()
        val body = if (raw.isNotBlank()) JSONObject(raw) else JSONObject()
        val printerId = if (body.has("printerId")) body.optString("printerId") else null
        val itemsArr = body.optJSONArray("items")
        val data = if (itemsArr != null && itemsArr.length() > 0) {
            tableAndKotEngine.addOrderItemsAndSendKot(user, call.parameters["id"]!!, parseLineItems(itemsArr), printerId)
        } else {
            tableAndKotEngine.sendPendingKotForSession(user, call.parameters["id"]!!, printerId)
        }
        drainPrints(user.companyId)
        publishCommittedEvent(user.companyId, "kot.created", JSONObject().apply {
            put("kotNumber", data.getString("kotNumber"))
            put("sessionId", call.parameters["id"])
        })
        return data
    }

    private fun parseLineItems(arr: JSONArray): List<BillingLineItemInput> =
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            val pid = o.optString("productId", "").ifBlank { o.getString("product_id") }
            val notes = if (o.has("notes") && !o.isNull("notes")) o.optString("notes", "").takeIf { it.isNotBlank() } else null
            BillingLineItemInput(pid, o.getInt("quantity"), notes)
        }

    private fun parseRupeesToPaise(obj: JSONObject, paiseKey: String, rupeeKey: String): Long {
        if (obj.has(paiseKey) && !obj.isNull(paiseKey)) return obj.getLong(paiseKey)
        val raw = obj.opt(rupeeKey)?.toString()?.takeIf { it.isNotBlank() && it != "null" } ?: "0"
        return java.math.BigDecimal(raw).multiply(java.math.BigDecimal(100))
            .setScale(0, java.math.RoundingMode.HALF_UP)
            .toLong()
    }

    private fun parseTenders(arr: JSONArray): List<TenderInput> =
        (0 until arr.length()).map { i ->
            val o = arr.getJSONObject(i)
            val method = o.optString("paymentMethod", "")
                .ifBlank { o.optString("payment_method", "CASH") }
                .uppercase()
            val amountPaise = parseRupeesToPaise(o, "amountPaise", "amount")
            val tenderedPaise = when {
                o.has("tenderedAmountPaise") && !o.isNull("tenderedAmountPaise") -> o.getLong("tenderedAmountPaise")
                o.has("tendered_amount") && !o.isNull("tendered_amount") -> parseRupeesToPaise(o, "tenderedAmountPaise", "tendered_amount")
                else -> null
            }
            TenderInput(method, amountPaise, tenderedPaise)
        }

    private fun userToJson(user: GatewayAuthUser) = JSONObject().apply {
        put("id", user.userId)
        put("username", user.username)
        put("fullName", user.fullName)
        put("role", user.roleCode)
        put("companyId", user.companyId)
        put("outletId", user.outletId)
        put("permissions", JSONArray(user.permissions))
    }

    suspend fun publishCommittedEvent(companyId: String, type: String, payload: JSONObject) {
        val seq = eventSeq.incrementAndGet()
        val evtData = JSONObject().apply {
            put("id", UUID.randomUUID().toString())
            put("seq", seq)
            put("type", type)
            put("companyId", companyId)
            put("payload", payload)
            put("ts", Instant.now().toString())
        }
        eventReplay.addLast(evtData)
        while (eventReplay.size > 500) {
            eventReplay.pollFirst()
        }
        val envelope = JSONObject().apply {
            put("kind", "event")
            put("data", evtData)
        }.toString()
        broadcastEvent(envelope)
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

    fun activeWsCount(): Int = wsSessions.size

    private fun resolveIstDateRange(rawFrom: String?, rawTo: String?, preset: String?): Pair<String?, String?> {
        val ist = java.time.ZoneId.of("Asia/Kolkata")
        fun boundStart(s: String): String {
            return if (s.length == 10 && s[4] == '-' && s[7] == '-') {
                java.time.LocalDate.parse(s).atStartOfDay(ist).toInstant().toString()
            } else s
        }
        fun boundEnd(s: String): String {
            return if (s.length == 10 && s[4] == '-' && s[7] == '-') {
                java.time.LocalDate.parse(s).plusDays(1).atStartOfDay(ist).minusNanos(1_000_000L).toInstant().toString()
            } else s
        }
        val p = preset?.trim()?.lowercase()
        if (p == "today") {
            val today = java.time.LocalDate.now(ist)
            return today.atStartOfDay(ist).toInstant().toString() to today.plusDays(1).atStartOfDay(ist).minusNanos(1_000_000L).toInstant().toString()
        }
        if (p == "yesterday") {
            val y = java.time.LocalDate.now(ist).minusDays(1)
            return y.atStartOfDay(ist).toInstant().toString() to y.plusDays(1).atStartOfDay(ist).minusNanos(1_000_000L).toInstant().toString()
        }
        return rawFrom?.takeIf { it.isNotBlank() }?.let(::boundStart) to rawTo?.takeIf { it.isNotBlank() }?.let(::boundEnd)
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
