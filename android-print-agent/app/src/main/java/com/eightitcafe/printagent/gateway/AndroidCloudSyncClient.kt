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
        return resp.optJSONObject("data")?.optJSONArray("commands") ?: JSONArray()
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
