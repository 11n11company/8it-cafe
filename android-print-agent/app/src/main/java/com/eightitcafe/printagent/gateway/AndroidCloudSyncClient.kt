package com.eightitcafe.printagent.gateway

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class GatewayCloudCredentials(
    val cloudBaseUrl: String,
    val gatewayId: String,
    val credential: String,
    val companyId: String,
    val outletId: String
)

class CloudSyncHttpException(
    val statusCode: Int,
    val errorCode: String,
    override val message: String
) : RuntimeException(message)

/**
 * HTTP client for the existing Railway / Node.js Hybrid Sync & Provisioning APIs.
 * Enforces explicit timeouts and never uses silent fallback domains.
 */
class AndroidCloudSyncClient(
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(20, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()
) {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    fun checkHealth(cloudBaseUrl: String): Boolean {
        val base = cloudBaseUrl.trimEnd('/')
        val req = Request.Builder().url("$base/api/v1/health").get().build()
        return try {
            httpClient.newCall(req).execute().use { it.isSuccessful }
        } catch (_: Exception) {
            false
        }
    }

    fun adminLogin(cloudBaseUrl: String, username: String, password: String): JSONObject {
        val body = JSONObject().apply {
            put("username", username)
            put("password", password)
        }
        return postJson("${cloudBaseUrl.trimEnd('/')}/api/v1/auth/login", body)
    }

    fun listAdminOutlets(cloudBaseUrl: String, adminJwt: String): JSONObject {
        return getJson("${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets", bearer = adminJwt)
    }

    fun createEnrollmentToken(
        cloudBaseUrl: String,
        adminJwt: String,
        outletId: String,
        gatewayName: String
    ): JSONObject {
        val body = JSONObject().apply {
            put("gatewayName", gatewayName)
            put("gatewayType", "ANDROID_GATEWAY")
        }
        return postJson(
            "${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/enrollments",
            body,
            bearer = adminJwt
        )
    }

    fun activateOutletHybrid(cloudBaseUrl: String, adminJwt: String, outletId: String): JSONObject {
        return postJson(
            "${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/activate",
            JSONObject(),
            bearer = adminJwt
        )
    }

    fun enrollGateway(
        cloudBaseUrl: String,
        enrollmentToken: String,
        gatewayName: String,
        deviceFingerprint: String,
        companyId: String? = null,
        outletId: String? = null
    ): JSONObject {
        val body = JSONObject().apply {
            put("enrollmentToken", enrollmentToken)
            put("gatewayName", gatewayName)
            put("gatewayType", "ANDROID_GATEWAY")
            put("deviceIdentity", deviceFingerprint)
            put("deviceFingerprint", deviceFingerprint)
            if (!companyId.isNullOrBlank()) put("companyId", companyId)
            if (!outletId.isNullOrBlank()) put("outletId", outletId)
        }
        return postJson("${cloudBaseUrl.trimEnd('/')}/api/v1/sync/enroll", body)
    }

    fun fetchProvisioningSnapshot(creds: GatewayCloudCredentials): JSONObject {
        return getGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/provision", creds)
    }

    fun heartbeat(creds: GatewayCloudCredentials): JSONObject {
        val body = JSONObject().apply {
            val tlsUrl = GatewayForegroundService.activeTlsUrl
            if (tlsUrl.isNotBlank()) put("lanBaseUrl", tlsUrl)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/heartbeat", body, creds)
    }

    fun pushOutboxBatch(
        creds: GatewayCloudCredentials,
        authorityGeneration: Long,
        operations: JSONArray
    ): JSONObject {
        val body = JSONObject().apply {
            put("authorityGeneration", authorityGeneration)
            put("protocolVersion", 1)
            put("operations", operations)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/push", body, creds)
    }

    fun pullConfigUpdates(creds: GatewayCloudCredentials, sinceConfigVersion: Long): JSONObject {
        return getGatewayJson(
            "${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/pull?since_version=$sinceConfigVersion",
            creds
        )
    }

    fun fetchReplicaDelta(creds: GatewayCloudCredentials, sinceSeq: Long, limit: Int = 100): JSONObject {
        return getGatewayJson(
            "${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/replica-delta?since_seq=$sinceSeq&limit=$limit",
            creds
        )
    }

    fun ackReplicaDelta(creds: GatewayCloudCredentials, lastAppliedSeq: Long): JSONObject {
        val body = JSONObject().apply {
            put("lastAppliedSeq", lastAppliedSeq)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/replica-ack", body, creds)
    }

    fun requestLocalFailover(cloudBaseUrl: String, adminJwt: String, outletId: String, reason: String = "MANUAL_FAILOVER"): JSONObject {
        val body = JSONObject().apply { put("reason", reason) }
        return postJson("${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/failover-local", body, bearer = adminJwt)
    }

    fun requestRestoreCloud(cloudBaseUrl: String, adminJwt: String, outletId: String): JSONObject {
        return postJson("${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/restore-cloud", JSONObject(), bearer = adminJwt)
    }

    fun restoreCloudPrimaryViaGateway(creds: GatewayCloudCredentials, pendingOutboxCount: Int = 0): JSONObject {
        val body = JSONObject().apply {
            put("pendingOutboxCount", pendingOutboxCount)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/restore-cloud", body, creds)
    }

    fun failoverLocalViaGateway(creds: GatewayCloudCredentials, reason: String = "MANUAL_LOCAL_HANDOVER"): JSONObject {
        val body = JSONObject().apply {
            put("reason", reason)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/failover-local", body, creds)
    }

    fun uploadAttachment(
        creds: GatewayCloudCredentials,
        expenseId: String,
        fileSha256: String,
        mimeType: String,
        fileSizeBytes: Long,
        objectKey: String,
        originalName: String?,
        contentBase64: String
    ): JSONObject {
        val body = JSONObject().apply {
            put("expenseId", expenseId)
            put("fileSha256", fileSha256)
            put("mimeType", mimeType)
            put("fileSizeBytes", fileSizeBytes)
            put("objectKey", objectKey)
            if (originalName != null) put("originalName", originalName)
            put("contentBase64", contentBase64)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/attachments", body, creds)
    }

    fun fetchCloudReconciliation(cloudBaseUrl: String, adminJwt: String, outletId: String): JSONObject {
        return getJson("${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/reconciliation", bearer = adminJwt)
    }

    fun rotateGatewayCredential(cloudBaseUrl: String, adminJwt: String, outletId: String, gatewayId: String): JSONObject {
        return postJson(
            "${cloudBaseUrl.trimEnd('/')}/api/v1/hybrid/outlets/$outletId/gateways/$gatewayId/rotate",
            JSONObject(),
            bearer = adminJwt
        )
    }

    fun fetchPendingAdminCommands(creds: GatewayCloudCredentials): JSONArray {
        val resp = getGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/commands", creds)
        return resp.optJSONArray("commands")
            ?: resp.optJSONObject("data")?.optJSONArray("commands")
            ?: JSONArray()
    }

    fun ackAdminCommand(
        creds: GatewayCloudCredentials,
        commandId: String,
        status: String,
        result: JSONObject? = null,
        errorMessage: String? = null
    ): JSONObject {
        val body = JSONObject().apply {
            put("status", status)
            if (result != null) put("result", result)
            if (!errorMessage.isNullOrBlank()) put("errorMessage", errorMessage)
        }
        return postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/commands/$commandId/ack", body, creds)
    }

    private fun getJson(url: String, bearer: String? = null): JSONObject {
        val req = Request.Builder().url(url).get().apply {
            if (!bearer.isNullOrBlank()) header("Authorization", "Bearer $bearer")
        }.build()
        return executeAndParse(req)
    }

    private fun postJson(url: String, body: JSONObject, bearer: String? = null): JSONObject {
        val req = Request.Builder().url(url).post(body.toString().toRequestBody(jsonMedia)).apply {
            if (!bearer.isNullOrBlank()) header("Authorization", "Bearer $bearer")
        }.build()
        return executeAndParse(req)
    }

    private fun getGatewayJson(url: String, creds: GatewayCloudCredentials): JSONObject {
        val req = Request.Builder().url(url).get()
            .header("Authorization", "Bearer ${creds.credential}")
            .header("X-Gateway-Id", creds.gatewayId)
            .header("X-Company-Id", creds.companyId)
            .header("X-Outlet-Id", creds.outletId)
            .build()
        return executeAndParse(req)
    }

    fun fetchGatewayWsTicket(creds: GatewayCloudCredentials): String {
        val resp = postGatewayJson("${creds.cloudBaseUrl.trimEnd('/')}/api/v1/sync/ws-ticket", JSONObject(), creds)
        return resp.getString("ticket")
    }

    fun openCloudWebSocket(
        creds: GatewayCloudCredentials,
        ticket: String,
        onEvent: (eventType: String, payload: JSONObject) -> Unit,
        onOpen: () -> Unit,
        onClosedOrFailed: (Throwable?) -> Unit
    ): okhttp3.WebSocket {
        val wsBase = creds.cloudBaseUrl.trimEnd('/')
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://")
        val req = Request.Builder()
            .url("$wsBase/ws?ticket=${java.net.URLEncoder.encode(ticket, "UTF-8")}")
            .build()
        val wsClient = httpClient.newBuilder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(30, TimeUnit.SECONDS)
            .build()
        return wsClient.newWebSocket(req, object : okhttp3.WebSocketListener() {
            override fun onOpen(webSocket: okhttp3.WebSocket, response: okhttp3.Response) {
                onOpen()
            }

            override fun onMessage(webSocket: okhttp3.WebSocket, text: String) {
                runCatching {
                    val obj = JSONObject(text)
                    val kind = obj.optString("kind", "")
                    if (kind == "event") {
                        val data = obj.optJSONObject("data") ?: JSONObject()
                        val type = data.optString("type", "")
                        if (type.isNotBlank()) onEvent(type, data)
                    } else if (kind == "resync_required") {
                        onEvent("realtime.resync", JSONObject())
                    }
                }
            }

            override fun onClosing(webSocket: okhttp3.WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                onClosedOrFailed(null)
            }

            override fun onClosed(webSocket: okhttp3.WebSocket, code: Int, reason: String) {
                onClosedOrFailed(null)
            }

            override fun onFailure(webSocket: okhttp3.WebSocket, t: Throwable, response: okhttp3.Response?) {
                onClosedOrFailed(t)
            }
        })
    }

    private fun postGatewayJson(url: String, body: JSONObject, creds: GatewayCloudCredentials): JSONObject {
        val req = Request.Builder().url(url).post(body.toString().toRequestBody(jsonMedia))
            .header("Authorization", "Bearer ${creds.credential}")
            .header("X-Gateway-Id", creds.gatewayId)
            .header("X-Company-Id", creds.companyId)
            .header("X-Outlet-Id", creds.outletId)
            .build()
        return executeAndParse(req)
    }

    private fun executeAndParse(req: Request): JSONObject {
        httpClient.newCall(req).execute().use { resp ->
            val raw = resp.body?.string() ?: "{}"
            val parsed = try {
                JSONObject(raw)
            } catch (_: Exception) {
                throw CloudSyncHttpException(resp.code, "INVALID_JSON", "Non-JSON response (${resp.code})")
            }
            if (!resp.isSuccessful || !parsed.optBoolean("success", true)) {
                val err = parsed.optJSONObject("error")
                val code = err?.optString("code", "HTTP_${resp.code}") ?: "HTTP_${resp.code}"
                val msg = err?.optString("message", raw) ?: raw
                throw CloudSyncHttpException(resp.code, code, msg)
            }
            return parsed.optJSONObject("data") ?: parsed
        }
    }
}
