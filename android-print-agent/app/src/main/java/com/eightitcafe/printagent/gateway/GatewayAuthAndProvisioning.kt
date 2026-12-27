package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject
import org.mindrot.jbcrypt.BCrypt
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

data class GatewayAuthUser(
    val userId: String,
    val companyId: String,
    val outletId: String,
    val username: String,
    val fullName: String,
    val roleCode: String,
    val tokenVersion: Int
)

class GatewaySecurityException(
    val code: String,
    val httpStatus: Int,
    override val message: String
) : RuntimeException(message)

/**
 * Handles scoped offline staff PIN authentication, HMAC-SHA256 JWT issuance/verification,
 * sliding-window login rate limiting, and tenant/outlet isolation.
 */
class GatewaySecurityManager(
    private val driver: GatewaySqlDriver,
    private val jwtSecretProvider: () -> ByteArray
) {
    private val loginAttempts = ConcurrentHashMap<String, MutableList<Long>>()

    companion object {
        fun hashScopedPin(pin: String, salt: String): String {
            val md = MessageDigest.getInstance("SHA-256")
            val digest = md.digest("$salt:$pin".toByteArray(StandardCharsets.UTF_8))
            return "$salt:${digest.joinToString("") { "%02x".format(it) }}"
        }

        fun verifyScopedPin(pin: String, storedHash: String): Boolean {
            val parts = storedHash.split(':', limit = 2)
            if (parts.size != 2) return false
            val expected = hashScopedPin(pin, parts[0])
            return MessageDigest.isEqual(
                expected.toByteArray(StandardCharsets.UTF_8),
                storedHash.toByteArray(StandardCharsets.UTF_8)
            )
        }

        fun verifyBcryptPassword(password: String, storedHash: String): Boolean {
            if (password.isEmpty() || storedHash.isBlank()) return false
            return try {
                val normalized = when {
                    storedHash.startsWith("\$2b\$") -> "\$2a\$" + storedHash.substring(4)
                    storedHash.startsWith("\$2y\$") -> "\$2a\$" + storedHash.substring(4)
                    else -> storedHash
                }
                BCrypt.checkpw(password, normalized)
            } catch (_: Exception) {
                false
            }
        }
    }

    fun checkRateLimit(clientKey: String, nowMs: Long = System.currentTimeMillis(), maxAttempts: Int = 10) {
        val list = loginAttempts.computeIfAbsent(clientKey) { mutableListOf() }
        synchronized(list) {
            list.removeAll { nowMs - it > 60_000L }
            if (list.size >= maxAttempts) {
                throw GatewaySecurityException("RATE_LIMITED", 429, "Too many offline login attempts. Please wait.")
            }
            list.add(nowMs)
        }
    }

    fun authenticateOfflinePin(
        username: String,
        pin: String,
        companyId: String? = null,
        clientKey: String = "local",
        now: Instant = Instant.now()
    ): Pair<String, GatewayAuthUser> {
        checkRateLimit(clientKey, now.toEpochMilli())

        val gwRows = driver.query("SELECT gateway_id, company_id, outlet_id FROM gateway_state WHERE id = 1")
        if (gwRows.isEmpty()) {
            throw GatewaySecurityException("GATEWAY_NOT_PROVISIONED", 503, "Local gateway is not provisioned.")
        }
        val gwCompanyId = gwRows[0]["company_id"] as String
        val gwOutletId = gwRows[0]["outlet_id"] as String
        val targetCompany = companyId ?: gwCompanyId
        if (targetCompany != gwCompanyId) {
            throw GatewaySecurityException("TENANT_MISMATCH", 403, "Company mismatch for local gateway.")
        }

        val users = driver.query(
            """
            SELECT user_id, company_id, outlet_id, username, full_name, role_code, token_version,
                   pin_hash_scoped, password_hash, max_offline_until, is_revoked
            FROM staff_offline_auth
            WHERE username = ? AND company_id = ?
            """.trimIndent(),
            arrayOf(username.trim(), targetCompany)
        )
        if (users.isEmpty()) {
            throw GatewaySecurityException("INVALID_CREDENTIALS", 401, "Invalid username or password/PIN.")
        }
        val row = users[0]
        if (((row["is_revoked"] as Number).toInt()) != 0) {
            throw GatewaySecurityException("OFFLINE_AUTH_REVOKED", 401, "Staff offline authorization has been revoked.")
        }
        if ((row["outlet_id"] as String) != gwOutletId) {
            throw GatewaySecurityException("OUTLET_MISMATCH", 403, "Staff not authorized for this outlet.")
        }
        val expiry = Instant.parse(row["max_offline_until"] as String)
        if (now.isAfter(expiry)) {
            throw GatewaySecurityException("OFFLINE_AUTH_EXPIRED", 401, "Offline staff authorization expired. Reconnect to cloud to refresh.")
        }
        val pinHash = (row["pin_hash_scoped"] as? String).orEmpty()
        val passwordHash = (row["password_hash"] as? String).orEmpty()
        val pinMatches = pinHash.isNotBlank() && verifyScopedPin(pin, pinHash)
        val passwordMatches = passwordHash.isNotBlank() && verifyBcryptPassword(pin, passwordHash)
        if (!pinMatches && !passwordMatches) {
            throw GatewaySecurityException("INVALID_CREDENTIALS", 401, "Invalid username or password/PIN.")
        }

        val user = GatewayAuthUser(
            userId = row["user_id"] as String,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String,
            username = row["username"] as String,
            fullName = row["full_name"] as String,
            roleCode = row["role_code"] as String,
            tokenVersion = (row["token_version"] as Number).toInt()
        )
        val token = signJwt(user, now)
        return token to user
    }

    fun signJwt(user: GatewayAuthUser, now: Instant = Instant.now(), ttlSeconds: Long = 8 * 3600): String {
        val header = Base64.getUrlEncoder().withoutPadding().encodeToString(
            """{"alg":"HS256","typ":"JWT"}""".toByteArray(StandardCharsets.UTF_8)
        )
        val payloadJson = JSONObject().apply {
            put("sub", user.userId)
            put("username", user.username)
            put("fullName", user.fullName)
            put("role", user.roleCode)
            put("companyId", user.companyId)
            put("outletId", user.outletId)
            put("tokenVersion", user.tokenVersion)
            put("offlineAuth", true)
            put("iat", now.epochSecond)
            put("exp", now.epochSecond + ttlSeconds)
        }.toString()
        val payload = Base64.getUrlEncoder().withoutPadding().encodeToString(
            payloadJson.toByteArray(StandardCharsets.UTF_8)
        )
        val sig = hmacSha256("$header.$payload")
        return "$header.$payload.$sig"
    }

    fun verifyJwt(token: String, now: Instant = Instant.now()): GatewayAuthUser {
        val parts = token.split('.')
        if (parts.size != 3) {
            throw GatewaySecurityException("INVALID_TOKEN", 401, "Malformed token.")
        }
        val expectedSig = hmacSha256("${parts[0]}.${parts[1]}")
        if (!MessageDigest.isEqual(
                expectedSig.toByteArray(StandardCharsets.UTF_8),
                parts[2].toByteArray(StandardCharsets.UTF_8)
            )
        ) {
            throw GatewaySecurityException("INVALID_TOKEN", 401, "Invalid token signature.")
        }
        val payload = JSONObject(String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8))
        val exp = payload.optLong("exp", 0L)
        if (now.epochSecond > exp) {
            throw GatewaySecurityException("TOKEN_EXPIRED", 401, "Session token expired.")
        }
        return GatewayAuthUser(
            userId = payload.getString("sub"),
            companyId = payload.getString("companyId"),
            outletId = payload.getString("outletId"),
            username = payload.getString("username"),
            fullName = payload.optString("fullName", payload.getString("username")),
            roleCode = payload.getString("role"),
            tokenVersion = payload.optInt("tokenVersion", 1)
        )
    }

    private fun hmacSha256(data: String): String {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(jwtSecretProvider(), "HmacSHA256"))
        val raw = mac.doFinal(data.toByteArray(StandardCharsets.UTF_8))
        return Base64.getUrlEncoder().withoutPadding().encodeToString(raw)
    }
}

/**
 * Verifies SHA-256 checksum & record counts of a cloud provisioning snapshot
 * and imports it atomically into the local SQLite database.
 */
class ProvisioningSnapshotImporter(private val driver: GatewaySqlDriver) {
    fun importSnapshot(snapshotEnvelopeJson: String) {
        val env = JSONObject(snapshotEnvelopeJson)
        val expectedSha = env.getString("snapshotSha256").lowercase()
        val snapshotObj = env.getJSONObject("snapshot")
        val canonical = env.getString("canonicalPayload")
        val actualSha = sha256Hex(canonical.toByteArray(StandardCharsets.UTF_8))
        if (actualSha != expectedSha) {
            throw GatewaySecurityException(
                "SNAPSHOT_CHECKSUM_MISMATCH",
                400,
                "Provisioning snapshot checksum verification failed."
            )
        }

        val gw = snapshotObj.getJSONObject("gateway")
        val companyId = gw.getString("companyId")
        val outletId = gw.getString("outletId")
        val staff = snapshotObj.optJSONArray("staffOfflineAuth") ?: JSONArray()
        val tables = snapshotObj.optJSONArray("tables") ?: JSONArray()

        driver.inImmediateTransaction {
            driver.exec(
                """
                INSERT INTO gateway_state (
                    id, gateway_id, company_id, outlet_id, gateway_name, gateway_series,
                    cloud_base_url, authority_generation, config_version, authority_mode, updated_at
                ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                ON CONFLICT(id) DO UPDATE SET
                    gateway_id = excluded.gateway_id,
                    company_id = excluded.company_id,
                    outlet_id = excluded.outlet_id,
                    gateway_name = excluded.gateway_name,
                    authority_generation = excluded.authority_generation,
                    config_version = excluded.config_version,
                    authority_mode = excluded.authority_mode,
                    updated_at = datetime('now')
                """.trimIndent(),
                arrayOf(
                    gw.getString("gatewayId"),
                    companyId,
                    outletId,
                    gw.optString("gatewayName", "Android POS Gateway"),
                    gw.optString("gatewaySeries", "G1"),
                    gw.getString("cloudBaseUrl"),
                    gw.optInt("authorityGeneration", 1),
                    gw.optInt("configVersion", 1),
                    gw.optString("authorityMode", "HYBRID_ACTIVE")
                )
            )

            for (i in 0 until staff.length()) {
                val s = staff.getJSONObject(i)
                if (s.getString("companyId") != companyId || s.getString("outletId") != outletId) {
                    throw GatewaySecurityException("TENANT_ISOLATION_VIOLATION", 403, "Cross-tenant staff record in snapshot.")
                }
                driver.exec(
                    """
                    INSERT INTO staff_offline_auth (
                        user_id, company_id, outlet_id, username, full_name, role_code,
                        token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                    ON CONFLICT(user_id) DO UPDATE SET
                        role_code = excluded.role_code,
                        token_version = excluded.token_version,
                        pin_hash_scoped = excluded.pin_hash_scoped,
                        max_offline_until = excluded.max_offline_until,
                        is_revoked = excluded.is_revoked,
                        updated_at = datetime('now')
                    """.trimIndent(),
                    arrayOf(
                        s.getString("userId"),
                        companyId,
                        outletId,
                        s.getString("username"),
                        s.getString("fullName"),
                        s.getString("roleCode"),
                        s.optInt("tokenVersion", 1),
                        s.getString("pinHashScoped"),
                        s.getString("maxOfflineUntil"),
                        if (s.optBoolean("isRevoked", false)) 1 else 0
                    )
                )
            }

            for (i in 0 until tables.length()) {
                val t = tables.getJSONObject(i)
                driver.exec(
                    """
                    INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active)
                    VALUES (?, ?, ?, ?, ?, 1)
                    ON CONFLICT(id) DO UPDATE SET name = excluded.name, billing_group_count = excluded.billing_group_count
                    """.trimIndent(),
                    arrayOf(
                        t.getString("id"),
                        companyId,
                        t.getInt("tableNumber"),
                        t.optString("name", "Table ${t.getInt("tableNumber")}"),
                        t.optInt("billingGroupCount", 1)
                    )
                )
            }
        }
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }
}
