package com.eightitcafe.printagent.network

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.URL
import java.util.concurrent.TimeUnit
import kotlin.math.min
import kotlin.random.Random

/**
 * Shared OkHttp WebSocket client for immediate print-job wakeup notifications.
 * Uses Authorization: Bearer <agentToken> against /ws.
 * PostgreSQL remains the authoritative queue; WebSocket only triggers immediate claim checks.
 */
class RealtimeWakeupClient(
    private val baseUrlProvider: () -> String,
    private val agentSession: AgentSession,
    private val scope: CoroutineScope,
    private val onWakeup: (roleHint: String?) -> Unit,
    private val onLog: (String) -> Unit
) {
    private val okHttpClient = OkHttpClient.Builder()
        .pingInterval(25, TimeUnit.SECONDS)
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    var isConnected: Boolean = false
        private set

    @Volatile
    private var started = false

    private var activeSocket: WebSocket? = null
    private var reconnectJob: Job? = null
    private var reconnectAttempt = 0

    fun start() {
        if (started) return
        started = true
        connect()
    }

    fun stop() {
        started = false
        isConnected = false
        reconnectJob?.cancel()
        reconnectJob = null
        try {
            activeSocket?.close(1000, "Agent stopping")
        } catch (_: Exception) {}
        activeSocket = null
    }

    fun onNetworkRestored() {
        if (!started || isConnected) return
        reconnectJob?.cancel()
        reconnectJob = null
        reconnectAttempt = 0
        connect()
    }

    private fun buildWsUrl(): String? {
        val cleanBase = baseUrlProvider().trim().trimEnd('/').removeSuffix("/api/v1").removeSuffix("/api")
        if (cleanBase.isBlank()) return null
        return try {
            val parsed = URL(cleanBase)
            val wsScheme = if (parsed.protocol.equals("https", ignoreCase = true)) "wss" else "ws"
            val portSuffix = if (parsed.port > 0) ":${parsed.port}" else ""
            "$wsScheme://${parsed.host}$portSuffix/ws"
        } catch (_: Exception) {
            null
        }
    }

    private fun connect() {
        if (!started) return
        scope.launch {
            val wsUrl = buildWsUrl() ?: return@launch
            val tokenOutcome = agentSession.call { token -> Result.success(token) }
            val token = when (tokenOutcome) {
                is SessionResult.Ok -> tokenOutcome.value
                is SessionResult.CredentialsRejected -> {
                    onLog("WS wakeup paused: agent credentials rejected.")
                    return@launch
                }
                is SessionResult.Unavailable -> {
                    scheduleReconnect()
                    return@launch
                }
            }

            val request = Request.Builder()
                .url(wsUrl)
                .header("Authorization", "Bearer $token")
                .build()

            activeSocket = okHttpClient.newWebSocket(request, object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    isConnected = true
                    reconnectAttempt = 0
                    onLog("✓ Realtime WebSocket wakeup connected.")
                    // Immediately check pending jobs on connect/reconnect
                    onWakeup(null)
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    try {
                        val json = JSONObject(text)
                        val kind = json.optString("kind")
                        if (kind == "event") {
                            val data = json.optJSONObject("data") ?: return
                            if (data.optString("type") == "print_job.available") {
                                val payload = data.optJSONObject("payload")
                                val jobType = payload?.optString("jobType", "") ?: ""
                                val roleHint = when {
                                    jobType == "RECEIPT" -> "COUNTER_RECEIPT"
                                    jobType == "KOT" || jobType == "KOT_CANCELLATION" -> "KITCHEN_KOT"
                                    else -> null
                                }
                                onWakeup(roleHint)
                            }
                        } else if (kind == "resync_required") {
                            onWakeup(null)
                        }
                    } catch (_: Exception) {
                        // Ignore malformed frames
                    }
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    isConnected = false
                    webSocket.close(1000, null)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    isConnected = false
                    if (activeSocket === webSocket) activeSocket = null
                    if (started && code != 4001) {
                        scheduleReconnect()
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    isConnected = false
                    if (activeSocket === webSocket) activeSocket = null
                    val httpCode = response?.code ?: 0
                    if (started && httpCode != 401 && httpCode != 403 && httpCode != 503) {
                        scheduleReconnect()
                    } else if (httpCode == 503) {
                        // Backend WS disabled; retry slowly (60s) while 1.5s fallback polling runs
                        scheduleReconnect(fixedDelayMs = 60_000L)
                    }
                }
            })
        }
    }

    private fun scheduleReconnect(fixedDelayMs: Long? = null) {
        if (!started || reconnectJob?.isActive == true) return
        reconnectAttempt += 1
        val delayMs = fixedDelayMs ?: run {
            val exp = min(30_000L, 1000L shl min(reconnectAttempt - 1, 5))
            exp + Random.nextLong(0L, 500L)
        }
        reconnectJob = scope.launch {
            delay(delayMs)
            if (isActive && started) {
                connect()
            }
        }
    }
}
