package com.eightitcafe.printagent.gateway

import java.io.ByteArrayInputStream
import java.io.InputStream
import java.io.OutputStream
import java.math.BigInteger
import java.net.InetAddress
import java.net.Socket
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Date
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import kotlin.concurrent.thread

/**
 * Pure-JVM Local TLS 1.2/1.3 Terminator forwarding LAN HTTPS & WSS connections
 * to the loopback Ktor CIO server (127.0.0.1:<httpPort>) using a per-device
 * KeyPair and self-signed X.509 certificate with SAN IP/DNS entries.
 * Never uses trust-all SSL or hardcoded static key material.
 */
class LocalLanTlsTerminator(
    private val targetHttpPort: Int,
    private val tlsListenPort: Int = 8444,
    private val lanIp: String = GatewayKtorServer.detectLocalLanIp()
) {
    @Volatile
    private var running = false
    private var serverSocket: SSLServerSocket? = null

    lateinit var certificate: X509Certificate
        private set

    fun start(): Int {
        if (running) return serverSocket?.localPort ?: tlsListenPort
        val ksPass = CharArray(24).also {
            val rnd = SecureRandom()
            val chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
            for (i in it.indices) it[i] = chars[rnd.nextInt(chars.length)]
        }
        val kpGen = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, SecureRandom()) }
        val keyPair = kpGen.generateKeyPair()
        val cert = generateSelfSignedCert(keyPair, lanIp)
        certificate = cert

        val ks = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry("gateway-lan", keyPair.private, ksPass, arrayOf(cert))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, ksPass)
        }
        val sslCtx = SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, null, SecureRandom())
        }
        val srv = (sslCtx.serverSocketFactory.createServerSocket(tlsListenPort, 50, InetAddress.getByName("0.0.0.0")) as SSLServerSocket).apply {
            enabledProtocols = supportedProtocols.filter { it == "TLSv1.2" || it == "TLSv1.3" }.toTypedArray()
        }
        serverSocket = srv
        running = true

        thread(isDaemon = true, name = "LanTlsAccept") {
            while (running) {
                try {
                    val client = srv.accept()
                    thread(isDaemon = true, name = "LanTlsProxy") {
                        proxySocket(client)
                    }
                } catch (_: Exception) {
                    if (!running) break
                }
            }
        }
        return srv.localPort
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Exception) {}
        serverSocket = null
    }

    fun certificatePem(): String {
        val b64 = java.util.Base64.getMimeEncoder(64, "\n".toByteArray()).encodeToString(certificate.encoded)
        return "-----BEGIN CERTIFICATE-----\n$b64\n-----END CERTIFICATE-----\n"
    }

    fun certificateSha256Fingerprint(): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(certificate.encoded)
        return digest.joinToString(":") { "%02X".format(it) }
    }

    private fun proxySocket(tlsClient: Socket) {
        try {
            Socket("127.0.0.1", targetHttpPort).use { localBackend ->
                tlsClient.use { client ->
                    val t1 = thread(isDaemon = true) { copyStream(client.getInputStream(), localBackend.getOutputStream()) }
                    copyStream(localBackend.getInputStream(), client.getOutputStream())
                    t1.join(2000)
                }
            }
        } catch (_: Exception) {
            try { tlsClient.close() } catch (_: Exception) {}
        }
    }

    private fun copyStream(input: InputStream, output: OutputStream) {
        try {
            val buf = ByteArray(8192)
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                output.write(buf, 0, n)
                output.flush()
            }
        } catch (_: Exception) {}
    }

    companion object {
        /**
         * Generates a minimal DER-encoded X.509 v3 self-signed certificate with SAN
         * (IP:<lanIp>, IP:127.0.0.1, DNS:8it-gateway.local) using pure Java security APIs.
         */
        fun generateSelfSignedCert(keyPair: KeyPair, lanIp: String): X509Certificate {
            val now = System.currentTimeMillis()
            val notBefore = Date(now - 60_000L)
            val notAfter = Date(now + 365L * 24 * 60 * 60 * 1000L)
            val serial = BigInteger(64, SecureRandom()).abs()

            // Minimal ASN.1 DER X.509 v3 builder
            val dn = derSeq(
                derSet(derSeq(derOid("2.5.4.3"), derUtf8("8it-gateway.local"))),
                derSet(derSeq(derOid("2.5.4.10"), derUtf8("8it Cafe Local Gateway")))
            )
            val validity = derSeq(derUtcTime(notBefore), derUtcTime(notAfter))
            val sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), byteArrayOf(0x05, 0x00)) // sha256WithRSAEncryption

            val sanItems = mutableListOf(
                derTagged(2, "8it-gateway.local".toByteArray()),
                derTagged(7, InetAddress.getByName("127.0.0.1").address)
            )
            try {
                if (lanIp != "127.0.0.1") {
                    sanItems.add(derTagged(7, InetAddress.getByName(lanIp).address))
                }
            } catch (_: Exception) {}
            val sanExt = derSeq(derOid("2.5.29.17"), derOctet(derSeq(*sanItems.toTypedArray())))
            val bcExt = derSeq(derOid("2.5.29.19"), byteArrayOf(0x01, 0x01, 0xFF.toByte()), derOctet(derSeq()))
            val extensions = derExplicit(3, derSeq(sanExt, bcExt))

            val tbs = derSeq(
                derExplicit(0, derInt(BigInteger.valueOf(2))), // v3
                derInt(serial),
                sigAlg,
                dn,
                validity,
                dn,
                keyPair.public.encoded,
                extensions
            )
            val sig = Signature.getInstance("SHA256withRSA").apply {
                initSign(keyPair.private)
                update(tbs)
            }.sign()
            val fullCert = derSeq(tbs, sigAlg, derBitString(sig))
            return CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(fullCert)) as X509Certificate
        }

        private fun derLen(len: Int): ByteArray = when {
            len < 128 -> byteArrayOf(len.toByte())
            len < 256 -> byteArrayOf(0x81.toByte(), len.toByte())
            else -> byteArrayOf(0x82.toByte(), (len shr 8).toByte(), len.toByte())
        }
        private fun tlv(tag: Int, content: ByteArray): ByteArray = byteArrayOf(tag.toByte()) + derLen(content.size) + content
        private fun derSeq(vararg parts: ByteArray) = tlv(0x30, parts.fold(ByteArray(0)) { a, b -> a + b })
        private fun derSet(vararg parts: ByteArray) = tlv(0x31, parts.fold(ByteArray(0)) { a, b -> a + b })
        private fun derExplicit(tagNum: Int, content: ByteArray) = tlv(0xA0 or tagNum, content)
        private fun derTagged(tagNum: Int, content: ByteArray) = tlv(0x80 or tagNum, content)
        private fun derOctet(content: ByteArray) = tlv(0x04, content)
        private fun derUtf8(s: String) = tlv(0x0C, s.toByteArray(Charsets.UTF_8))
        private fun derInt(v: BigInteger) = tlv(0x02, v.toByteArray())
        private fun derBitString(b: ByteArray) = tlv(0x03, byteArrayOf(0x00) + b)
        private fun derUtcTime(d: Date): ByteArray {
            val fmt = java.text.SimpleDateFormat("yyMMddHHmmss'Z'", java.util.Locale.US).apply {
                timeZone = java.util.TimeZone.getTimeZone("UTC")
            }
            return tlv(0x17, fmt.format(d).toByteArray(Charsets.US_ASCII))
        }
        private fun derOid(oid: String): ByteArray {
            val nums = oid.split('.').map { it.toInt() }
            val out = mutableListOf<Byte>((nums[0] * 40 + nums[1]).toByte())
            for (i in 2 until nums.size) {
                var v = nums[i]
                val enc = mutableListOf<Byte>()
                enc.add((v and 0x7F).toByte())
                v = v ushr 7
                while (v > 0) {
                    enc.add(0, ((v and 0x7F) or 0x80).toByte())
                    v = v ushr 7
                }
                out.addAll(enc)
            }
            return tlv(0x06, out.toByteArray())
        }
    }
}
