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
        if (mode == "CLOUD_PRIMARY" || mode == "CLOUD_ONLY") {
            throw GatewaySecurityException(
                "CLOUD_AUTHORITY_ACTIVE",
                409,
                "Cloud server is the active primary writer ($mode). Perform operational writes on Railway or trigger controlled failover."
            )
        }
        if (mode == "RECOVERY_REQUIRED") {
            throw GatewaySecurityException(
                "RECOVERY_REQUIRED",
                409,
                "Gateway is in RECOVERY_REQUIRED state. Reconcile before accepting operational writes."
            )
        }
        if (mode != "HYBRID_ACTIVE" && mode != "LOCAL_FAILOVER") {
            throw GatewaySecurityException("GATEWAY_NOT_ACTIVE", 409, "Gateway authority is $mode (expected LOCAL_FAILOVER or HYBRID_ACTIVE).")
        }
        return GatewayContextInfo(
            gatewayId = row["gateway_id"] as String,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String,
            gatewaySeries = row["gateway_series"] as String,
            authorityGeneration = (row["authority_generation"] as Number).toLong()
        )
    }

    data class LeaseFailoverCheck(
        val allowed: Boolean,
        val reason: String,
        val remainingWaitSeconds: Long = 0L
    )

    fun evaluateLeaseFailover(
        driver: GatewaySqlDriver,
        nowMs: Long = System.currentTimeMillis(),
        lastUncertainHeartbeatSentMs: Long = 0L,
        failoverLeaseSeconds: Long = 180L
    ): LeaseFailoverCheck {
        val row = driver.query(
            "SELECT authority_mode, failover_lease_enabled, cloud_writer_lease_until, clock_offset_ms FROM gateway_state WHERE id = 1"
        ).firstOrNull() ?: return LeaseFailoverCheck(false, "GATEWAY_NOT_PROVISIONED")

        val mode = (row["authority_mode"] as? String) ?: "CLOUD_ONLY"
        if (mode == "LOCAL_FAILOVER" || mode == "HYBRID_ACTIVE") {
            return LeaseFailoverCheck(true, "ALREADY_LOCAL_WRITER", 0L)
        }
        if (mode != "CLOUD_PRIMARY") {
            return LeaseFailoverCheck(false, "INVALID_MODE_$mode")
        }
        val leaseEnabled = ((row["failover_lease_enabled"] as? Number)?.toInt() ?: 0) != 0
        if (!leaseEnabled) {
            return LeaseFailoverCheck(false, "FAILOVER_LEASE_DISABLED")
        }
        val leaseUntilStr = (row["cloud_writer_lease_until"] as? String)?.trim().orEmpty()
        if (leaseUntilStr.isBlank()) {
            return LeaseFailoverCheck(false, "NO_CLOUD_LEASE_RECORDED")
        }
        val leaseUntilMs = runCatching { Instant.parse(leaseUntilStr).toEpochMilli() }.getOrNull()
            ?: return LeaseFailoverCheck(false, "INVALID_LEASE_TIMESTAMP")
        val clockOffsetMs = (row["clock_offset_ms"] as? Number)?.toLong() ?: 0L
        val adjustedNowMs = nowMs + clockOffsetMs
        // If a heartbeat response was lost in flight, the cloud may have extended its lease
        // up to (lastUncertainHeartbeatSentMs + clockOffsetMs + failoverLeaseSeconds * 1000).
        val uncertainFloorMs = if (lastUncertainHeartbeatSentMs > 0L) {
            lastUncertainHeartbeatSentMs + clockOffsetMs + (failoverLeaseSeconds * 1000L)
        } else 0L
        val effectiveLeaseExpiryMs = maxOf(leaseUntilMs, uncertainFloorMs)
        val safeTargetMs = effectiveLeaseExpiryMs + 5_000L
        return if (adjustedNowMs > safeTargetMs) {
            LeaseFailoverCheck(true, "LEASE_EXPIRED", 0L)
        } else {
            val remSec = ((safeTargetMs - adjustedNowMs + 999L) / 1000L).coerceAtLeast(1L)
            val reason = if (uncertainFloorMs > leaseUntilMs) {
                "UNCERTAIN_HEARTBEAT_LEASE_FLOOR_ACTIVE"
            } else {
                "CLOUD_LEASE_STILL_ACTIVE"
            }
            LeaseFailoverCheck(false, reason, remSec)
        }
    }

    /**
     * Checks whether the pre-authorized cloud writer lease has expired according to
     * clock-offset-adjusted time plus a 5-second safety buffer.
     */
    fun canActivateLeaseFailover(
        driver: GatewaySqlDriver,
        nowMs: Long = System.currentTimeMillis(),
        lastUncertainHeartbeatSentMs: Long = 0L,
        failoverLeaseSeconds: Long = 180L
    ): Pair<Boolean, String> {
        val check = evaluateLeaseFailover(driver, nowMs, lastUncertainHeartbeatSentMs, failoverLeaseSeconds)
        return check.allowed to check.reason
    }

    /**
     * Atomically transitions local SQLite from CLOUD_PRIMARY to LOCAL_FAILOVER
     * only when the cloud writer lease is provably expired.
     */
    fun activateLocalFailoverIfLeaseExpired(
        driver: GatewaySqlDriver,
        nowMs: Long = System.currentTimeMillis(),
        lastUncertainHeartbeatSentMs: Long = 0L,
        failoverLeaseSeconds: Long = 180L
    ): Pair<Boolean, String> {
        return driver.inImmediateTransaction {
            val (allowed, reason) = canActivateLeaseFailover(driver, nowMs, lastUncertainHeartbeatSentMs, failoverLeaseSeconds)
            if (!allowed) return@inImmediateTransaction false to reason
            val row = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1").firstOrNull()
            val mode = row?.get("authority_mode") as? String
            if (mode == "CLOUD_PRIMARY") {
                driver.exec(
                    "UPDATE gateway_state SET authority_mode = 'LOCAL_FAILOVER', updated_at = ? WHERE id = 1",
                    arrayOf(Instant.now().toString())
                )
            }
            true to reason
        }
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
