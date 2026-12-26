package com.eightitcafe.printagent.gateway

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import java.security.KeyStore
import java.time.Instant
import java.time.temporal.ChronoUnit
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

class PhaseFSecurityAndTlsTest {

    private fun freePort(): Int = ServerSocket(0).use { it.localPort }

    @Test
    fun `pbkdf2 recovery key enforces 12-char minimum and 210k iterations`() {
        assertEquals(210_000, GatewayBackupManager.PBKDF2_ITERATIONS)
        var rejected = false
        try {
            GatewayBackupManager.deriveRecoveryKey("short", "salt".toByteArray())
        } catch (e: GatewaySecurityException) {
            rejected = e.code == "WEAK_RECOVERY_PASSPHRASE"
        }
        assertTrue(rejected)
        val key = GatewayBackupManager.deriveRecoveryKey("StrongCafeRecovery2026!", "salt".toByteArray())
        assertEquals(32, key.size)
    }

    @Test
    fun `lan tls terminator serves https and wss with pinned cert and rejects untrusted clients`() {
        val dbFile = File.createTempFile("phase_f_tls_", ".db").apply { deleteOnExit() }
        val driver = JdbcGatewaySqlDriver(dbFile)
        GatewayMigrations.migrateUp(driver)
        val now = Instant.now().toString()
        val future = Instant.now().plus(7, ChronoUnit.DAYS).toString()
        driver.exec(
            "INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, gateway_series, cloud_base_url, authority_mode, updated_at) VALUES (1, 'gw-f1', 'comp-f1', 'outlet-f1', 'Tab', 'G1', 'https://example.com', 'HYBRID_ACTIVE', ?)",
            arrayOf(now)
        )
        driver.exec(
            "INSERT INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-w', 'comp-f1', 'outlet-f1', 'waiter1', 'Waiter', 'WAITER', 1, ?, ?, 0, ?)",
            arrayOf(GatewaySecurityManager.hashScopedPin("2222", "s1"), future, now)
        )

        val sec = GatewaySecurityManager(driver) { "phase-f-jwt-secret-32-bytes-min!!".toByteArray() }
        val httpPort = freePort()
        val tls = LocalLanTlsTerminator(httpPort, 0, "127.0.0.1")
        val tlsPort = tls.start()
        val server = GatewayKtorServer(
            driver, sec,
            object : FrontendAssetProvider { override fun loadAsset(relativePath: String) = null },
            "127.0.0.1", httpPort,
            caCertificatePemProvider = { tls.certificatePem() }
        )
        server.start(wait = false)

        try {
            // 1. Default untrusted client MUST reject self-signed cert
            val untrusted = OkHttpClient()
            var handshakeFailed = false
            try {
                untrusted.newCall(Request.Builder().url("https://127.0.0.1:$tlsPort/api/v1/health").build()).execute().close()
            } catch (_: SSLHandshakeException) {
                handshakeFailed = true
            }
            assertTrue("Untrusted client must reject local TLS cert", handshakeFailed)

            // 2. Client trusting ONLY the generated per-device cert MUST succeed for HTTPS & WSS
            val trustKs = KeyStore.getInstance(KeyStore.getDefaultType()).apply {
                load(null, null)
                setCertificateEntry("gw", tls.certificate)
            }
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(trustKs) }
            val tm = tmf.trustManagers.first { it is X509TrustManager } as X509TrustManager
            val sslCtx = SSLContext.getInstance("TLS").apply { init(null, arrayOf(tm), null) }
            val pinnedClient = OkHttpClient.Builder()
                .sslSocketFactory(sslCtx.socketFactory, tm)
                .build()

            pinnedClient.newCall(Request.Builder().url("https://127.0.0.1:$tlsPort/api/v1/health").build()).execute().use { resp ->
                assertEquals(200, resp.code)
                assertTrue(resp.body!!.string().contains("LOCAL_GATEWAY"))
            }

            pinnedClient.newCall(Request.Builder().url("https://127.0.0.1:$tlsPort/api/v1/gateway/ca-cert").build()).execute().use { resp ->
                assertEquals(200, resp.code)
                assertTrue(resp.body!!.string().contains("BEGIN CERTIFICATE"))
            }

            val (jwt, _) = sec.authenticateOfflinePin("waiter1", "2222", "comp-f1")
            val latch = CountDownLatch(1)
            val ws = pinnedClient.newWebSocket(
                Request.Builder().url("wss://127.0.0.1:$tlsPort/ws?ticket=$jwt").build(),
                object : WebSocketListener() {
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (text.contains("connected")) latch.countDown()
                    }
                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        fail("WSS failed: ${t.message}")
                    }
                }
            )
            assertTrue(latch.await(5, TimeUnit.SECONDS))
            ws.close(1000, "done")
        } finally {
            tls.stop()
            server.stop()
            driver.close()
        }
    }
}
