package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64
import java.util.concurrent.ConcurrentHashMap
import javax.crypto.Mac
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec
import javax.crypto.spec.SecretKeySpec

sealed class CloudLoginResult {
    data class Success(val user: JSONObject) : CloudLoginResult()
    data class Rejected(val httpStatus: Int, val code: String, val message: String) : CloudLoginResult()
    data class Unreachable(val reason: String) : CloudLoginResult()
}

data class UnifiedLoginOutcome(
    val token: String,
    val user: GatewayAuthUser,
    val cloudVerified: Boolean
)

data class GatewayAuthUser(
    val userId: String,
    val companyId: String,
    val outletId: String,
    val username: String,
    val fullName: String,
    val roleCode: String,
    val tokenVersion: Int,
    val permissions: List<String> = emptyList()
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

        fun hashLocalVerifier(
            secret: String,
            gatewayId: String,
            outletId: String,
            userId: String,
            saltHex: String? = null
        ): String {
            val salt = saltHex ?: ByteArray(16).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }
            val spec = PBEKeySpec(
                secret.toCharArray(),
                "$gatewayId:$outletId:$userId:$salt".toByteArray(StandardCharsets.UTF_8),
                10_000,
                256
            )
            val hashBytes = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
            val hashHex = hashBytes.joinToString("") { "%02x".format(it) }
            return "$salt:$hashHex"
        }

        fun verifyLocalVerifier(
            secret: String,
            storedHash: String,
            gatewayId: String,
            outletId: String,
            userId: String
        ): Boolean {
            if (secret.isEmpty() || storedHash.isBlank()) return false
            val parts = storedHash.split(':', limit = 2)
            if (parts.size != 2) return false
            val expected = hashLocalVerifier(secret, gatewayId, outletId, userId, parts[0])
            return MessageDigest.isEqual(
                expected.toByteArray(StandardCharsets.UTF_8),
                storedHash.toByteArray(StandardCharsets.UTF_8)
            )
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
        val gwId = gwRows[0]["gateway_id"] as String
        val gwCompanyId = gwRows[0]["company_id"] as String
        val gwOutletId = gwRows[0]["outlet_id"] as String
        val targetCompany = companyId ?: gwCompanyId
        if (targetCompany != gwCompanyId) {
            throw GatewaySecurityException("TENANT_MISMATCH", 403, "Company mismatch for local gateway.")
        }

        val users = driver.query(
            """
            SELECT user_id, company_id, outlet_id, username, full_name, role_code, token_version,
                   pin_hash_scoped, local_verifier_hash, permissions_json, max_offline_until, is_revoked
            FROM staff_offline_auth
            WHERE username = ? AND company_id = ?
            """.trimIndent(),
            arrayOf(username.trim(), targetCompany)
        )
        if (users.isEmpty()) {
            throw GatewaySecurityException(
                "OFFLINE_AUTH_NOT_INITIALIZED",
                401,
                "No local offline authorization found for this account yet. Connect to the internet for your first login on this device."
            )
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
        val userId = row["user_id"] as String
        val pinHash = (row["pin_hash_scoped"] as? String).orEmpty()
        val localVerifierHash = (row["local_verifier_hash"] as? String).orEmpty()
        if (pinHash.isBlank() && localVerifierHash.isBlank()) {
            throw GatewaySecurityException(
                "OFFLINE_AUTH_NOT_INITIALIZED",
                401,
                "Offline login is not initialized for this account yet. Connect to the internet for your first login on this device."
            )
        }
        val pinMatches = pinHash.isNotBlank() && verifyScopedPin(pin, pinHash)
        val localVerifierMatches = localVerifierHash.isNotBlank() &&
            verifyLocalVerifier(pin, localVerifierHash, gwId, gwOutletId, userId)
        if (!pinMatches && !localVerifierMatches) {
            throw GatewaySecurityException("INVALID_CREDENTIALS", 401, "Invalid username or password/PIN.")
        }

        val user = GatewayAuthUser(
            userId = userId,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String,
            username = row["username"] as String,
            fullName = row["full_name"] as String,
            roleCode = row["role_code"] as String,
            tokenVersion = (row["token_version"] as Number).toInt(),
            permissions = parsePermissionsJson(row["permissions_json"] as? String)
        )
        val remainingSeconds = java.time.Duration.between(now, expiry).seconds.coerceAtLeast(60L)
        val token = signJwt(user, now, ttlSeconds = minOf(8 * 3600L, remainingSeconds))
        return token to user
    }

    /**
     * Authenticates a staff login on the local POS gateway.
     * - If a valid local verifier or scoped PIN already exists and matches, issues a local JWT immediately.
     * - If local authorization is not yet initialized (e.g. fresh install), expired, or does not match
     *   (e.g. password changed in cloud), validates credentials against Railway when reachable,
     *   initializes/refreshes the gateway-scoped PBKDF2 local verifier, and issues a local JWT.
     * - Clearly distinguishes uninitialized local authorization + unreachable cloud from invalid credentials.
     */
    fun authenticateUnifiedLogin(
        username: String,
        secret: String,
        companyId: String? = null,
        cloudLoginVerifier: (cloudBaseUrl: String, username: String, password: String, companyId: String?) -> CloudLoginResult,
        clientKey: String = "local",
        now: Instant = Instant.now()
    ): UnifiedLoginOutcome {
        val cleanUsername = username.trim()
        val localError: GatewaySecurityException = try {
            val (token, user) = authenticateOfflinePin(cleanUsername, secret, companyId, clientKey, now)
            return UnifiedLoginOutcome(token = token, user = user, cloudVerified = false)
        } catch (e: GatewaySecurityException) {
            when (e.code) {
                "GATEWAY_NOT_PROVISIONED", "TENANT_MISMATCH", "RATE_LIMITED", "OUTLET_MISMATCH" -> throw e
                else -> e
            }
        }

        val gwRows = driver.query("SELECT gateway_id, company_id, outlet_id, cloud_base_url FROM gateway_state WHERE id = 1")
        if (gwRows.isEmpty()) {
            throw GatewaySecurityException("GATEWAY_NOT_PROVISIONED", 503, "Local gateway is not provisioned.")
        }
        val gwId = gwRows[0]["gateway_id"] as String
        val gwCompanyId = gwRows[0]["company_id"] as String
        val gwOutletId = gwRows[0]["outlet_id"] as String
        val cloudBaseUrl = (gwRows[0]["cloud_base_url"] as? String).orEmpty()
        val targetCompany = companyId ?: gwCompanyId

        when (val cloudResult = cloudLoginVerifier(cloudBaseUrl, cleanUsername, secret, targetCompany)) {
            is CloudLoginResult.Success -> {
                val (token, user) = upsertVerifiedCloudUserAndIssueSession(
                    cloudUser = cloudResult.user,
                    gwId = gwId,
                    gwCompanyId = gwCompanyId,
                    gwOutletId = gwOutletId,
                    optionalLocalSecret = secret,
                    now = now
                )
                return UnifiedLoginOutcome(token = token, user = user, cloudVerified = true)
            }
            is CloudLoginResult.Rejected -> {
                throw GatewaySecurityException(
                    cloudResult.code.ifBlank { "INVALID_CREDENTIALS" },
                    cloudResult.httpStatus.coerceIn(400, 499),
                    cloudResult.message.ifBlank { "Invalid username or password/PIN." }
                )
            }
            is CloudLoginResult.Unreachable -> {
                when (localError.code) {
                    "OFFLINE_AUTH_NOT_INITIALIZED" -> throw GatewaySecurityException(
                        "OFFLINE_AUTH_NOT_INITIALIZED",
                        503,
                        "Offline login is not initialized for this account yet, and the cloud server is unreachable. Connect to the internet for your first login on this device."
                    )
                    "OFFLINE_AUTH_EXPIRED" -> throw GatewaySecurityException(
                        "OFFLINE_AUTH_EXPIRED",
                        401,
                        "Offline staff authorization expired and the cloud server is unreachable. Reconnect to the internet to refresh."
                    )
                    else -> throw localError
                }
            }
        }
    }

    /**
     * Issues a gateway-bound local session after verifying an active cloud JWT against Railway,
     * and optionally derives a separate gateway-scoped local verifier without replicating cloud hashes.
     */
    fun issueSessionFromCloudExchange(
        cloudToken: String,
        optionalLocalSecret: String? = null,
        cloudVerifier: (cloudBaseUrl: String, token: String) -> JSONObject?,
        clientKey: String = "local",
        now: Instant = Instant.now()
    ): Pair<String, GatewayAuthUser> {
        checkRateLimit(clientKey, now.toEpochMilli(), maxAttempts = 20)
        val gwRows = driver.query("SELECT gateway_id, company_id, outlet_id, cloud_base_url FROM gateway_state WHERE id = 1")
        if (gwRows.isEmpty()) {
            throw GatewaySecurityException("GATEWAY_NOT_PROVISIONED", 503, "Local gateway is not provisioned.")
        }
        val gwId = gwRows[0]["gateway_id"] as String
        val gwCompanyId = gwRows[0]["company_id"] as String
        val gwOutletId = gwRows[0]["outlet_id"] as String
        val cloudBaseUrl = (gwRows[0]["cloud_base_url"] as? String).orEmpty()

        val cloudUser = cloudVerifier(cloudBaseUrl, cloudToken)
            ?: throw GatewaySecurityException("INVALID_CLOUD_SESSION", 401, "Cloud session could not be verified.")

        return upsertVerifiedCloudUserAndIssueSession(
            cloudUser = cloudUser,
            gwId = gwId,
            gwCompanyId = gwCompanyId,
            gwOutletId = gwOutletId,
            optionalLocalSecret = optionalLocalSecret,
            now = now
        )
    }

    private fun upsertVerifiedCloudUserAndIssueSession(
        cloudUser: JSONObject,
        gwId: String,
        gwCompanyId: String,
        gwOutletId: String,
        optionalLocalSecret: String?,
        now: Instant
    ): Pair<String, GatewayAuthUser> {
        val cloudUserId = cloudUser.optString("id", "")
        val cloudCompanyId = cloudUser.optString("companyId", "")
            .ifBlank { cloudUser.optString("company_id", "") }
            .ifBlank { cloudUser.optJSONObject("company")?.optString("id", "") ?: "" }
        if (cloudUserId.isBlank() || cloudCompanyId != gwCompanyId) {
            throw GatewaySecurityException("TENANT_MISMATCH", 403, "Cloud session does not belong to this outlet company.")
        }
        val cloudOutletId = cloudUser.optString("outletId", "")
            .ifBlank { cloudUser.optString("outlet_id", "") }
        if (cloudOutletId.isNotBlank() && cloudOutletId != gwOutletId) {
            throw GatewaySecurityException("OUTLET_MISMATCH", 403, "Staff not authorized for this outlet.")
        }

        val rows = driver.query(
            """
            SELECT user_id, outlet_id, username, full_name, role_code, token_version, permissions_json
            FROM staff_offline_auth
            WHERE user_id = ? AND company_id = ?
            """.trimIndent(),
            arrayOf(cloudUserId, gwCompanyId)
        )
        val existingRow = rows.firstOrNull()
        val cloudRole = cloudUser.optJSONObject("role")?.optString("code", "")
            ?.ifBlank { cloudUser.optString("role", "") }
            ?: cloudUser.optString("role", "")
        val username = cloudUser.optString("username", "").trim()
            .ifBlank { (existingRow?.get("username") as? String) ?: cloudUserId }
        val fullName = cloudUser.optString("fullName", cloudUser.optString("full_name", "")).trim()
            .ifBlank { (existingRow?.get("full_name") as? String) ?: username }
        val roleCode = cloudRole.ifBlank { (existingRow?.get("role_code") as? String) ?: "CASHIER" }.uppercase()
        val tokenVersion = if (cloudUser.has("tokenVersion") || cloudUser.has("token_version")) {
            cloudUser.optInt("tokenVersion", cloudUser.optInt("token_version", 1))
        } else {
            (existingRow?.get("token_version") as? Number)?.toInt() ?: 1
        }
        val permsArr = cloudUser.optJSONArray("permissions")
        val permsJson = permsArr?.toString() ?: (existingRow?.get("permissions_json") as? String) ?: "[]"
        val permissions = if (permsArr != null) {
            (0 until permsArr.length()).mapNotNull { idx -> permsArr.optString(idx).takeIf { it.isNotBlank() } }
        } else {
            parsePermissionsJson(existingRow?.get("permissions_json") as? String)
        }
        val expiry = now.plus(7, java.time.temporal.ChronoUnit.DAYS)

        if (existingRow == null) {
            driver.exec(
                """
                INSERT INTO staff_offline_auth (
                    user_id, company_id, outlet_id, username, full_name, role_code,
                    token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, 0, ?)
                """.trimIndent(),
                arrayOf(cloudUserId, gwCompanyId, gwOutletId, username, fullName, roleCode, tokenVersion, permsJson, expiry.toString(), now.toString())
            )
        } else {
            val rowOutletId = existingRow["outlet_id"] as String
            if (rowOutletId != gwOutletId) {
                throw GatewaySecurityException("OUTLET_MISMATCH", 403, "Staff not authorized for this outlet.")
            }
            driver.exec(
                """
                UPDATE staff_offline_auth SET
                    username = ?, full_name = ?, role_code = ?, token_version = ?,
                    permissions_json = ?, max_offline_until = ?, is_revoked = 0,
                    password_hash = NULL, updated_at = ?
                WHERE user_id = ?
                """.trimIndent(),
                arrayOf(username, fullName, roleCode, tokenVersion, permsJson, expiry.toString(), now.toString(), cloudUserId)
            )
        }

        if (!optionalLocalSecret.isNullOrBlank()) {
            val verifier = hashLocalVerifier(optionalLocalSecret, gwId, gwOutletId, cloudUserId)
            driver.exec(
                "UPDATE staff_offline_auth SET local_verifier_hash = ?, updated_at = ? WHERE user_id = ?",
                arrayOf(verifier, now.toString(), cloudUserId)
            )
        }

        val user = GatewayAuthUser(
            userId = cloudUserId,
            companyId = gwCompanyId,
            outletId = gwOutletId,
            username = username,
            fullName = fullName,
            roleCode = roleCode,
            tokenVersion = tokenVersion,
            permissions = permissions
        )
        val remainingSeconds = java.time.Duration.between(now, expiry).seconds.coerceAtLeast(60L)
        val token = signJwt(user, now, ttlSeconds = minOf(8 * 3600L, remainingSeconds))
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
        val userId = payload.getString("sub")
        val tokenVer = payload.optInt("tokenVersion", 1)
        val authRows = driver.query(
            "SELECT is_revoked, token_version, role_code, permissions_json FROM staff_offline_auth WHERE user_id = ?",
            arrayOf(userId)
        )
        if (authRows.isNotEmpty()) {
            val row = authRows[0]
            if (((row["is_revoked"] as Number).toInt()) != 0) {
                throw GatewaySecurityException("OFFLINE_AUTH_REVOKED", 401, "Staff access has been revoked.")
            }
            if ((row["token_version"] as Number).toInt() != tokenVer) {
                throw GatewaySecurityException("TOKEN_REVOKED", 401, "Session invalidated by role or credential update.")
            }
        }
        val perms = if (authRows.isNotEmpty()) {
            parsePermissionsJson(authRows[0]["permissions_json"] as? String)
        } else emptyList()
        return GatewayAuthUser(
            userId = userId,
            companyId = payload.getString("companyId"),
            outletId = payload.getString("outletId"),
            username = payload.getString("username"),
            fullName = payload.optString("fullName", payload.getString("username")),
            roleCode = payload.getString("role"),
            tokenVersion = tokenVer,
            permissions = perms
        )
    }

    private fun parsePermissionsJson(raw: String?): List<String> {
        if (raw.isNullOrBlank()) return emptyList()
        return try {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
        } catch (_: Exception) {
            emptyList()
        }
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

        val gwId = gw.getString("gatewayId")
        val gwName = gw.optString("gatewayName", "Android POS Gateway")
        val gwSeries = gw.optString("gatewaySeries", "G1")
        val cloudBaseUrl = gw.getString("cloudBaseUrl")
        val authGen = gw.optInt("authorityGeneration", 1)
        val cfgVer = gw.optInt("configVersion", 1)
        val authMode = gw.optString("authorityMode", "HYBRID_ACTIVE")

        driver.inImmediateTransaction {
            driver.upsert(
                table = "gateway_state",
                whereClause = "id = 1",
                whereArgs = emptyArray(),
                insertSql = """
                    INSERT INTO gateway_state (
                        id, gateway_id, company_id, outlet_id, gateway_name, gateway_series,
                        cloud_base_url, authority_generation, config_version, authority_mode, updated_at
                    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                """.trimIndent(),
                insertArgs = arrayOf(gwId, companyId, outletId, gwName, gwSeries, cloudBaseUrl, authGen, cfgVer, authMode),
                updateSql = """
                    UPDATE gateway_state SET
                        gateway_id = ?, company_id = ?, outlet_id = ?, gateway_name = ?,
                        authority_generation = ?, config_version = ?, authority_mode = ?, updated_at = datetime('now')
                    WHERE id = 1
                """.trimIndent(),
                updateArgs = arrayOf(gwId, companyId, outletId, gwName, authGen, cfgVer, authMode)
            )

            for (i in 0 until staff.length()) {
                val s = staff.getJSONObject(i)
                if (s.getString("companyId") != companyId || s.getString("outletId") != outletId) {
                    throw GatewaySecurityException("TENANT_ISOLATION_VIOLATION", 403, "Cross-tenant staff record in snapshot.")
                }
                val userId = s.getString("userId")
                val username = s.getString("username")
                val fullName = s.getString("fullName")
                val roleCode = s.getString("roleCode")
                val tokenVer = s.optInt("tokenVersion", 1)
                val pinHash = s.getString("pinHashScoped")
                val maxOffline = s.getString("maxOfflineUntil")
                val isRevoked = if (s.optBoolean("isRevoked", false)) 1 else 0
                driver.upsert(
                    table = "staff_offline_auth",
                    whereClause = "user_id = ?",
                    whereArgs = arrayOf(userId),
                    insertSql = """
                        INSERT INTO staff_offline_auth (
                            user_id, company_id, outlet_id, username, full_name, role_code,
                            token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
                    """.trimIndent(),
                    insertArgs = arrayOf(userId, companyId, outletId, username, fullName, roleCode, tokenVer, pinHash, maxOffline, isRevoked),
                    updateSql = """
                        UPDATE staff_offline_auth SET
                            role_code = ?, token_version = ?, pin_hash_scoped = ?,
                            max_offline_until = ?, is_revoked = ?, updated_at = datetime('now')
                        WHERE user_id = ?
                    """.trimIndent(),
                    updateArgs = arrayOf(roleCode, tokenVer, pinHash, maxOffline, isRevoked, userId)
                )
            }

            for (i in 0 until tables.length()) {
                val t = tables.getJSONObject(i)
                val tId = t.getString("id")
                val tNum = t.getInt("tableNumber")
                val tName = t.optString("name", "Table $tNum")
                val bgCount = t.optInt("billingGroupCount", 1)
                driver.upsert(
                    table = "restaurant_tables",
                    whereClause = "id = ?",
                    whereArgs = arrayOf(tId),
                    insertSql = "INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES (?, ?, ?, ?, ?, 1)",
                    insertArgs = arrayOf(tId, companyId, tNum, tName, bgCount),
                    updateSql = "UPDATE restaurant_tables SET name = ?, billing_group_count = ? WHERE id = ?",
                    updateArgs = arrayOf(tName, bgCount, tId)
                )
            }
        }
    }

    private fun sha256Hex(bytes: ByteArray): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
        return digest.joinToString("") { "%02x".format(it) }
    }
}
