package com.eightitcafe.printagent.gateway

import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

data class GatewayContextInfo(
    val gatewayId: String,
    val companyId: String,
    val outletId: String,
    val gatewaySeries: String,
    val authorityGeneration: Long
)

/**
 * Shared transactional helpers for authority verification, idempotency,
 * audit logging, and atomic sync_outbox insertion across all Phase C engines.
 */
object AndroidPosSupport {

    fun requireGatewayAuthority(driver: GatewaySqlDriver, companyId: String): GatewayContextInfo {
        val rows = driver.query(
            "SELECT gateway_id, company_id, outlet_id, gateway_series, authority_generation, authority_mode FROM gateway_state WHERE id = 1"
        )
        if (rows.isEmpty()) {
            throw GatewaySecurityException("GATEWAY_NOT_PROVISIONED", 503, "Local gateway is not provisioned.")
        }
        val row = rows[0]
        if ((row["company_id"] as String) != companyId) {
            throw GatewaySecurityException("TENANT_MISMATCH", 403, "Company mismatch for local gateway.")
        }
        val mode = row["authority_mode"] as String
        if (mode != "HYBRID_ACTIVE") {
            throw GatewaySecurityException("GATEWAY_NOT_ACTIVE", 409, "Gateway authority is $mode (expected HYBRID_ACTIVE).")
        }
        return GatewayContextInfo(
            gatewayId = row["gateway_id"] as String,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String,
            gatewaySeries = row["gateway_series"] as String,
            authorityGeneration = (row["authority_generation"] as Number).toLong()
        )
    }

    fun requireRole(user: GatewayAuthUser, allowedRoles: Set<String>) {
        if (user.roleCode !in allowedRoles) {
            throw GatewaySecurityException("FORBIDDEN", 403, "Role ${user.roleCode} is not permitted for this operation.")
        }
    }

    fun findIdempotencyResponse(driver: GatewaySqlDriver, companyId: String, idemKey: String?): Pair<Int, String>? {
        if (idemKey.isNullOrBlank()) return null
        val rows = driver.query(
            "SELECT response_status, response_body FROM idempotency_keys WHERE company_id = ? AND idem_key = ?",
            arrayOf(companyId, idemKey)
        )
        if (rows.isEmpty()) return null
        return ((rows[0]["response_status"] as Number).toInt()) to (rows[0]["response_body"] as String)
    }

    fun saveIdempotencyResponse(
        driver: GatewaySqlDriver,
        companyId: String,
        idemKey: String?,
        requestPath: String,
        status: Int,
        body: String
    ) {
        if (idemKey.isNullOrBlank()) return
        driver.exec(
            """
            INSERT OR IGNORE INTO idempotency_keys (company_id, idem_key, request_path, response_status, response_body, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """.trimIndent(),
            arrayOf(companyId, idemKey, requestPath, status, body, Instant.now().toString())
        )
    }

    @Volatile
    var onOutboxEnqueued: (() -> Unit)? = null

    fun enqueueOutbox(
        driver: GatewaySqlDriver,
        ctx: GatewayContextInfo,
        aggregateType: String,
        aggregateId: String,
        operationType: String,
        payload: JSONObject
    ): String {
        val opId = UUID.randomUUID().toString()
        val payloadJson = payload.toString()
        val sha = sha256Hex(payloadJson.toByteArray(StandardCharsets.UTF_8))
        driver.exec(
            """
            INSERT INTO sync_outbox (
                operation_id, gateway_id, company_id, outlet_id, authority_generation,
                aggregate_type, aggregate_id, operation_type, payload_json, payload_sha256,
                status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
            """.trimIndent(),
            arrayOf(
                opId, ctx.gatewayId, ctx.companyId, ctx.outletId, ctx.authorityGeneration,
                aggregateType, aggregateId, operationType, payloadJson, sha, Instant.now().toString()
            )
        )
        try { onOutboxEnqueued?.invoke() } catch (_: Throwable) {}
        return opId
    }

    fun recordAudit(
        driver: GatewaySqlDriver,
        companyId: String,
        userId: String?,
        action: String,
        entityType: String,
        entityId: String?,
        newValues: JSONObject? = null
    ) {
        driver.exec(
            """
            INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, new_values_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """.trimIndent(),
            arrayOf(
                UUID.randomUUID().toString(),
                companyId,
                userId,
                action,
                entityType,
                entityId,
                newValues?.toString(),
                Instant.now().toString()
            )
        )
    }

    fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    fun formatPaise(paise: Long): String {
        val neg = paise < 0
        val abs = if (neg) -paise else paise
        val rs = abs / 100
        val p = abs % 100
        return "${if (neg) "-" else ""}$rs.${p.toString().padStart(2, '0')}"
    }

    fun recordExecutedAdminCommandInTx(
        driver: GatewaySqlDriver,
        commandId: String?,
        commandType: String,
        status: String,
        resultJson: String? = null,
        errorMessage: String? = null
    ) {
        if (commandId.isNullOrBlank()) return
        driver.exec(
            """
            INSERT OR IGNORE INTO executed_admin_commands (
                command_id, command_type, status, result_json, error_message, executed_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """.trimIndent(),
            arrayOf(commandId, commandType, status, resultJson, errorMessage, Instant.now().toString())
        )
    }
}
