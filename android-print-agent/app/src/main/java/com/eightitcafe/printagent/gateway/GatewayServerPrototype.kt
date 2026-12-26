package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStream
import java.math.BigDecimal
import java.math.RoundingMode
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Phase A Feasibility Prototype:
 * Proves an embedded zero-NDK Kotlin HTTP/1.1 + RFC-6455 WebSocket server +
 * Mutex-serialized atomic transaction/outbox engine + paise-exact GST parity
 * can run inside the existing Android Print Agent APK (API 29+).
 */
data class TaxLineInput(
    val unitPricePaise: Long,
    val quantity: Int,
    val gstRateBps: Int, // e.g. 500 = 5.00%
    val isInterstate: Boolean = false
)

data class TaxSummaryResult(
    val taxablePaise: Long,
    val cgstPaise: Long,
    val sgstPaise: Long,
    val igstPaise: Long,
    val grandTotalPaise: Long
)

object ParityTaxEngine {
    fun calculate(lines: List<TaxLineInput>): TaxSummaryResult {
        var taxable = 0L
        var cgst = 0L
        var sgst = 0L
        var igst = 0L
        for (line in lines) {
            val lineTaxable = line.unitPricePaise * line.quantity
            taxable += lineTaxable
            val totalTax = BigDecimal(lineTaxable)
                .multiply(BigDecimal(line.gstRateBps))
                .divide(BigDecimal(10000), 0, RoundingMode.HALF_UP)
                .toLong()
            if (line.isInterstate) {
                igst += totalTax
            } else {
                val half = totalTax / 2L
                cgst += half
                sgst += (totalTax - half)
            }
        }
        val grand = taxable + cgst + sgst + igst
        return TaxSummaryResult(taxable, cgst, sgst, igst, grand)
    }
}

class InMemoryTransactionalOutboxPrototype {
    private val writeMutex = Mutex()
    private var invoiceSeq = 0L
    private var outboxSeq = 0L
    val invoices = mutableListOf<JSONObject>()
    val outbox = mutableListOf<JSONObject>()

    suspend fun commitInvoiceWithOutbox(
        gatewayShortId: String,
        dateStamp: String,
        lines: List<TaxLineInput>,
        failBeforeCommit: Boolean = false
    ): JSONObject = writeMutex.withLock {
        val nextInvSeq = invoiceSeq + 1
        val nextObSeq = outboxSeq + 1
        val tax = ParityTaxEngine.calculate(lines)
        val invoiceId = UUID.randomUUID().toString()
        val invoiceNumber = "GW-$gatewayShortId-$dateStamp-${nextInvSeq.toString().padStart(5, '0')}"

        if (failBeforeCommit) {
            throw IllegalStateException("Simulated mid-transaction failure")
        }

        val inv = JSONObject().apply {
            put("id", invoiceId)
            put("invoice_number", invoiceNumber)
            put("grand_total_paise", tax.grandTotalPaise)
        }
        val ob = JSONObject().apply {
            put("operation_id", UUID.randomUUID().toString())
            put("operation_seq", nextObSeq)
            put("operation_type", "INVOICE_BUNDLE_SYNC")
            put("aggregate_id", invoiceId)
        }

        invoices.add(inv)
        outbox.add(ob)
        invoiceSeq = nextInvSeq
        outboxSeq = nextObSeq
        inv
    }
}

class GatewayServerPrototype(private val port: Int = 0) {
    private var serverSocket: ServerSocket? = null
    private val running = AtomicBoolean(false)
    private val executor = Executors.newCachedThreadPool()
    private val wsClients = CopyOnWriteArrayList<OutputStream>()

    val boundPort: Int
        get() = serverSocket?.localPort ?: -1

    fun start() {
        if (running.getAndSet(true)) return
        val ss = ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        executor.submit {
            while (running.get()) {
                try {
                    val socket = ss.accept()
                    executor.submit { handleClient(socket) }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }
    }

    fun broadcastWsText(message: String) {
        val payload = message.toByteArray(Charsets.UTF_8)
        val frame = ByteArray(2 + payload.size)
        frame[0] = 0x81.toByte()
        frame[1] = payload.size.toByte()
        System.arraycopy(payload, 0, frame, 2, payload.size)
        for (out in wsClients) {
            try {
                synchronized(out) {
                    out.write(frame)
                    out.flush()
                }
            } catch (_: Exception) {
                wsClients.remove(out)
            }
        }
    }

    private fun handleClient(socket: Socket) {
        try {
            val reader = BufferedReader(InputStreamReader(socket.getInputStream()))
            val out = socket.getOutputStream()
            val requestLine = reader.readLine() ?: return
            val parts = requestLine.split(" ")
            val path = parts.getOrNull(1) ?: "/"

            val headers = mutableMapOf<String, String>()
            while (true) {
                val line = reader.readLine() ?: break
                if (line.isEmpty()) break
                val idx = line.indexOf(':')
                if (idx > 0) {
                    headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                }
            }

            if (path == "/ws" && headers["upgrade"]?.equals("websocket", ignoreCase = true) == true) {
                val key = headers["sec-websocket-key"] ?: return
                val accept = Base64.getEncoder().encodeToString(
                    MessageDigest.getInstance("SHA-1")
                        .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").toByteArray())
                )
                val resp = "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    "Sec-WebSocket-Accept: $accept\r\n\r\n"
                out.write(resp.toByteArray(Charsets.UTF_8))
                out.flush()
                wsClients.add(out)
                return
            }

            val (status, contentType, body) = when (path) {
                "/api/v1/health" -> Triple(200, "application/json", """{"success":true,"data":{"status":"healthy","runtime":"ANDROID_GATEWAY_PROTOTYPE"}}""")
                "/gateway-runtime.js" -> Triple(200, "application/javascript", """window.__8IT_GATEWAY_RUNTIME__={sameOrigin:true,mode:"LOCAL_GATEWAY"};""")
                else -> Triple(404, "application/json", """{"success":false,"error":{"code":"NOT_FOUND"}}""")
            }
            val bodyBytes = body.toByteArray(Charsets.UTF_8)
            val resp = "HTTP/1.1 $status OK\r\nContent-Type: $contentType\r\nContent-Length: ${bodyBytes.size}\r\nConnection: close\r\n\r\n"
            out.write(resp.toByteArray(Charsets.UTF_8))
            out.write(bodyBytes)
            out.flush()
            socket.close()
        } catch (_: Exception) {
            try { socket.close() } catch (_: Exception) {}
        }
    }

    fun stop() {
        running.set(false)
        try { serverSocket?.close() } catch (_: Exception) {}
        wsClients.clear()
        executor.shutdownNow()
    }
}
