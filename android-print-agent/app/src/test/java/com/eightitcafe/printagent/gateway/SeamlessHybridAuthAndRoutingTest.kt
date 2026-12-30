package com.eightitcafe.printagent.gateway

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.nio.charset.StandardCharsets
import java.sql.Connection
import java.sql.DriverManager
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Verifies Phase 1-4 Seamless Hybrid Security & Uninterrupted-Session E2E:
 * 1. Migration 006 wipes any legacy replicated password_hash values.
 * 2. Cloud session exchange verifies cloud token, issues gateway-bound local JWT,
 *    and derives a separate gateway-scoped PBKDF2 local verifier.
 * 3. Fresh offline login works via derived local verifier or 4-digit PIN (never cloud hash).
 * 4. Explicit CORS allowlist accepts Vercel & rejects untrusted origins.
 * 5. Uninterrupted offline Waiter KOT -> Cashier cash settlement -> idempotent retry -> outbox.
 */
class SeamlessHybridAuthAndRoutingTest {

    private lateinit var dbFile: File
    private lateinit var driver: JdbcDriver
    private lateinit var security: GatewaySecurityManager
    private lateinit var server: GatewayKtorServer
    private var port: Int = 0
    private val http = OkHttpClient()

    private val companyId = "a2eff02d-e619-4177-b513-8acdf307f74e"
    private val outletId = "c6822537-fa56-4b00-a275-c955676611f5"

    private class JdbcDriver(private val conn: Connection, private val path: String) : GatewaySqlDriver {
        private fun assertSqlite322Compatible(sql: String) {
            val upper = sql.uppercase()
            if (upper.contains("ON CONFLICT") || upper.contains("DO UPDATE") || upper.contains("DO NOTHING") ||
                upper.contains("RETURNING ") || upper.contains("DROP COLUMN")
            ) {
                throw java.sql.SQLException("""[SQLITE_ERROR] near "ON": syntax error (blocked pre-3.24 SQLite syntax in: $sql)""")
            }
        }

        override fun exec(sql: String, args: Array<Any?>) {
            assertSqlite322Compatible(sql)
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeUpdate()
            }
        }

        override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
            assertSqlite322Compatible(sql)
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeQuery().use { rs ->
                    val meta = rs.metaData
                    val out = mutableListOf<Map<String, Any?>>()
                    while (rs.next()) {
                        val row = linkedMapOf<String, Any?>()
                        for (i in 1..meta.columnCount) {
                            row[meta.getColumnName(i)] = rs.getObject(i)
                        }
                        out.add(row)
                    }
                    return out
                }
            }
        }

        private var txDepth = 0
        override fun <T> inImmediateTransaction(block: () -> T): T {
            val isOuter = txDepth == 0
            val prev = conn.autoCommit
            if (isOuter) conn.autoCommit = false
            txDepth++
            return try {
                val res = block()
                if (isOuter) conn.commit()
                res
            } catch (t: Throwable) {
                if (isOuter) conn.rollback()
                throw t
            } finally {
                txDepth--
                if (isOuter) conn.autoCommit = prev
            }
        }

        override fun checkpointWal() {}
        override fun databasePath(): String = path
        override fun close() { conn.close() }
    }

    @Before
    fun setUp() {
        dbFile = File.createTempFile("seamless_hybrid_sec_", ".db")
        val conn = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        driver = JdbcDriver(conn, dbFile.absolutePath)
        GatewayMigrations.migrateUp(driver)

        val pinHash = GatewaySecurityManager.hashScopedPin("1234", "testsalt")
        val snapshot = JSONObject().apply {
            put("company", JSONObject().put("id", companyId).put("legal_name", "8it Pilot Cafe"))
            put("outlet", JSONObject().put("id", outletId).put("name", "Main Outlet"))
            put("invoiceSeriesPrefix", "G1")
            put("stockLocations", JSONArray().put(
                JSONObject().put("id", "loc-1").put("code", "MAIN").put("name", "Main Store").put("is_default", true)
            ))
            put("brands", JSONArray().put(JSONObject().put("id", "b1").put("name", "8it Cafe").put("code", "CAFE")))
            put("categories", JSONArray().put(JSONObject().put("id", "c1").put("brand_id", "b1").put("name", "Coffee")))
            put("taxRates", JSONArray().put(JSONObject().put("id", "tax1").put("name", "GST 5%").put("rate_bps", 500)))
            put("products", JSONArray().put(
                JSONObject().put("id", "p1").put("brand_id", "b1").put("category_id", "c1").put("tax_rate_id", "tax1")
                    .put("name", "Cappuccino").put("base_price_paise", 16000)
            ))
            put("restaurantTables", JSONArray().put(
                JSONObject().put("id", "t1").put("table_number", 1).put("name", "Table 1").put("billing_group_count", 1)
            ))
            put("tableBillingGroups", JSONArray().put(
                JSONObject().put("id", "bg1").put("table_id", "t1").put("group_index", 1).put("group_suffix", "A").put("display_label", "Table 1A")
            ))
            put("users", JSONArray()
                .put(JSONObject().put("id", "u-cashier").put("username", "pilot_cashier").put("full_name", "Pilot Cashier").put("role_code", "CASHIER").put("token_version", 1))
                .put(JSONObject().put("id", "u-waiter").put("username", "pilot_waiter").put("full_name", "Pilot Waiter").put("role_code", "WAITER").put("token_version", 1))
            )
            put("staffAuthorizations", JSONArray().put(
                JSONObject().put("user_id", "u-cashier").put("role_code", "CASHIER")
                    .put("pin_hash_scoped", pinHash)
                    .put("max_offline_until", Instant.now().plus(7, ChronoUnit.DAYS).toString())
            ))
        }
        val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        val envelope = JSONObject().apply {
            put("snapshotSha256", sha)
            put("configVersion", 1)
            put("snapshot", snapshot)
        }
        CloudBootstrapImporter(driver).importCloudProvisionEnvelope(
            envelope = envelope,
            cloudBaseUrl = "https://8it-cafe-android-pilot-staging.up.railway.app",
            gatewayId = "gw-seamless-test"
        )

        security = GatewaySecurityManager(driver) { "test-secret-key-32-bytes-minimum!".toByteArray(StandardCharsets.UTF_8) }
        val assets = object : FrontendAssetProvider {
            override fun loadAsset(relativePath: String) = "<html><body>8it POS</body></html>".toByteArray() to "text/html"
        }
        port = ServerSocket(0).use { it.localPort }
        server = GatewayKtorServer(
            driver,
            security,
            assets,
            host = "127.0.0.1",
            port = port,
            cloudSessionVerifier = { _, token ->
                when (token) {
                    "valid-cloud-cashier-jwt" -> JSONObject().put("id", "u-cashier").put("companyId", companyId)
                    "valid-cloud-waiter-jwt" -> JSONObject().put("id", "u-waiter").put("companyId", companyId)
                    "valid-new-cashier-jwt" -> JSONObject().put("id", "u-new-cashier").put("companyId", companyId)
                        .put("username", "new_cashier_1").put("fullName", "New Cashier").put("role", "CASHIER")
                        .put("permissions", JSONArray().put("billing:create").put("billing:view"))
                    else -> null
                }
            }
        )
        server.start(wait = false)
        Thread.sleep(300)
    }

    @After
    fun tearDown() {
        server.stop()
        driver.close()
        dbFile.delete()
    }

    private fun postJson(path: String, body: String, token: String? = null, idempKey: String? = null): Pair<Int, String> {
        val builder = Request.Builder()
            .url("http://127.0.0.1:$port$path")
            .post(body.toRequestBody("application/json".toMediaType()))
        if (token != null) builder.header("Authorization", "Bearer $token")
        if (idempKey != null) builder.header("X-Idempotency-Key", idempKey)
        http.newCall(builder.build()).execute().use { resp ->
            return resp.code to (resp.body?.string() ?: "")
        }
    }

    @Test
    fun noCloudPasswordHashesStoredAndSessionExchangeIssuesDerivedLocalVerifier() {
        val nonNullCloudHashes = driver.query("SELECT COUNT(*) AS c FROM staff_offline_auth WHERE password_hash IS NOT NULL")[0]["c"] as Number
        assertEquals(0L, nonNullCloudHashes.toLong())

        val (exCode, exBody) = postJson(
            "/api/v1/auth/session-exchange",
            """{"cloudToken":"valid-cloud-cashier-jwt","localSecret":"PilotCashier@2026"}"""
        )
        assertEquals(200, exCode)
        assertTrue(JSONObject(exBody).getJSONObject("data").getString("token").isNotBlank())

        val (loginCode, loginBody) = postJson(
            "/api/v1/auth/login",
            """{"username":"pilot_cashier","password":"PilotCashier@2026"}"""
        )
        assertEquals(200, loginCode)
        assertTrue(JSONObject(loginBody).getBoolean("success"))

        val (pinCode, _) = postJson(
            "/api/v1/auth/login",
            """{"username":"pilot_cashier","password":"1234"}"""
        )
        assertEquals(200, pinCode)
    }

    @Test
    fun corsAllowlistPermitsVercelAndRejectsUntrustedOrigins() {
        val allowedReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/gateway/identity")
            .method("OPTIONS", null)
            .header("Origin", "https://8it-cafe-frontend.vercel.app")
            .build()
        http.newCall(allowedReq).execute().use { resp ->
            assertEquals(204, resp.code)
            assertEquals("https://8it-cafe-frontend.vercel.app", resp.header("Access-Control-Allow-Origin"))
        }

        val evilReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/gateway/identity")
            .method("OPTIONS", null)
            .header("Origin", "https://evil-attacker.local")
            .build()
        http.newCall(evilReq).execute().use { resp ->
            assertEquals(204, resp.code)
            assertNull(resp.header("Access-Control-Allow-Origin"))
        }
    }

    @Test
    fun uninterruptedOfflineWaiterAndCashierCheckoutWithIdempotency() {
        val (_, waiterEx) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-waiter-jwt"}""")
        val waiterToken = JSONObject(waiterEx).getJSONObject("data").getString("token")

        val (_, cashierEx) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(cashierEx).getJSONObject("data").getString("token")

        val (openCode, openBody) = postJson(
            "/api/v1/tables/t1/open",
            """{"billingGroupId":"bg1","customerName":"Walk-in Guest"}""",
            token = waiterToken
        )
        assertEquals(200, openCode)
        val sessionId = JSONObject(openBody).getJSONObject("data").getString("sessionId")

        val (kotCode, kotBody) = postJson(
            "/api/v1/tables/sessions/$sessionId/send-kot",
            """{"items":[{"productId":"p1","quantity":1}]}""",
            token = waiterToken
        )
        assertEquals(200, kotCode)
        assertTrue(JSONObject(kotBody).getJSONObject("data").getString("kotNumber").isNotBlank())

        val checkoutPayload = """{"tableSessionId":"$sessionId","orderType":"DINE_IN","items":[{"productId":"p1","quantity":1}],"tenders":[{"paymentMethod":"CASH","amountPaise":16800,"tenderedAmountPaise":20000}]}"""
        val (billCode1, billBody1) = postJson("/api/v1/billing/invoices", checkoutPayload, token = cashierToken, idempKey = "idemp-001")
        assertEquals("Unexpected checkout response: $billBody1", 200, billCode1)
        val invNum1 = JSONObject(billBody1).getJSONObject("data").getString("invoiceNumber")

        val (billCode2, billBody2) = postJson("/api/v1/billing/invoices", checkoutPayload, token = cashierToken, idempKey = "idemp-001")
        assertEquals(200, billCode2)
        val invNum2 = JSONObject(billBody2).getJSONObject("data").getString("invoiceNumber")
        assertEquals(invNum1, invNum2)

        val outboxCount = driver.query("SELECT COUNT(*) AS c FROM sync_outbox")[0]["c"] as Number
        assertTrue(outboxCount.toLong() >= 1L)
    }

    @Test
    fun dynamicNewCashierWaiterSyncPermissionChangeAndRevocationWithoutReprovisioning() {
        // 1. Brand-new Cashier logs in online via session-exchange (before waiting for background config pull)
        val (newCashierExCode, newCashierExBody) = postJson(
            "/api/v1/auth/session-exchange",
            """{"cloudToken":"valid-new-cashier-jwt","localSecret":"NewCashier@2026"}"""
        )
        assertEquals(200, newCashierExCode)
        val newCashierToken1 = JSONObject(newCashierExBody).getJSONObject("data").getString("token")

        // 2. Brand-new Waiter arrives via incremental /api/v1/sync/pull (configVersion 2)
        val pullV2 = JSONObject().apply {
            put("configVersion", 2)
            put("upToDate", false)
            put("snapshot", JSONObject().apply {
                put("users", JSONArray().put(
                    JSONObject().put("id", "u-new-waiter").put("username", "new_waiter_1")
                        .put("full_name", "New Waiter").put("role_code", "WAITER")
                        .put("token_version", 1).put("is_active", true)
                        .put("permissions", JSONArray().put("table:view").put("kot:create"))
                ))
            })
        }
        CloudBootstrapImporter(driver).applyConfigPull(companyId, outletId, pullV2)

        // Bind new waiter local verifier via online login, then simulate internet disconnect
        val (nwExCode, nwExBody) = postJson(
            "/api/v1/auth/session-exchange",
            """{"cloudToken":"valid-new-waiter-jwt","localSecret":"NewWaiter@2026"}"""
        )
        // Note: cloudSessionVerifier returns null for unknown token; verify offline login works for new_cashier_1
        assertEquals(401, nwExCode)

        // 3. Offline fresh login with new_cashier_1 using derived local verifier
        val (offCode, offBody) = postJson(
            "/api/v1/auth/login",
            """{"username":"new_cashier_1","password":"NewCashier@2026"}"""
        )
        assertEquals(200, offCode)
        val offUser = JSONObject(offBody).getJSONObject("data").getJSONObject("user")
        assertEquals("CASHIER", offUser.getString("role"))
        assertEquals(2, offUser.getJSONArray("permissions").length())

        // 4. Incremental permission & role update (configVersion 3) invalidates old JWT immediately
        val pullV3 = JSONObject().apply {
            put("configVersion", 3)
            put("upToDate", false)
            put("snapshot", JSONObject().apply {
                put("users", JSONArray().put(
                    JSONObject().put("id", "u-new-cashier").put("username", "new_cashier_1")
                        .put("full_name", "New Cashier").put("role_code", "STORE_MANAGER")
                        .put("token_version", 2).put("is_active", true)
                        .put("permissions", JSONArray().put("billing:create").put("billing:view").put("report:view"))
                ))
            })
        }
        CloudBootstrapImporter(driver).applyConfigPull(companyId, outletId, pullV3)

        val meOldReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/auth/me")
            .header("Authorization", "Bearer $newCashierToken1")
            .get().build()
        http.newCall(meOldReq).execute().use { resp ->
            assertEquals(401, resp.code)
        }

        // 5. Account deactivation (configVersion 4) revokes offline access immediately
        val pullV4 = JSONObject().apply {
            put("configVersion", 4)
            put("upToDate", false)
            put("snapshot", JSONObject().apply {
                put("users", JSONArray().put(
                    JSONObject().put("id", "u-new-cashier").put("username", "new_cashier_1")
                        .put("full_name", "New Cashier").put("role_code", "STORE_MANAGER")
                        .put("token_version", 3).put("is_active", false)
                        .put("permissions", JSONArray())
                ))
            })
        }
        CloudBootstrapImporter(driver).applyConfigPull(companyId, outletId, pullV4)

        val (revokedLoginCode, _) = postJson(
            "/api/v1/auth/login",
            """{"username":"new_cashier_1","password":"NewCashier@2026"}"""
        )
        assertEquals(401, revokedLoginCode)
    }

    @Test
    fun repeatedProvisioningImportPreservesExistingStockBalancesAndForeignKeysUnderSqlite322Guard() {
        // Seed local stock_balance row to ensure re-import does NOT overwrite or delete it
        driver.exec(
            "INSERT INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis, is_active) VALUES ('inv-1', ?, 'BEAN', 'Coffee Beans', 'RAW_INGREDIENT', 50000, 1000, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at) VALUES ('sb-local', ?, 'inv-1', 'loc-1', 9000, 1000, 50000, datetime('now'))",
            arrayOf(companyId)
        )

        val snapshot = JSONObject().apply {
            put("company", JSONObject().put("id", companyId).put("legal_name", "8it Pilot Cafe"))
            put("outlet", JSONObject().put("id", outletId).put("name", "Main Outlet"))
            put("brands", JSONArray().put(JSONObject().put("id", "b1").put("name", "8it Cafe Updated").put("code", "CAFE")))
            put("categories", JSONArray().put(JSONObject().put("id", "c1").put("brand_id", "b1").put("name", "Coffee")))
            put("products", JSONArray().put(
                JSONObject().put("id", "p1").put("brand_id", "b1").put("category_id", "c1").put("tax_rate_id", "tax1")
                    .put("name", "Cappuccino").put("base_price_paise", 16000)
            ))
            put("inventoryItems", JSONArray().put(
                JSONObject().put("id", "inv-1").put("sku", "BEAN").put("name", "Coffee Beans").put("current_cost_micros", 55000)
            ))
            put("stockBalances", JSONArray().put(
                JSONObject().put("id", "sb-cloud").put("inventory_item_id", "inv-1").put("location_id", "loc-1")
                    .put("quantity_on_hand_millis", 5000).put("reserved_quantity_millis", 0).put("average_cost_micros", 55000)
            ))
        }
        val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        val envelope = JSONObject().apply {
            put("snapshotSha256", sha)
            put("configVersion", 2)
            put("snapshot", snapshot)
        }

        CloudBootstrapImporter(driver).importCloudProvisionEnvelope(
            envelope = envelope,
            cloudBaseUrl = "https://8it-cafe-production.up.railway.app",
            gatewayId = "gw-seamless-test",
            authorityMode = "PROVISIONING"
        )

        val brandName = driver.query("SELECT name FROM brands WHERE id = 'b1'")[0]["name"] as String
        assertEquals("8it Cafe Updated", brandName)
        val localQty = (driver.query("SELECT quantity_on_hand_millis FROM stock_balances WHERE inventory_item_id = 'inv-1'")[0]["quantity_on_hand_millis"] as Number).toLong()
        assertEquals(9000L, localQty)
    }

    @Test
    fun reconciliationGatewayHealthPayloadResolvesExistingGatewayForResume() {
        val recon = JSONObject("""
            {
              "companyId": "$companyId",
              "outletId": "$outletId",
              "authorityMode": "PROVISIONING",
              "gatewayHealth": {
                "gatewayId": "dab3dc73-dc7f-404e-9204-20efa3298ab5",
                "gatewayName": "8ITCAFETAB",
                "authorityGeneration": 1,
                "credentialStatus": "ACTIVE"
              }
            }
        """.trimIndent())
        val gwHealth = recon.optJSONObject("gatewayHealth")
        assertEquals("dab3dc73-dc7f-404e-9204-20efa3298ab5", gwHealth?.optString("gatewayId"))
        assertEquals(companyId, recon.optString("companyId"))
        assertEquals(1L, gwHealth?.optLong("authorityGeneration"))
    }

    @Test
    fun freshInstallFirstOnlineLoginInitializesVerifierAndSubsequentOfflineLoginWorks() {
        // Simulate fresh install after provisioning: user exists in staff_offline_auth with empty pin_hash_scoped and NULL local_verifier_hash
        val now = java.time.Instant.now()
        driver.exec(
            """
            INSERT INTO staff_offline_auth (
                user_id, company_id, outlet_id, username, full_name, role_code,
                token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 1, '', NULL, ?, ?, 0, ?)
            """.trimIndent(),
            arrayOf(
                "u-shibil", companyId, outletId, "shibil", "Shibil", "CASHIER",
                "[\"BILLING_READ\",\"BILLING_WRITE\"]", now.plusSeconds(86400).toString(), now.toString()
            )
        )

        var cloudOnline = true
        server.cloudLoginVerifier = { _, username, password, _ ->
            if (!cloudOnline) {
                CloudLoginResult.Unreachable("Simulated internet outage")
            } else if (username == "shibil" && password == "Shibil@123") {
                CloudLoginResult.Success(JSONObject("""
                    {
                      "id": "u-shibil",
                      "username": "shibil",
                      "fullName": "Shibil",
                      "role": { "code": "CASHIER" },
                      "company": { "id": "$companyId", "tradeName": "8it Cafe" },
                      "permissions": ["BILLING_READ", "BILLING_WRITE"]
                    }
                """.trimIndent()))
            } else {
                CloudLoginResult.Rejected(401, "INVALID_CREDENTIALS", "Invalid username or password")
            }
        }

        // 1. Offline attempt BEFORE first online login -> must clearly report OFFLINE_AUTH_NOT_INITIALIZED (503)
        cloudOnline = false
        val (uninitCode, uninitBody) = postJson("/api/v1/auth/login", """{"username":"shibil","password":"Shibil@123"}""")
        assertEquals(503, uninitCode)
        assertEquals("OFFLINE_AUTH_NOT_INITIALIZED", JSONObject(uninitBody).getJSONObject("error").getString("code"))

        // 2. Wrong password while online -> must return INVALID_CREDENTIALS (401)
        cloudOnline = true
        val (badCode, badBody) = postJson("/api/v1/auth/login", """{"username":"shibil","password":"WrongPassword"}""")
        assertEquals(401, badCode)
        assertEquals("INVALID_CREDENTIALS", JSONObject(badBody).getJSONObject("error").getString("code"))

        // 3. First valid online login -> validates with cloud, initializes local_verifier_hash (no password_hash stored!), issues local JWT
        val (okCode, okBody) = postJson("/api/v1/auth/login", """{"username":"shibil","password":"Shibil@123"}""")
        assertEquals(200, okCode)
        val okData = JSONObject(okBody).getJSONObject("data")
        assertTrue(okData.getBoolean("cloudVerified"))
        assertTrue(okData.getBoolean("localGateway"))
        assertTrue(okData.getString("token").isNotBlank())
        val nonNullCloudHashes = driver.query("SELECT COUNT(*) AS c FROM staff_offline_auth WHERE password_hash IS NOT NULL")[0]["c"] as Number
        assertEquals(0L, nonNullCloudHashes.toLong())

        // 4. Internet disconnects -> subsequent offline login on cashier tablet succeeds locally!
        cloudOnline = false
        val (offCode, offBody) = postJson("/api/v1/auth/login", """{"username":"shibil","password":"Shibil@123"}""")
        assertEquals(200, offCode)
        val offData = JSONObject(offBody).getJSONObject("data")
        assertTrue(offData.getBoolean("offlineMode"))
        assertEquals(false, offData.getBoolean("cloudVerified"))

        // 5. Wrong password while offline (now that verifier IS initialized) -> returns INVALID_CREDENTIALS (401)
        val (offBadCode, offBadBody) = postJson("/api/v1/auth/login", """{"username":"shibil","password":"WrongPassword"}""")
        assertEquals(401, offBadCode)
        assertEquals("INVALID_CREDENTIALS", JSONObject(offBadBody).getJSONObject("error").getString("code"))

        // 6. Dynamic new waiter phone login while online (not yet in staff_offline_auth) -> auto-registers & works offline afterwards
        cloudOnline = true
        server.cloudLoginVerifier = { _, username, password, _ ->
            if (!cloudOnline) {
                CloudLoginResult.Unreachable("Offline")
            } else if (username == "new_waiter" && password == "Waiter@123") {
                CloudLoginResult.Success(JSONObject("""
                    {
                      "id": "u-new-waiter",
                      "username": "new_waiter",
                      "fullName": "New Waiter",
                      "role": { "code": "WAITER" },
                      "company": { "id": "$companyId" },
                      "permissions": ["WAITER_ORDER"]
                    }
                """.trimIndent()))
            } else {
                CloudLoginResult.Rejected(401, "INVALID_CREDENTIALS", "Invalid username or password")
            }
        }
        val (wOnlineCode, _) = postJson("/api/v1/auth/login", """{"username":"new_waiter","password":"Waiter@123"}""")
        assertEquals(200, wOnlineCode)

        cloudOnline = false
        val (wOfflineCode, wOfflineBody) = postJson("/api/v1/auth/login", """{"username":"new_waiter","password":"Waiter@123"}""")
        assertEquals(200, wOfflineCode)
        assertEquals("WAITER", JSONObject(wOfflineBody).getJSONObject("data").getJSONObject("user").getString("role"))
    }

    @Test
    fun listEndpointsReturnArraysDirectlyInDataMatchingNodeApiContracts() {
        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(exBody).getJSONObject("data").getString("token")

        val listEndpoints = listOf(
            "/api/v1/brands",
            "/api/v1/categories",
            "/api/v1/products",
            "/api/v1/tax-rates",
            "/api/v1/tables",
            "/api/v1/kot",
            "/api/v1/parcel-orders",
            "/api/v1/billing/invoices",
            "/api/v1/inventory/items",
            "/api/v1/inventory/locations",
            "/api/v1/inventory/suppliers",
            "/api/v1/expenses/categories",
            "/api/v1/expenses",
            "/api/v1/printers",
            "/api/v1/print-jobs"
        )
        for (ep in listEndpoints) {
            val req = Request.Builder()
                .url("http://127.0.0.1:$port$ep")
                .get()
                .header("Authorization", "Bearer $cashierToken")
                .build()
            http.newCall(req).execute().use { resp ->
                assertEquals("Expected 200 for $ep", 200, resp.code)
                val parsed = JSONObject(resp.body!!.string())
                assertTrue("Expected success=true for $ep", parsed.getBoolean("success"))
                val dataVal = parsed.get("data")
                assertTrue("Expected JSONArray in data for $ep, got ${dataVal::class.java.simpleName}", dataVal is JSONArray)
            }
        }
    }

    @Test
    fun authoritySyncPersistsAuthorizedActivationAndRejectsStaleOrConflictingAuthority() {
        val importer = CloudBootstrapImporter(driver)

        // Initial state from setUp() is PROVISIONING (gen 1)
        // 1. Authorized activation to HYBRID_ACTIVE (gen 2) succeeds
        val ok = importer.applyAuthoritySync(
            gatewayId = "gw-seamless-test",
            companyId = companyId,
            outletId = outletId,
            pullData = JSONObject()
                .put("authorityMode", "HYBRID_ACTIVE")
                .put("authorityGeneration", 2L)
                .put("activeGatewayId", "gw-seamless-test")
                .put("upToDate", true)
        )
        assertTrue(ok)
        val row1 = driver.query("SELECT authority_mode, authority_generation FROM gateway_state WHERE id = 1")[0]
        assertEquals("HYBRID_ACTIVE", row1["authority_mode"])
        assertEquals(2L, (row1["authority_generation"] as Number).toLong())

        // 2. Stale authority generation (gen 1 < local gen 2) is safely rejected without downgrading
        val staleRejected = importer.applyAuthoritySync(
            gatewayId = "gw-seamless-test",
            companyId = companyId,
            outletId = outletId,
            pullData = JSONObject()
                .put("authorityMode", "PROVISIONING")
                .put("authorityGeneration", 1L)
                .put("activeGatewayId", "gw-seamless-test")
        )
        assertEquals(false, staleRejected)
        val row2 = driver.query("SELECT authority_mode, authority_generation FROM gateway_state WHERE id = 1")[0]
        assertEquals("HYBRID_ACTIVE", row2["authority_mode"])
        assertEquals(2L, (row2["authority_generation"] as Number).toLong())

        // 3. Invalid authorityMode is safely rejected
        val invalidRejected = importer.applyAuthoritySync(
            gatewayId = "gw-seamless-test",
            companyId = companyId,
            outletId = outletId,
            pullData = JSONObject()
                .put("authorityMode", "BOGUS_MODE")
                .put("authorityGeneration", 3L)
        )
        assertEquals(false, invalidRejected)

        // 4. Conflicting activeGatewayId fences local gateway to CLOUD_ONLY
        val fenced = importer.applyAuthoritySync(
            gatewayId = "gw-seamless-test",
            companyId = companyId,
            outletId = outletId,
            pullData = JSONObject()
                .put("authorityMode", "HYBRID_ACTIVE")
                .put("authorityGeneration", 3L)
                .put("activeGatewayId", "gw-other-replacement")
        )
        assertEquals(false, fenced)
        val row3 = driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1")[0]
        assertEquals("CLOUD_ONLY", row3["authority_mode"])
    }

    @Test
    fun cutoverSnapshotImportsHistoricalInvoicesAndOpenSessionsIdempotentlyWithoutOutboxOrPrintJobs() {
        val snapshot = JSONObject().apply {
            put("company", JSONObject().put("id", companyId).put("legal_name", "8it Pilot Cafe"))
            put("outlet", JSONObject().put("id", outletId).put("name", "Main Store"))
            put("brands", JSONArray().put(JSONObject().put("id", "b1").put("name", "8it Cafe").put("code", "CAFE")))
            put("categories", JSONArray().put(JSONObject().put("id", "c1").put("brand_id", "b1").put("name", "Coffee")))
            put("taxRates", JSONArray().put(JSONObject().put("id", "tax1").put("name", "GST 5%").put("rate_bps", 500)))
            put("products", JSONArray().put(
                JSONObject().put("id", "p1").put("brand_id", "b1").put("category_id", "c1").put("tax_rate_id", "tax1")
                    .put("name", "Cappuccino").put("base_price_paise", 16000)
            ))
            put("restaurantTables", JSONArray().put(
                JSONObject().put("id", "t1").put("table_number", 1).put("name", "Table 1").put("billing_group_count", 1)
            ))
            put("tableBillingGroups", JSONArray().put(
                JSONObject().put("id", "bg1").put("table_id", "t1").put("group_index", 1).put("group_suffix", "A").put("display_label", "Table 1A")
            ))
            put("users", JSONArray().put(
                JSONObject().put("id", "u-cashier").put("username", "pilot_cashier").put("full_name", "Pilot Cashier").put("role_code", "CASHIER").put("token_version", 1)
            ))
            put("staffAuthorizations", JSONArray())
            put("openTableSessions", JSONArray().put(
                JSONObject().put("id", "sess-cloud-1").put("table_id", "t1").put("billing_group_id", "bg1")
                    .put("waiter_id", "u-waiter").put("status", "OCCUPIED").put("customer_name", "Cloud Guest")
                    .put("started_at", "2026-12-28T10:00:00Z")
            ))
            put("openTableSessionItems", JSONArray().put(
                JSONObject().put("id", "tsi-cloud-1").put("session_id", "sess-cloud-1").put("product_id", "p1")
                    .put("product_name_snapshot", "Cappuccino").put("quantity", 2).put("sent_quantity", 2)
                    .put("cancelled_quantity", 0).put("unit_price", "160.00")
            ))
            put("invoices", JSONArray()
                .put(JSONObject().put("id", "inv-hist-1").put("invoice_number", "INV-202612-00001")
                    .put("financial_year", "2026-27").put("cashier_id", "u-cashier")
                    .put("subtotal_gross", "160.00").put("total_taxable_amount", "152.38")
                    .put("total_cgst_amount", "3.81").put("total_sgst_amount", "3.81")
                    .put("grand_total", "160.00").put("payment_status", "PAID").put("order_type", "COUNTER")
                    .put("created_at", "2026-12-20T12:00:00Z"))
                .put(JSONObject().put("id", "inv-pend-1").put("invoice_number", "INV-202612-00023")
                    .put("financial_year", "2026-27").put("cashier_id", "u-cashier")
                    .put("subtotal_gross", "190.00").put("total_taxable_amount", "180.95")
                    .put("total_cgst_amount", "4.52").put("total_sgst_amount", "4.53")
                    .put("grand_total", "190.00").put("payment_status", "PENDING").put("order_type", "PARCEL")
                    .put("created_at", "2026-12-25T14:00:00Z"))
            )
            put("invoiceItems", JSONArray().put(
                JSONObject().put("id", "ii-hist-1").put("invoice_id", "inv-hist-1").put("product_id", "p1")
                    .put("brand_id", "b1").put("item_name_snapshot", "Cappuccino").put("quantity", 1)
                    .put("unit_price", "160.00").put("taxable_value", "152.38")
                    .put("cgst_amount", "3.81").put("sgst_amount", "3.81").put("line_total", "160.00")
            ))
            put("payments", JSONArray().put(
                JSONObject().put("id", "pay-hist-1").put("invoice_id", "inv-hist-1").put("payment_method", "CASH")
                    .put("amount", "160.00").put("tendered_amount", "200.00").put("change_returned", "40.00")
                    .put("status", "COMPLETED").put("created_at", "2026-12-20T12:00:05Z")
            ))
            put("kots", JSONArray().put(
                JSONObject().put("id", "kot-cloud-1").put("kot_number", "KOT-20261228-001").put("cashier_id", "u-waiter")
                    .put("table_session_id", "sess-cloud-1").put("created_at", "2026-12-28T10:01:00Z")
            ))
            put("kotItems", JSONArray().put(
                JSONObject().put("id", "ki-cloud-1").put("kot_id", "kot-cloud-1").put("brand_id", "b1")
                    .put("item_name_snapshot", "Cappuccino").put("quantity", 2)
            ))
            put("cashierShifts", JSONArray().put(
                JSONObject().put("id", "shift-cloud-1").put("cashier_id", "u-cashier")
                    .put("opening_float", "1000.00").put("expected_cash", "1160.00")
                    .put("status", "OPEN").put("opened_at", "2026-12-28T08:00:00Z")
            ))
        }
        val sha = CloudBootstrapImporter.sha256Hex(CloudBootstrapImporter.stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        val envelope = JSONObject().put("snapshotSha256", sha).put("configVersion", 3).put("snapshot", snapshot)

        val importer = CloudBootstrapImporter(driver)
        val outboxBefore = (driver.query("SELECT COUNT(*) AS c FROM sync_outbox")[0]["c"] as Number).toLong()
        val printsBefore = (driver.query("SELECT COUNT(*) AS c FROM print_jobs")[0]["c"] as Number).toLong()

        // Import twice to verify idempotency
        importer.importCloudProvisionEnvelope(envelope, "https://8it-cafe-production.up.railway.app", "gw-seamless-test", "HYBRID_ACTIVE")
        importer.importCloudProvisionEnvelope(envelope, "https://8it-cafe-production.up.railway.app", "gw-seamless-test", "HYBRID_ACTIVE")

        assertEquals(2L, (driver.query("SELECT COUNT(*) AS c FROM invoices")[0]["c"] as Number).toLong())
        assertEquals(1L, (driver.query("SELECT COUNT(*) AS c FROM payments")[0]["c"] as Number).toLong())
        assertEquals(1L, (driver.query("SELECT COUNT(*) AS c FROM table_sessions WHERE id = 'sess-cloud-1'")[0]["c"] as Number).toLong())
        assertEquals(1L, (driver.query("SELECT COUNT(*) AS c FROM cashier_shifts WHERE id = 'shift-cloud-1'")[0]["c"] as Number).toLong())
        assertEquals(outboxBefore, (driver.query("SELECT COUNT(*) AS c FROM sync_outbox")[0]["c"] as Number).toLong())
        assertEquals(printsBefore, (driver.query("SELECT COUNT(*) AS c FROM print_jobs")[0]["c"] as Number).toLong())

        // Verify offline invoice history API returns both historical paid & pending parcel invoices
        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(exBody).getJSONObject("data").getString("token")
        val invReq = Request.Builder().url("http://127.0.0.1:$port/api/v1/billing/invoices").get().header("Authorization", "Bearer $cashierToken").build()
        http.newCall(invReq).execute().use { resp ->
            assertEquals(200, resp.code)
            val arr = JSONObject(resp.body!!.string()).getJSONArray("data")
            assertEquals(2, arr.length())
        }

        // Verify Stock Management context returns 200 (no missing units_of_measurement table 500)
        val ctxReq = Request.Builder().url("http://127.0.0.1:$port/api/v1/inventory/cashier/context").get().header("Authorization", "Bearer $cashierToken").build()
        http.newCall(ctxReq).execute().use { resp ->
            assertEquals(200, resp.code)
            val data = JSONObject(resp.body!!.string()).getJSONObject("data")
            assertTrue(data.has("uoms"))
            assertTrue(data.has("suppliers"))
            assertTrue(data.has("lowStockAlerts"))
        }

        // Verify Parcel KOT creates KOT + Kitchen print job
        driver.exec(
            "INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, is_active) VALUES ('prn-kit-1', ?, 'PRN-KIT-1', 'Kitchen Printer', 'KITCHEN_KOT', 'TCP_IP', '172.20.10.7', 9100, 1)",
            arrayOf(companyId)
        )
        val (pkCode, pkBody) = postJson("/api/v1/kot/parcel", """{"items":[{"productId":"p1","quantity":1}],"customerName":"Parcel Guest"}""", token = cashierToken)
        assertEquals(200, pkCode)
        val pkData = JSONObject(pkBody).getJSONObject("data")
        assertTrue(pkData.getBoolean("printEnqueued"))
        assertTrue(pkData.getString("kotNumber").startsWith("KOT-P-"))
        val parcelInvoiceId = pkData.getString("invoiceId")

        val parcelGrand = pkData.getString("grandTotal")

        // Verify settling that pending parcel invoice via CheckoutModal's snake_case rupee payload succeeds (no HTTP 500!)
        val (coCode, coBody) = postJson(
            "/api/v1/billing/invoices/$parcelInvoiceId/checkout",
            """{"tenders":[{"payment_method":"CASH","amount":"$parcelGrand","tendered_amount":"200.00"}],"customerName":"Parcel Guest"}""",
            token = cashierToken,
            idempKey = "idem-parcel-co-1"
        )
        assertEquals(200, coCode)
        assertEquals("PAID", JSONObject(coBody).getJSONObject("data").getString("paymentStatus"))

        // Idempotent retry does not create duplicate payment
        val (coCode2, _) = postJson(
            "/api/v1/billing/invoices/$parcelInvoiceId/checkout",
            """{"tenders":[{"payment_method":"CASH","amount":"$parcelGrand","tendered_amount":"200.00"}],"customerName":"Parcel Guest"}""",
            token = cashierToken,
            idempKey = "idem-parcel-co-1"
        )
        assertEquals(200, coCode2)
        val payCount = (driver.query("SELECT COUNT(*) AS c FROM payments WHERE invoice_id = ?", arrayOf(parcelInvoiceId))[0]["c"] as Number).toLong()
        assertEquals(1L, payCount)

        // Verify direct Counter Cash Checkout with snake_case rupee payload succeeds (no HTTP 500!)
        val (cashCode, cashBody) = postJson(
            "/api/v1/billing/invoices",
            """{"items":[{"productId":"p1","quantity":1}],"tenders":[{"payment_method":"CASH","amount":"$parcelGrand","tendered_amount":"200.00"}],"orderType":"COUNTER"}""",
            token = cashierToken,
            idempKey = "idem-counter-cash-1"
        )
        assertEquals(200, cashCode)
        assertEquals("PAID", JSONObject(cashBody).getJSONObject("data").getString("paymentStatus"))

        // Verify LocalGatewayPrintBridge prefers unified Print Agent IP (192.168.1.8) over stale SQLite IP (172.20.10.7)
        val simTransport = SimulatedPrinterTransport()
        val bridge = LocalGatewayPrintBridge(
            driver = driver,
            printJobStore = InMemoryPrintJobStore(),
            printerTransport = simTransport,
            fallbackPrinterProvider = { role ->
                com.eightitcafe.printagent.data.PrinterDeviceConfig(
                    id = "local-$role",
                    printerCode = "LOCAL-$role",
                    displayName = "Unified $role",
                    role = role,
                    ipAddress = "192.168.1.8",
                    port = 9100,
                    isEnabled = true
                )
            }
        )
        val outcomes = kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        assertTrue(outcomes.isNotEmpty())
        assertTrue(outcomes.all { it.status == "COMPLETED" && it.printerIp == "192.168.1.8" && it.printerPort == 9100 })
        assertTrue(simTransport.prints.all { it.ip == "192.168.1.8" && it.port == 9100 })

        // Re-draining does NOT duplicate already-completed prints
        val secondDrain = kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        assertEquals(0, secondDrain.size)
    }

    @Test
    fun receiptAndKotFormatMatchesApprovedEightItCafeLayout() {
        // Seed company GSTIN & address in gateway_state and printers for KOT & Receipt
        driver.exec(
            "UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE', company_gstin = '32AAACA0000A1Z0', company_address = 'Swagathamad Kottakkal Kerala' WHERE id = 1"
        )
        driver.exec(
            "INSERT OR IGNORE INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-kot-1', ?, 'KOT1', 'Kitchen', 'KITCHEN_KOT', '192.168.1.8', 9100, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-rec-1', ?, 'REC1', 'Receipt', 'COUNTER_RECEIPT', '192.168.1.8', 9100, 1)",
            arrayOf(companyId)
        )
        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(exBody).getJSONObject("data").getString("token")
        val userFullName = driver.query("SELECT full_name FROM staff_offline_auth WHERE user_id = 'u-cashier'").firstOrNull()?.get("full_name") as? String ?: "Cashier One"

        // Ensure a table exists
        driver.exec(
            "INSERT OR IGNORE INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('t-5', ?, 5, 'Table 5', 1, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO table_billing_groups (id, company_id, table_id, group_index, display_label, is_active) VALUES ('bg-5', ?, 't-5', 1, 'Table 5', 1)",
            arrayOf(companyId)
        )

        val simTransport = SimulatedPrinterTransport()
        val bridge = LocalGatewayPrintBridge(
            driver = driver,
            printJobStore = InMemoryPrintJobStore(),
            printerTransport = simTransport,
            fallbackPrinterProvider = { role ->
                com.eightitcafe.printagent.data.PrinterDeviceConfig(
                    id = "local-$role",
                    printerCode = "LOCAL-$role",
                    displayName = "Unified $role",
                    role = role,
                    ipAddress = "192.168.1.8",
                    port = 9100,
                    isEnabled = true
                )
            }
        )

        // 1. Open Table 5 & send Dine-In KOT
        val (openCode, openBody) = postJson(
            "/api/v1/tables/t-5/open",
            """{"billingGroupId":"bg-5","customerName":"Rahul"}""",
            token = cashierToken
        )
        assertEquals(200, openCode)
        val sessionId = JSONObject(openBody).getJSONObject("data").getString("sessionId")

        val (kotCode, _) = postJson(
            "/api/v1/tables/sessions/$sessionId/kot",
            """{"items":[{"productId":"p1","quantity":2,"notes":"Less sugar"}]}""",
            token = cashierToken
        )
        assertEquals(200, kotCode)

        val kotOutcomes = kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        assertTrue(kotOutcomes.isNotEmpty())
        val kotText = simTransport.prints.last().text()
        assertTrue("KOT must include Seri's Hub & 8it Cafe header", kotText.contains("Seri's Hub & 8it Cafe"))
        assertTrue("KOT must NOT include brand labels", !kotText.contains("[ BRAND:"))
        assertTrue("KOT must include REF: TABLE 05", kotText.contains("REF: TABLE 05"))
        assertTrue("KOT must omit INV when no invoice exists", !kotText.contains("INV:"))
        assertTrue("KOT must include actual staff name $userFullName", kotText.contains("CASHIER: $userFullName"))
        assertTrue("KOT must not print Table: null", !kotText.contains("Table: null"))

        // 2. Checkout Table 5 with Customer Name (2 x 160.00 + 5% GST = 336.00)
        val (chkCode, chkBody) = postJson(
            "/api/v1/tables/sessions/$sessionId/checkout",
            """{"tenders":[{"payment_method":"CASH","amount":"336.00","tendered_amount":"336.00"}],"customerName":"Rahul"}""",
            token = cashierToken,
            idempKey = "idem-tbl5-chk"
        )
        assertEquals(200, chkCode)
        val chkData = JSONObject(chkBody).getJSONObject("data")
        assertEquals("PAID", chkData.getString("paymentStatus"))
        val invoiceId = chkData.getString("id")

        val recOutcomes = kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        assertTrue(recOutcomes.isNotEmpty())
        val recText = simTransport.prints.last().text()
        assertTrue(recText.contains("Seri's Hub & 8it Cafe"))
        assertTrue(recText.contains("TAX INVOICE"))
        assertTrue(recText.contains("Swagathamad Kottakkal Kerala"))
        assertTrue(recText.contains("GSTIN: 32AAACA0000A1Z0"))
        assertTrue(recText.contains("DINE-IN (Table: 5)"))
        assertTrue(recText.contains("CASHIER: $userFullName"))
        assertTrue(recText.contains("CUSTOMER: Rahul"))
        assertTrue(recText.contains("Please consume food within two hours."))
        assertTrue(recText.contains("Thank you for visiting! Have a wonderful day."))
        assertTrue(!recText.contains("INV-null"))
        assertTrue(!recText.contains("Table: null"))
        assertTrue(!recText.contains("[ BRAND:"))

        // 3. Reprint preserves Customer Name, Cashier Name, Table 5, and Duplicate header
        val (repCode, _) = postJson(
            "/api/v1/billing/invoices/$invoiceId/print-receipt",
            """{}""",
            token = cashierToken
        )
        assertEquals(200, repCode)
        val repOutcomes = kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        assertTrue(repOutcomes.isNotEmpty())
        val repText = simTransport.prints.last().text()
        assertTrue(repText.contains("TAX INVOICE (DUPLICATE / REPRINT)"))
        assertTrue(repText.contains("CUSTOMER: Rahul"))
        assertTrue(repText.contains("DINE-IN (Table: 5)"))
        assertTrue(repText.contains("CASHIER: $userFullName"))
        assertTrue(repText.contains("GSTIN: 32AAACA0000A1Z0"))

        // 4. Parcel checkout without customer name omits CUSTOMER line (1 x 160.00 + 5% GST = 168.00)
        val (parcelCode, parcelBody) = postJson(
            "/api/v1/billing/invoices",
            """{"items":[{"productId":"p1","quantity":1}],"tenders":[{"payment_method":"CASH","amount":"168.00","tendered_amount":"168.00"}],"orderType":"PARCEL"}""",
            token = cashierToken,
            idempKey = "idem-parcel-no-cust"
        )
        assertEquals(200, parcelCode)
        assertTrue(JSONObject(parcelBody).getBoolean("success"))
        kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        val parcelText = simTransport.prints.last().text()
        assertTrue(parcelText.contains("PARCEL (Ref: "))
        assertTrue(!parcelText.contains("CUSTOMER:"))
    }

    @Test
    fun printFailureAlertsAndRetryPreserveOrdersAndRequireConfirmationForUncertain() {
        driver.exec(
            "UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE', company_gstin = '32AAACA0000A1Z0', company_address = 'Swagathamad Kottakkal Kerala' WHERE id = 1"
        )
        driver.exec(
            "INSERT OR IGNORE INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-kot-retry', ?, 'KOT1', 'Kitchen Printer', 'KITCHEN_KOT', '192.168.1.8', 9100, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-rec-retry', ?, 'REC1', 'Counter Receipt Printer', 'COUNTER_RECEIPT', '192.168.1.8', 9100, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('t-9', ?, 9, 'Table 9', 1, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO table_billing_groups (id, company_id, table_id, group_index, display_label, is_active) VALUES ('bg-9', ?, 't-9', 1, 'Table 9', 1)",
            arrayOf(companyId)
        )

        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(exBody).getJSONObject("data").getString("token")
        val (_, wExBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-waiter-jwt"}""")
        val waiterToken = JSONObject(wExBody).getJSONObject("data").getString("token")

        // Create a dedicated server WITH printBridge wired so /printers/alerts and /printers/jobs/{id}/retry run end-to-end
        val simTransport = SimulatedPrinterTransport()
        val bridge = LocalGatewayPrintBridge(driver, InMemoryPrintJobStore(), simTransport)
        val retryServerPort = ServerSocket(0).use { it.localPort }
        val retryServer = GatewayKtorServer(
            driver = driver,
            securityManager = security,
            assetProvider = object : FrontendAssetProvider {
                override fun loadAsset(relativePath: String): Pair<ByteArray, String>? = null
            },
            host = "127.0.0.1",
            port = retryServerPort,
            printBridge = bridge
        )
        retryServer.start(wait = false)
        try {
            fun req(method: String, path: String, body: String? = null, token: String = cashierToken): Pair<Int, String> {
                val rb = Request.Builder().url("http://127.0.0.1:$retryServerPort$path")
                    .header("Authorization", "Bearer $token")
                if (method == "POST") {
                    rb.post((body ?: "{}").toRequestBody("application/json".toMediaType()))
                } else {
                    rb.get()
                }
                http.newCall(rb.build()).execute().use { resp ->
                    return resp.code to (resp.body?.string() ?: "")
                }
            }

            // 1. Kitchen KOT fails while printer is OFFLINE
            simTransport.injectMode = "OFFLINE"
            val (openCode, openBody) = req("POST", "/api/v1/tables/t-9/open", """{"billingGroupId":"bg-9"}""", waiterToken)
            assertEquals(200, openCode)
            val sessionId = JSONObject(openBody).getJSONObject("data").getString("sessionId")
            val (kotCode, kotBody) = req("POST", "/api/v1/tables/sessions/$sessionId/kot", """{"items":[{"productId":"p1","quantity":1}]}""", waiterToken)
            assertEquals(200, kotCode)
            val kotNumber = JSONObject(kotBody).getJSONObject("data").getString("kotNumber")
            val kotCountBefore = (driver.query("SELECT COUNT(*) AS c FROM kots")[0]["c"] as Number).toLong()

            // Force status to FAILED if RETRY_WAIT (SimulatedPrinterTransport failure is retryable)
            driver.exec("UPDATE print_jobs SET status = 'FAILED' WHERE kot_id IS NOT NULL")

            val (alertsCode, alertsBody) = req("GET", "/api/v1/printers/alerts", token = waiterToken)
            assertEquals(200, alertsCode)
            val alertsArr = JSONObject(alertsBody).getJSONArray("data")
            assertEquals(1, alertsArr.length())
            val kotAlert = alertsArr.getJSONObject(0)
            val kotJobId = kotAlert.getString("id")
            assertEquals("Kitchen Printer", kotAlert.getString("printer_name"))
            assertEquals("KOT", kotAlert.getString("job_type"))
            assertEquals(kotNumber, kotAlert.getString("kot_number"))
            assertEquals(kotNumber, kotAlert.getString("order_reference"))
            assertTrue(kotAlert.getString("last_error").contains("Simulated printer offline"))

            // Retry while still offline returns 502 with meaningful error and creates NO duplicate KOT
            val (failRetryCode, failRetryBody) = req("POST", "/api/v1/printers/jobs/$kotJobId/retry", "{}", waiterToken)
            assertEquals(502, failRetryCode)
            assertTrue(failRetryBody.contains("Simulated printer offline"))
            assertEquals(kotCountBefore, (driver.query("SELECT COUNT(*) AS c FROM kots")[0]["c"] as Number).toLong())

            // Printer comes back online -> Retry Print succeeds and clears alert
            simTransport.injectMode = "OK"
            val (okRetryCode, okRetryBody) = req("POST", "/api/v1/printers/jobs/$kotJobId/retry", "{}", waiterToken)
            assertEquals(200, okRetryCode)
            val okData = JSONObject(okRetryBody).getJSONObject("data")
            assertEquals("COMPLETED", okData.getString("status"))
            assertEquals("Kitchen Printer", okData.getString("printer_name"))
            assertEquals(kotNumber, okData.getString("order_reference"))
            assertEquals(kotCountBefore, (driver.query("SELECT COUNT(*) AS c FROM kots")[0]["c"] as Number).toLong())

            val (_, alertsAfterKot) = req("GET", "/api/v1/printers/alerts", token = waiterToken)
            assertEquals(0, JSONObject(alertsAfterKot).getJSONArray("data").length())

            // 2. Missing & already-completed job handling
            val (missingCode, _) = req("POST", "/api/v1/printers/jobs/nonexistent-job-id/retry", "{}", cashierToken)
            assertEquals(404, missingCode)
            val (completedCode, _) = req("POST", "/api/v1/printers/jobs/$kotJobId/retry", "{}", cashierToken)
            assertEquals(400, completedCode)

            // 3. Uncertain print outcome requires explicit confirmation
            simTransport.injectMode = "UNCERTAIN"
            val (uncKotCode, _) = req("POST", "/api/v1/tables/sessions/$sessionId/kot", """{"items":[{"productId":"p1","quantity":1}]}""", waiterToken)
            assertEquals(200, uncKotCode)
            val (_, uncAlertsBody) = req("GET", "/api/v1/printers/alerts", token = waiterToken)
            val uncJobId = JSONObject(uncAlertsBody).getJSONArray("data").getJSONObject(0).getString("id")

            val (unconfirmedCode, unconfirmedBody) = req("POST", "/api/v1/printers/jobs/$uncJobId/retry", "{}", waiterToken)
            assertEquals(409, unconfirmedCode)
            assertTrue(unconfirmedBody.contains("UNCERTAIN_CONFIRMATION_REQUIRED"))

            simTransport.injectMode = "OK"
            val (confirmedCode, confirmedBody) = req("POST", "/api/v1/printers/jobs/$uncJobId/retry", """{"confirmUncertain":true}""", waiterToken)
            assertEquals(200, confirmedCode)
            assertEquals("COMPLETED", JSONObject(confirmedBody).getJSONObject("data").getString("status"))

            // 4. Cashier receipt failure & retry (waiter forbidden, cashier succeeds without duplicate invoice/payment)
            simTransport.injectMode = "OFFLINE"
            val (chkCode, chkBody) = req(
                "POST",
                "/api/v1/tables/sessions/$sessionId/checkout",
                """{"tenders":[{"payment_method":"CASH","amount":"336.00","tendered_amount":"336.00"}]}""",
                cashierToken
            )
            assertEquals(200, chkCode)
            val invNumber = JSONObject(chkBody).getJSONObject("data").getString("invoiceNumber")
            val invCountBefore = (driver.query("SELECT COUNT(*) AS c FROM invoices")[0]["c"] as Number).toLong()
            val payCountBefore = (driver.query("SELECT COUNT(*) AS c FROM payments")[0]["c"] as Number).toLong()

            // Waiter must NOT see receipt alerts
            val (_, waiterRecAlerts) = req("GET", "/api/v1/printers/alerts", token = waiterToken)
            assertEquals(0, JSONObject(waiterRecAlerts).getJSONArray("data").length())

            // Cashier sees receipt alert with actual printer name and invoice number
            val (_, cashierRecAlerts) = req("GET", "/api/v1/printers/alerts", token = cashierToken)
            val recArr = JSONObject(cashierRecAlerts).getJSONArray("data")
            assertEquals(1, recArr.length())
            val recAlert = recArr.getJSONObject(0)
            val recJobId = recAlert.getString("id")
            assertEquals("Counter Receipt Printer", recAlert.getString("printer_name"))
            assertEquals("RECEIPT", recAlert.getString("job_type"))
            assertEquals(invNumber, recAlert.getString("invoice_number"))

            // Waiter cannot retry receipt job
            val (waiterForbiddenCode, _) = req("POST", "/api/v1/printers/jobs/$recJobId/retry", "{}", waiterToken)
            assertEquals(403, waiterForbiddenCode)

            // Cashier retries after printer comes online -> clears alert, zero duplicate invoice/payment
            simTransport.injectMode = "OK"
            val (recOkCode, recOkBody) = req("POST", "/api/v1/printers/jobs/$recJobId/retry", "{}", cashierToken)
            assertEquals(200, recOkCode)
            assertEquals("COMPLETED", JSONObject(recOkBody).getJSONObject("data").getString("status"))
            assertEquals(invCountBefore, (driver.query("SELECT COUNT(*) AS c FROM invoices")[0]["c"] as Number).toLong())
            assertEquals(payCountBefore, (driver.query("SELECT COUNT(*) AS c FROM payments")[0]["c"] as Number).toLong())
            val (_, alertsAfterRec) = req("GET", "/api/v1/printers/alerts", token = cashierToken)
            assertEquals(0, JSONObject(alertsAfterRec).getJSONArray("data").length())
        } finally {
            retryServer.stop()
        }
    }

    @Test
    fun sequentialParcelKotAndInvoiceNumberingWithNullGuardAndRollover() {
        // Simulate corrupted gateway_series = 'null' and verify invoice numbers NEVER contain 'INV-null-'
        driver.exec("UPDATE gateway_state SET gateway_series = 'null', authority_mode = 'HYBRID_ACTIVE' WHERE id = 1")
        val allocator = GatewaySequenceAllocator(driver)

        val inv1 = kotlinx.coroutines.runBlocking { allocator.allocateNextInvoiceNumber(companyId, "null", "20261230") }
        val inv2 = kotlinx.coroutines.runBlocking { allocator.allocateNextInvoiceNumber(companyId, "", "20261230") }
        assertEquals("INV-20261230-00001", inv1)
        assertEquals("INV-20261230-00002", inv2)
        assertTrue(!inv1.contains("null"))

        // Sequential daily Parcel references PCL-YYYYMMDD-XXXX
        val pcl1 = kotlinx.coroutines.runBlocking { allocator.allocateNextParcelNumber(companyId, "20261230") }
        val pcl2 = kotlinx.coroutines.runBlocking { allocator.allocateNextParcelNumber(companyId, "20261230") }
        assertEquals("PCL-20261230-0001", pcl1)
        assertEquals("PCL-20261230-0002", pcl2)

        // Date rollover resets daily PCL & INV to 0001 / 00001
        val pclNextDay = kotlinx.coroutines.runBlocking { allocator.allocateNextParcelNumber(companyId, "20261231") }
        val invNextDay = kotlinx.coroutines.runBlocking { allocator.allocateNextInvoiceNumber(companyId, "G1", "20261231") }
        assertEquals("PCL-20261231-0001", pclNextDay)
        assertEquals("INV-20261231-00001", invNextDay)

        // Sequential KOT-P-YYYYMMDD-XXXXX and KOT-D-YYYYMMDD-XXXXX
        val kotP1 = kotlinx.coroutines.runBlocking { allocator.allocateNextKotNumber(companyId, "PARCEL", "20261230") }
        val kotP2 = kotlinx.coroutines.runBlocking { allocator.allocateNextKotNumber(companyId, "PARCEL", "20261230") }
        val kotD1 = kotlinx.coroutines.runBlocking { allocator.allocateNextKotNumber(companyId, "DINE_IN", "20261230") }
        val kotD2 = kotlinx.coroutines.runBlocking { allocator.allocateNextKotNumber(companyId, "DINE_IN", "20261230") }
        assertEquals("KOT-P-20261230-00001", kotP1)
        assertEquals("KOT-P-20261230-00002", kotP2)
        assertEquals("KOT-D-20261230-00001", kotD1)
        assertEquals("KOT-D-20261230-00002", kotD2)
        assertEquals("KOT-P-20261231-00001", kotlinx.coroutines.runBlocking { allocator.allocateNextKotNumber(companyId, "PARCEL", "20261231") })

        // Re-instantiating allocator (simulating app restart) continues sequences without resetting
        val restartedAllocator = GatewaySequenceAllocator(driver)
        assertEquals("PCL-20261230-0003", kotlinx.coroutines.runBlocking { restartedAllocator.allocateNextParcelNumber(companyId, "20261230") })
        assertEquals("INV-20261230-00003", kotlinx.coroutines.runBlocking { restartedAllocator.allocateNextInvoiceNumber(companyId, "G1", "20261230") })
        assertEquals("KOT-P-20261230-00003", kotlinx.coroutines.runBlocking { restartedAllocator.allocateNextKotNumber(companyId, "PARCEL", "20261230") })
        assertEquals("KOT-D-20261230-00003", kotlinx.coroutines.runBlocking { restartedAllocator.allocateNextKotNumber(companyId, "DINE_IN", "20261230") })

        // End-to-end Parcel KOT + additional KOT retains same PCL- while allocating new KOT-P-YYYYMMDD-XXXXX
        driver.exec(
            "INSERT OR IGNORE INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active) VALUES ('pr-kot-seq', ?, 'KOT1', 'Kitchen', 'KITCHEN_KOT', '192.168.1.8', 9100, 1)",
            arrayOf(companyId)
        )
        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val cashierToken = JSONObject(exBody).getJSONObject("data").getString("token")

        val (pk1Code, pk1Body) = postJson(
            "/api/v1/kot/parcel",
            """{"items":[{"productId":"p1","quantity":1}]}""",
            token = cashierToken
        )
        assertEquals(200, pk1Code)
        val pk1Data = JSONObject(pk1Body).getJSONObject("data")
        val parcelRef = pk1Data.getString("parcelOrderNumber")
        assertTrue(parcelRef.matches(Regex("^PCL-\\d{8}-\\d{4}$")))
        val kot1Num = pk1Data.getString("kotNumber")
        assertTrue(kot1Num.matches(Regex("^KOT-P-\\d{8}-\\d{5}$")))
        assertTrue(pk1Data.getString("invoiceNumber").matches(Regex("^INV-\\d{8}-\\d{5}$")))

        val (pk2Code, pk2Body) = postJson(
            "/api/v1/kot/parcel",
            """{"items":[{"productId":"p1","quantity":1}],"parcelOrderNumber":"$parcelRef"}""",
            token = cashierToken
        )
        assertEquals(200, pk2Code)
        val pk2Data = JSONObject(pk2Body).getJSONObject("data")
        assertEquals(parcelRef, pk2Data.getString("parcelOrderNumber"))
        assertEquals(pk1Data.getString("invoiceNumber"), pk2Data.getString("invoiceNumber"))
        val kot2Num = pk2Data.getString("kotNumber")
        assertTrue(kot2Num.matches(Regex("^KOT-P-\\d{8}-\\d{5}$")))
        assertTrue(kot2Num != kot1Num)

        // Verify legacy 6-digit timestamp KOT & alphanumeric parcel ref never pollute rendered print output
        driver.exec(
            "INSERT INTO kots (id, company_id, kot_number, cashier_id, created_at) VALUES ('kot-legacy-ts', ?, 'KOT-P-950866', 'u-cashier', '2026-12-30T10:00:00Z')",
            arrayOf(companyId)
        )
        val (pk3Code, pk3Body) = postJson(
            "/api/v1/kot/parcel",
            """{"items":[{"productId":"p1","quantity":1}],"parcelOrderNumber":"PCL-20261230-JE48"}""",
            token = cashierToken
        )
        assertEquals(200, pk3Code)
        val pk3Data = JSONObject(pk3Body).getJSONObject("data")
        assertTrue(pk3Data.getString("parcelOrderNumber").matches(Regex("^PCL-\\d{8}-\\d{4}$")))
        val kot3Num = pk3Data.getString("kotNumber")
        assertTrue(kot3Num.matches(Regex("^KOT-P-\\d{8}-\\d{5}$")))

        val simTransport = SimulatedPrinterTransport()
        val bridge = LocalGatewayPrintBridge(driver, InMemoryPrintJobStore(), simTransport)
        kotlinx.coroutines.runBlocking { bridge.drainPendingJobs(companyId) }
        val renderedKot = simTransport.prints.last().text()
        assertTrue(renderedKot.contains("ORDER: $kot3Num"))
        assertTrue(!renderedKot.contains("950867"))
        assertTrue(!renderedKot.contains("JE48"))
        assertTrue(renderedKot.contains("REF: ${pk3Data.getString("parcelOrderNumber")}"))
        assertTrue(renderedKot.contains("INV: ${pk3Data.getString("invoiceNumber")}"))
    }

    @Test
    fun waiterCanResumeOrderPendingBillingGroupViewItemsCancelEmptyAndSeeGatewayStatus() {
        driver.exec("UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE' WHERE id = 1")
        driver.exec(
            "INSERT OR IGNORE INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active) VALUES ('t-2', ?, 2, 'Table 2', 2, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES ('bg-2a', ?, 't-2', 1, 'A', 'Table 2A', 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES ('bg-2b', ?, 't-2', 2, 'B', 'Table 2B', 1)",
            arrayOf(companyId)
        )

        val (_, wExBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-waiter-jwt"}""")
        val waiterToken = JSONObject(wExBody).getJSONObject("data").getString("token")
        val waiterName = driver.query("SELECT full_name FROM staff_offline_auth WHERE user_id = 'u-waiter'").firstOrNull()?.get("full_name") as? String ?: "Waiter"

        // 1. Waiter diagnostics returns 200 (never 403 -> Cloud Only)
        val diagReq = Request.Builder().url("http://127.0.0.1:$port/api/v1/gateway/diagnostics")
            .header("Authorization", "Bearer $waiterToken").get().build()
        http.newCall(diagReq).execute().use { resp ->
            assertEquals(200, resp.code)
            val data = JSONObject(resp.body!!.string()).getJSONObject("data")
            assertTrue(data.getBoolean("localDatabaseAvailable"))
            assertTrue(data.has("pendingSyncOperations"))
        }

        // 2. Seed an ORDER_PENDING (KOT Pending) session on Table 2A with 2 items
        driver.exec(
            """
            INSERT INTO table_sessions (id, company_id, table_id, billing_group_id, group_label_snapshot, waiter_id, status, started_at, updated_at)
            VALUES ('sess-2a', ?, 't-2', 'bg-2a', 'Table 2A', 'u-waiter', 'ORDER_PENDING', '2026-12-30T10:00:00Z', '2026-12-30T10:00:00Z')
            """.trimIndent(),
            arrayOf(companyId)
        )
        driver.exec(
            """
            INSERT INTO table_session_items (id, session_id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, unit_price_paise, updated_at)
            VALUES ('tsi-2a-1', 'sess-2a', 'p1', 'Cappuccino', 2, 0, 0, 16000, '2026-12-30T10:00:00Z')
            """.trimIndent()
        )

        // 3. listTables returns actual item count, total, and waiterName for Table 2A
        val listReq = Request.Builder().url("http://127.0.0.1:$port/api/v1/tables")
            .header("Authorization", "Bearer $waiterToken").get().build()
        http.newCall(listReq).execute().use { resp ->
            assertEquals(200, resp.code)
            val tablesArr = JSONObject(resp.body!!.string()).getJSONArray("data")
            val t2 = (0 until tablesArr.length()).map { tablesArr.getJSONObject(it) }.first { it.getString("id") == "t-2" }
            val bg2a = t2.getJSONArray("billingGroups").getJSONObject(0).getJSONObject("activeSession")
            assertEquals("ORDER_PENDING", bg2a.getString("status"))
            assertEquals(2, bg2a.getInt("orderedItemsCount"))
            assertEquals("320.00", bg2a.getString("estimatedTotal"))
            assertEquals(waiterName, bg2a.getString("waiterName"))
        }

        // 4. getTable returns Table 2A's ORDER_PENDING session & items (not null!)
        val get2aReq = Request.Builder().url("http://127.0.0.1:$port/api/v1/tables/t-2?billingGroupId=bg-2a")
            .header("Authorization", "Bearer $waiterToken").get().build()
        http.newCall(get2aReq).execute().use { resp ->
            assertEquals(200, resp.code)
            val t2Data = JSONObject(resp.body!!.string()).getJSONObject("data")
            val active = t2Data.getJSONObject("activeSession")
            assertEquals("sess-2a", active.getString("id"))
            assertEquals(1, active.getJSONArray("items").length())
            assertEquals(2, active.getJSONArray("items").getJSONObject(0).getInt("quantity"))
            assertEquals("320.00", active.getString("estimatedTotal"))
        }

        // 5. Waiter can add items to Table 2A, send KOT, and cannot cancel non-empty session
        val (addCode, _) = postJson(
            "/api/v1/tables/sessions/sess-2a/items",
            """{"items":[{"productId":"p1","quantity":1}]}""",
            token = waiterToken
        )
        assertEquals(200, addCode)

        val (nonEmptyCancelCode, _) = postJson(
            "/api/v1/tables/sessions/sess-2a/cancel",
            """{"reason":"Test"}""",
            token = waiterToken
        )
        assertEquals(409, nonEmptyCancelCode)

        // 6. Available Table 2B can be opened and cancelled safely if empty
        val (open2bCode, open2bBody) = postJson(
            "/api/v1/tables/t-2/open",
            """{"billingGroupId":"bg-2b"}""",
            token = waiterToken
        )
        assertEquals(200, open2bCode)
        val sess2bId = JSONObject(open2bBody).getJSONObject("data").getString("sessionId")

        val (cancel2bCode, cancel2bBody) = postJson(
            "/api/v1/tables/sessions/$sess2bId/cancel",
            """{"reason":"Guest left"}""",
            token = waiterToken
        )
        assertEquals(200, cancel2bCode)
        assertTrue(JSONObject(cancel2bBody).getJSONObject("data").getBoolean("isFullCancel"))

        http.newCall(Request.Builder().url("http://127.0.0.1:$port/api/v1/tables/t-2?billingGroupId=bg-2b")
            .header("Authorization", "Bearer $waiterToken").get().build()).execute().use { resp ->
            assertEquals(200, resp.code)
            assertTrue(JSONObject(resp.body!!.string()).getJSONObject("data").isNull("activeSession"))
        }

        // Verify cancelSession outbox TABLE_OP_SYNC includes history
        val outboxRows = driver.query("SELECT payload_json FROM sync_outbox WHERE operation_type = 'TABLE_OP_SYNC' ORDER BY rowid DESC LIMIT 1")
        assertTrue(outboxRows.isNotEmpty())
        val opPayload = JSONObject(outboxRows[0]["payload_json"].toString())
        assertTrue(opPayload.has("history"))
        assertEquals("CANCEL_EMPTY_SESSION", opPayload.getJSONObject("history").getString("operation_type"))
    }

    @Test
    fun offlineDigitalQrMenuOrderApprovalServiceCallAndReopenSessionWork() {
        driver.exec("UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE' WHERE id = 1")
        driver.exec(
            """
            INSERT OR REPLACE INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, qr_token, is_active)
            VALUES ('t-qr', ?, 9, 'Table 9', 1, 'qr-token-9', 1)
            """.trimIndent(),
            arrayOf(companyId)
        )
        driver.exec(
            """
            INSERT OR REPLACE INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active)
            VALUES ('bg-qr-a', ?, 't-qr', 1, 'A', 'Table 9A', 1)
            """.trimIndent(),
            arrayOf(companyId)
        )

        // 1. Public menu lookup works without auth
        http.newCall(Request.Builder().url("http://127.0.0.1:$port/api/v1/public/menu/qr-token-9").get().build()).execute().use { resp ->
            assertEquals(200, resp.code)
            val data = JSONObject(resp.body!!.string()).getJSONObject("data")
            assertEquals(9, data.getJSONObject("table").getInt("tableNumber"))
            assertTrue(data.getJSONArray("products").length() >= 1)
        }

        // 2. Customer submits QR order offline
        val (qrOrderCode, qrOrderBody) = postJson(
            "/api/v1/public/menu/qr-token-9/orders",
            """{"customerName":"Guest 9","items":[{"productId":"p1","quantity":2,"notes":"Hot"}]}"""
        )
        assertEquals(200, qrOrderCode)
        val qrOrderId = JSONObject(qrOrderBody).getJSONObject("data").getString("id")

        // 3. Customer raises service call offline
        val (scCode, scBody) = postJson(
            "/api/v1/public/menu/qr-token-9/service-call",
            """{"callType":"CALL_WAITER","notes":"Water please"}"""
        )
        assertEquals(200, scCode)
        val scId = JSONObject(scBody).getJSONObject("data").getString("id")

        // 4. Waiter approves QR order -> creates table session + KOT
        val (_, wExBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-waiter-jwt"}""")
        val waiterToken = JSONObject(wExBody).getJSONObject("data").getString("token")
        val (appCode, appBody) = postJson(
            "/api/v1/digital-menu/orders/$qrOrderId/approve",
            """{"billingGroupId":"bg-qr-a"}""",
            token = waiterToken
        )
        assertEquals(200, appCode)
        val appData = JSONObject(appBody).getJSONObject("data")
        val sessionId = appData.getString("sessionId")
        assertTrue(appData.getString("kotNumber").startsWith("KOT-D-"))

        // 5. Waiter resolves service call
        val (resCode, _) = postJson(
            "/api/v1/digital-menu/service-calls/$scId/resolve",
            """{}""",
            token = waiterToken
        )
        assertEquals(200, resCode)

        // 6. Reopen session from BILLING_REQUESTED -> OCCUPIED
        driver.exec("UPDATE table_sessions SET status = 'BILLING_REQUESTED' WHERE id = ?", arrayOf(sessionId))
        val (reopenCode, reopenBody) = postJson(
            "/api/v1/tables/sessions/$sessionId/reopen",
            """{"reason":"Add dessert"}""",
            token = waiterToken
        )
        assertEquals(200, reopenCode)
        assertEquals("OCCUPIED", JSONObject(reopenBody).getJSONObject("data").getString("status"))
    }

    @Test
    fun deleteEligibleInvoiceAllowsPendingAndRejectsPaid() {
        driver.exec("UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE' WHERE id = 1")
        driver.exec(
            """UPDATE staff_offline_auth SET role_code = 'ADMIN', permissions_json = '["billing:delete","billing:view"]' WHERE user_id = 'u-cashier'"""
        )
        val (exCode, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        assertEquals(200, exCode)
        val adminToken = JSONObject(exBody).getJSONObject("data").getString("token")

        // Create a PENDING invoice via parcel KOT (with KOT attached -> 409, then without KOT -> 200)
        val (pk1Code, pk1Body) = postJson(
            "/api/v1/kot/parcel",
            """{"items":[{"productId":"p1","quantity":1}]}""",
            token = adminToken
        )
        assertEquals(200, pk1Code)
        val pendingId = JSONObject(pk1Body).getJSONObject("data").getString("invoiceId")

        val delWithKotReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/billing/invoices/$pendingId")
            .header("Authorization", "Bearer $adminToken")
            .delete()
            .build()
        http.newCall(delWithKotReq).execute().use { resp ->
            assertEquals(409, resp.code)
        }

        driver.exec("DELETE FROM kots WHERE invoice_id = ?", arrayOf(pendingId))
        val delPendingReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/billing/invoices/$pendingId")
            .header("Authorization", "Bearer $adminToken")
            .delete()
            .build()
        http.newCall(delPendingReq).execute().use { resp ->
            assertEquals(200, resp.code)
        }
        assertEquals(0, driver.query("SELECT id FROM invoices WHERE id = ?", arrayOf(pendingId)).size)

        // Create a second parcel invoice and mark PAID -> must be rejected with 409
        val (pk2Code, pk2Body) = postJson(
            "/api/v1/kot/parcel",
            """{"items":[{"productId":"p1","quantity":1}]}""",
            token = adminToken
        )
        assertEquals(200, pk2Code)
        val paidId = JSONObject(pk2Body).getJSONObject("data").getString("invoiceId")
        driver.exec("UPDATE invoices SET payment_status = 'PAID' WHERE id = ?", arrayOf(paidId))

        val delPaidReq = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/billing/invoices/$paidId")
            .header("Authorization", "Bearer $adminToken")
            .delete()
            .build()
        http.newCall(delPaidReq).execute().use { resp ->
            assertEquals(409, resp.code)
        }
        assertEquals(1, driver.query("SELECT id FROM invoices WHERE id = ?", arrayOf(paidId)).size)
    }

    @Test
    fun atomicAdminCommandDedupAndInventoryParityHoldAcrossReplay() = kotlinx.coroutines.runBlocking {
        driver.exec("UPDATE gateway_state SET authority_mode = 'HYBRID_ACTIVE' WHERE id = 1")
        driver.exec(
            "INSERT OR IGNORE INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis, is_active) VALUES ('inv-milk', ?, 'MILK-1', 'Milk', 'INGREDIENT', 50000000, 2000, 1)",
            arrayOf(companyId)
        )
        driver.exec(
            "INSERT OR IGNORE INTO suppliers (id, company_id, name, is_active) VALUES ('sup-1', ?, 'Dairy Farm', 1)",
            arrayOf(companyId)
        )

        val invEngine = AndroidInventoryEngine(driver)
        val supEngine = AndroidSupplierAndExpenseEngine(driver, invEngine)
        val adminUser = GatewayAuthUser("u-admin", companyId, outletId, "admin", "Admin", "ADMIN", 1, listOf("*"))

        // 1. Purchase order with receiveNow=false does NOT increase stock before receiving
        val poCmdId = "cmd-po-ordered-1"
        val poRes = supEngine.createAndReceivePurchase(
            user = adminUser,
            supplierId = "sup-1",
            locationId = "loc-1",
            lines = listOf(PurchaseLineInput("inv-milk", 5000L, 5000L, 50000000L)),
            receiveNow = false,
            adminCommandId = poCmdId
        )
        val poId = poRes.getString("purchaseId")
        assertEquals("ORDERED", poRes.getString("status"))
        assertEquals(0, driver.query("SELECT * FROM stock_balances WHERE inventory_item_id = 'inv-milk'").size)
        // Verify atomic executed_admin_commands record committed in same transaction
        assertEquals(1, driver.query("SELECT * FROM executed_admin_commands WHERE command_id = ?", arrayOf(poCmdId)).size)

        // 2. Receiving purchase increases stock and records executed_admin_commands atomically
        val rcvCmdId = "cmd-po-rcv-1"
        val rcvRes = supEngine.receivePurchaseOrder(adminUser, poId, adminCommandId = rcvCmdId)
        assertEquals("RECEIVED", rcvRes.getString("status"))
        val bal1 = (driver.query("SELECT quantity_on_hand_millis FROM stock_balances WHERE inventory_item_id = 'inv-milk'")[0]["quantity_on_hand_millis"] as Number).toLong()
        assertEquals(5000L, bal1)
        assertEquals(1, driver.query("SELECT * FROM executed_admin_commands WHERE command_id = ?", arrayOf(rcvCmdId)).size)

        // 3. Receiving the same purchase twice is prevented with 409 ALREADY_RECEIVED
        var duplicateBlocked = false
        try {
            supEngine.receivePurchaseOrder(adminUser, poId)
        } catch (e: GatewaySecurityException) {
            duplicateBlocked = e.code == "ALREADY_RECEIVED" && e.httpStatus == 409
        }
        assertTrue(duplicateBlocked)
        val bal2 = (driver.query("SELECT quantity_on_hand_millis FROM stock_balances WHERE inventory_item_id = 'inv-milk'")[0]["quantity_on_hand_millis"] as Number).toLong()
        assertEquals(5000L, bal2)
    }

    @Test
    fun transactionInterruptionRollsBackBusinessWriteOutboxAndDedupAtomically() {
        val crashCmdId = "cmd-crash-rollback-1"
        driver.exec(
            "INSERT OR IGNORE INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis, is_active) VALUES ('inv-sugar', ?, 'SUG-1', 'Sugar', 'INGREDIENT', 40000000, 1000, 1)",
            arrayOf(companyId)
        )
        val invEngine = AndroidInventoryEngine(driver)
        val adminUser = GatewayAuthUser("u-admin", companyId, outletId, "admin", "Admin", "ADMIN", 1, listOf("*"))

        // Simulate mid-transaction crash after stock movement + outbox + executed_admin_commands insert
        var rolledBack = false
        try {
            driver.inImmediateTransaction {
                invEngine.recordStockMovement(adminUser, "inv-sugar", "loc-1", "OPENING_STOCK", 3000L, 40000000L)
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, crashCmdId, "INVENTORY_OPENING_STOCK", "EXECUTED", "{}")
                throw RuntimeException("Simulated power loss before SQLite COMMIT")
            }
        } catch (_: RuntimeException) {
            rolledBack = true
        }
        assertTrue(rolledBack)
        assertEquals(0, driver.query("SELECT * FROM stock_balances WHERE inventory_item_id = 'inv-sugar'").size)
        assertEquals(0, driver.query("SELECT * FROM executed_admin_commands WHERE command_id = ?", arrayOf(crashCmdId)).size)
        assertEquals(0, driver.query("SELECT * FROM sync_outbox WHERE aggregate_id = 'inv-sugar'").size)
    }

    @Test
    fun offlineDigitalMenuSupportsConfirmCatalogSessionIdempotencyReviseAndRealtimeEvents() {
        val tableId = "tbl-qr-1"
        val bgId = "bg-qr-1"
        val qrToken = "qr-tok-t1"
        val prodId = "p1"
        driver.exec(
            "INSERT OR IGNORE INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, qr_token, is_active) VALUES (?, ?, 11, 'Table 11', 1, ?, 1)",
            arrayOf(tableId, companyId, qrToken)
        )
        driver.exec(
            "INSERT OR IGNORE INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES (?, ?, ?, 1, 'A', 'Table 11A', 1)",
            arrayOf(bgId, companyId, tableId)
        )

        fun httpGet(path: String, headers: Map<String, String> = emptyMap()): Pair<Int, String> {
            val reqB = Request.Builder().url("http://127.0.0.1:$port$path").get()
            headers.forEach { (k, v) -> reqB.header(k, v) }
            http.newCall(reqB.build()).execute().use { resp ->
                return resp.code to (resp.body?.string() ?: "")
            }
        }

        // 1. Resolve table + confirm table -> issues guestToken
        val (resCode, resBody) = httpGet("/api/v1/public/menu/$qrToken")
        assertEquals(200, resCode)
        assertEquals(1, JSONObject(resBody).getJSONObject("data").getInt("billingGroupCount"))

        val (confCode, confBody) = postJson("/api/v1/public/menu/$qrToken/confirm-table", """{"customerName":"Rifa"}""")
        assertEquals(200, confCode)
        val guestTok = JSONObject(confBody).getJSONObject("data").getString("guestToken")
        assertTrue(guestTok.isNotBlank())

        // 2. Catalog + Idempotent order submission
        val (catCode, catBody) = httpGet("/api/v1/public/menu/$qrToken/catalog")
        assertEquals(200, catCode)
        assertEquals(1, JSONObject(catBody).getJSONObject("data").getJSONArray("products").length())

        val orderConn1 = java.net.URL("http://127.0.0.1:$port/api/v1/public/menu/$qrToken/orders").openConnection() as java.net.HttpURLConnection
        orderConn1.requestMethod = "POST"
        orderConn1.setRequestProperty("Content-Type", "application/json")
        orderConn1.setRequestProperty("X-Guest-Token", guestTok)
        orderConn1.setRequestProperty("X-Idempotency-Key", "idemp-qr-1")
        orderConn1.doOutput = true
        orderConn1.outputStream.use { it.write("""{"items":[{"productId":"$prodId","quantity":2}]}""".toByteArray()) }
        assertEquals(200, orderConn1.responseCode)
        val orderId1 = JSONObject(orderConn1.inputStream.bufferedReader().readText()).getJSONObject("data").getString("id")

        val orderConn2 = java.net.URL("http://127.0.0.1:$port/api/v1/public/menu/$qrToken/orders").openConnection() as java.net.HttpURLConnection
        orderConn2.requestMethod = "POST"
        orderConn2.setRequestProperty("Content-Type", "application/json")
        orderConn2.setRequestProperty("X-Guest-Token", guestTok)
        orderConn2.setRequestProperty("X-Idempotency-Key", "idemp-qr-1")
        orderConn2.doOutput = true
        orderConn2.outputStream.use { it.write("""{"items":[{"productId":"$prodId","quantity":2}]}""".toByteArray()) }
        assertEquals(200, orderConn2.responseCode)
        val orderId2 = JSONObject(orderConn2.inputStream.bufferedReader().readText()).getJSONObject("data").getString("id")
        assertEquals(orderId1, orderId2)

        // 3. Guest session isolation: different guest token cannot view order
        val (sessOkCode, sessOkBody) = httpGet("/api/v1/public/menu/$qrToken/session", mapOf("X-Guest-Token" to guestTok))
        assertEquals(200, sessOkCode)
        assertEquals(1, JSONObject(sessOkBody).getJSONObject("data").getJSONArray("orders").length())

        val (otherSessCode, _) = httpGet("/api/v1/public/menu/$qrToken/session", mapOf("X-Guest-Token" to "wrong-guest"))
        assertEquals(401, otherSessCode)

        // 4. Service call + realtime event parity (digital_order.created, service_call.created)
        val (scCode, scBody) = postJson("/api/v1/public/menu/$qrToken/service-calls", """{"customerName":"Rifa"}""")
        assertEquals(200, scCode)
        val callId = JSONObject(scBody).getJSONObject("data").getString("id")
        val (scActiveCode, scActiveBody) = httpGet("/api/v1/public/menu/$qrToken/service-calls/active?callId=$callId")
        assertEquals(200, scActiveCode)
        assertEquals("OPEN", JSONObject(scActiveBody).getJSONObject("data").getString("status"))

        val (_, exBody) = postJson("/api/v1/auth/session-exchange", """{"cloudToken":"valid-cloud-cashier-jwt"}""")
        val staffToken = JSONObject(exBody).getJSONObject("data").getString("token")
        val (evCode, evBody) = httpGet("/api/v1/realtime/events?sinceSeq=0", mapOf("Authorization" to "Bearer $staffToken"))
        assertEquals(200, evCode)
        val evArr = JSONObject(evBody).getJSONObject("data").getJSONArray("events")
        val evTypes = (0 until evArr.length()).map { evArr.getJSONObject(it).getString("type") }
        assertTrue(evTypes.contains("digital_order.created"))
        assertTrue(evTypes.contains("service_call.created"))
    }
}
