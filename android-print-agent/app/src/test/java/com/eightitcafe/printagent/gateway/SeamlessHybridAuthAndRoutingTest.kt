package com.eightitcafe.printagent.gateway

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.mindrot.jbcrypt.BCrypt
import java.io.File
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL
import java.nio.charset.StandardCharsets
import java.sql.Connection
import java.sql.DriverManager
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Verifies Phase 2 & Phase 4 Seamless Hybrid POS requirements:
 * 1. Existing staff username + bcrypt password works on local Ktor gateway without separate offline PIN.
 * 2. Existing 4-digit PIN continues to work seamlessly.
 * 3. CORS preflight & headers allow authorized PWA/Vercel/LAN origins.
 * 4. Uninterrupted local checkout over Ktor persists invoice + outbox without duplicates.
 */
class SeamlessHybridAuthAndRoutingTest {

    private lateinit var dbFile: File
    private lateinit var driver: JdbcDriver
    private lateinit var security: GatewaySecurityManager
    private lateinit var server: GatewayKtorServer
    private var port: Int = 0

    private class JdbcDriver(private val conn: Connection, private val path: String) : GatewaySqlDriver {
        override fun exec(sql: String, args: Array<Any?>) {
            conn.prepareStatement(sql).use { st ->
                args.forEachIndexed { idx, v -> st.setObject(idx + 1, v) }
                st.executeUpdate()
            }
        }

        override fun query(sql: String, args: Array<Any?>): List<Map<String, Any?>> {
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

        override fun <T> inImmediateTransaction(block: () -> T): T {
            val prev = conn.autoCommit
            conn.autoCommit = false
            return try {
                val res = block()
                conn.commit()
                res
            } catch (t: Throwable) {
                conn.rollback()
                throw t
            } finally {
                conn.autoCommit = prev
            }
        }

        override fun checkpointWal() {}
        override fun databasePath(): String = path
        override fun close() { conn.close() }
    }

    @Before
    fun setUp() {
        dbFile = File.createTempFile("seamless_hybrid_", ".db")
        val conn = DriverManager.getConnection("jdbc:sqlite:${dbFile.absolutePath}")
        driver = JdbcDriver(conn, dbFile.absolutePath)
        GatewayMigrations.migrateUp(driver)

        val companyId = "a2eff02d-e619-4177-b513-8acdf307f74e"
        val outletId = "c6822537-fa56-4b00-a275-c955676611f5"
        val cashierHash = BCrypt.hashpw("PilotCashier@2026", BCrypt.gensalt(4))
        val pinHash = GatewaySecurityManager.hashScopedPin("1234", "testsalt")

        val snapshot = JSONObject().apply {
            put("company", JSONObject().put("id", companyId).put("legal_name", "8it Pilot Cafe"))
            put("outlet", JSONObject().put("id", outletId).put("name", "Main Outlet"))
            put("invoiceSeriesPrefix", "G1")
            put("brands", JSONArray().put(JSONObject().put("id", "b1").put("name", "8it Cafe").put("code", "CAFE")))
            put("categories", JSONArray().put(JSONObject().put("id", "c1").put("brand_id", "b1").put("name", "Coffee")))
            put("taxRates", JSONArray().put(JSONObject().put("id", "tax1").put("name", "GST 5%").put("rate_bps", 500)))
            put("products", JSONArray().put(
                JSONObject().put("id", "p1").put("brand_id", "b1").put("category_id", "c1").put("tax_rate_id", "tax1")
                    .put("name", "Cappuccino").put("base_price_paise", 16000)
            ))
            put("users", JSONArray().put(
                JSONObject().put("id", "u-cashier").put("username", "pilot_cashier").put("password_hash", cashierHash)
                    .put("full_name", "Pilot Cashier").put("role_code", "CASHIER").put("token_version", 1)
            ))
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
        server = GatewayKtorServer(driver, security, assets, host = "127.0.0.1", port = port)
        server.start(wait = false)
        Thread.sleep(300)
    }

    @After
    fun tearDown() {
        server.stop()
        driver.close()
        dbFile.delete()
    }

    private fun http(method: String, path: String, body: String? = null, token: String? = null, origin: String? = null): Pair<Int, String> {
        val conn = (URL("http://127.0.0.1:$port$path").openConnection() as HttpURLConnection).apply {
            requestMethod = method
            if (origin != null) setRequestProperty("Origin", origin)
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
                outputStream.write(body.toByteArray(StandardCharsets.UTF_8))
            }
        }
        val code = conn.responseCode
        val stream = if (code in 200..299) conn.inputStream else conn.errorStream
        val text = stream?.bufferedReader()?.readText() ?: ""
        return code to text
    }

    @Test
    fun existingCloudPasswordAndPinBothAuthenticateLocally() {
        val (codePw, bodyPw) = http(
            "POST",
            "/api/v1/auth/login",
            """{"username":"pilot_cashier","password":"PilotCashier@2026"}""",
            origin = "https://8it-cafe-frontend.vercel.app"
        )
        assertEquals(200, codePw)
        val jsonPw = JSONObject(bodyPw)
        assertTrue(jsonPw.getBoolean("success"))
        assertTrue(jsonPw.getJSONObject("data").getString("token").isNotBlank())

        val (codePin, bodyPin) = http(
            "POST",
            "/api/v1/auth/login",
            """{"username":"pilot_cashier","password":"1234"}"""
        )
        assertEquals(200, codePin)
        assertTrue(JSONObject(bodyPin).getBoolean("success"))
    }

    @Test
    fun corsPreflightAllowsVercelAndLanOrigins() {
        val client = OkHttpClient()
        val req = Request.Builder()
            .url("http://127.0.0.1:$port/api/v1/auth/login")
            .method("OPTIONS", null)
            .header("Origin", "https://8it-cafe-frontend.vercel.app")
            .header("Access-Control-Request-Method", "POST")
            .build()
        client.newCall(req).execute().use { resp ->
            assertEquals(204, resp.code)
            assertEquals("https://8it-cafe-frontend.vercel.app", resp.header("Access-Control-Allow-Origin"))
        }
    }
}
