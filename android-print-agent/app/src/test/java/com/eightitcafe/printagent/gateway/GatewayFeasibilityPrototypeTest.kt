package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

class GatewayFeasibilityPrototypeTest {

    @Test
    fun `embedded HTTP and WebSocket prototype serves health, runtime script, and broadcasts WS events`() {
        val server = GatewayServerPrototype(0)
        server.start()
        try {
            val client = OkHttpClient()
            val healthRes = client.newCall(
                Request.Builder().url("http://127.0.0.1:${server.boundPort}/api/v1/health").build()
            ).execute()
            assertEquals(200, healthRes.code)
            assertTrue(healthRes.body!!.string().contains("ANDROID_GATEWAY_PROTOTYPE"))

            val rtRes = client.newCall(
                Request.Builder().url("http://127.0.0.1:${server.boundPort}/gateway-runtime.js").build()
            ).execute()
            assertEquals(200, rtRes.code)
            assertTrue(rtRes.body!!.string().contains("sameOrigin:true"))

            val latch = CountDownLatch(1)
            var received: String? = null
            val ws = client.newWebSocket(
                Request.Builder().url("ws://127.0.0.1:${server.boundPort}/ws").build(),
                object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        server.broadcastWsText("""{"type":"table.updated","table":1}""")
                    }
                    override fun onMessage(webSocket: WebSocket, text: String) {
                        received = text
                        latch.countDown()
                    }
                }
            )
            assertTrue("Expected WS broadcast message", latch.await(3, TimeUnit.SECONDS))
            assertTrue(received!!.contains("table.updated"))
            ws.close(1000, "done")
        } finally {
            server.stop()
        }
    }

    @Test
    fun `16 concurrent invoice commits produce collision-free sequences, atomic outbox, rollback safety, and GST parity`() = runBlocking {
        val engine = InMemoryTransactionalOutboxPrototype()

        // 1. Mid-transaction rollback leaves zero orphaned invoices or outbox entries
        var rolledBack = false
        try {
            engine.commitInvoiceWithOutbox("GW01", "20261226", listOf(TaxLineInput(15000, 2, 500)), failBeforeCommit = true)
        } catch (_: IllegalStateException) {
            rolledBack = true
        }
        assertTrue(rolledBack)
        assertEquals(0, engine.invoices.size)
        assertEquals(0, engine.outbox.size)

        // 2. 16 concurrent waiter/cashier commits
        val jobs = (1..16).map {
            async {
                engine.commitInvoiceWithOutbox(
                    "GW01",
                    "20261226",
                    listOf(TaxLineInput(unitPricePaise = 15000, quantity = 2, gstRateBps = 500))
                )
            }
        }
        val results = jobs.awaitAll()
        assertEquals(16, results.size)
        assertEquals(16, engine.invoices.size)
        assertEquals(16, engine.outbox.size)

        val numbers = results.map { it.getString("invoice_number") }.toSet()
        assertEquals(16, numbers.size)
        assertTrue(numbers.contains("GW-GW01-20261226-00001"))
        assertTrue(numbers.contains("GW-GW01-20261226-00016"))
        // 300.00 + 5% GST (15.00) = 315.00 (31500 paise)
        assertEquals(31500L, results.first().getLong("grand_total_paise"))
    }
}
