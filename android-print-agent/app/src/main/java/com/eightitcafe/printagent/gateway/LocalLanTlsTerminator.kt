package com.eightitcafe.printagent.gateway

import java.io.ByteArrayInputStream
import java.io.File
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
import java.util.concurrent.ExecutorService
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.SSLSocket
import kotlin.concurrent.thread

/**
 * Pure-JVM Local TLS 1.2/1.3 Terminator forwarding LAN HTTPS & WSS connections
 * to the loopback Ktor CIO server (127.0.0.1:<httpPort>) using a persistent
 * per-device Gateway Root CA and a dynamically signed LAN server certificate
 * with SAN IP/DNS + ExtendedKeyUsage(serverAuth).
 * Never uses trust-all SSL or crashes on failed/stalled client handshakes.
 */
class LocalLanTlsTerminator(
    private val targetHttpPort: Int,
    private val tlsListenPort: Int = 8444,
    @Volatile private var lanIp: String = GatewayKtorServer.detectLocalLanIp(),
    private val caKeyStoreFile: File? = null
) {
    @Volatile
    private var running = false
    private var serverSocket: SSLServerSocket? = null
    private var executor: ExecutorService? = null
    private val sslContextRef = AtomicReference<SSLContext>()

    private lateinit var caKeyPair: KeyPair
    lateinit var certificate: X509Certificate
        private set
    lateinit var serverCertificate: X509Certificate
        private set

    fun start(): Int {
        if (running) return serverSocket?.localPort ?: tlsListenPort
        loadOrCreateCa()
        rebuildSslContext(lanIp)

        val tf = ThreadFactory { r ->
            Thread(r, "LanTlsProxy").apply {
                isDaemon = true
                uncaughtExceptionHandler = Thread.UncaughtExceptionHandler { _, _ -> }
            }
        }
        val pool = ThreadPoolExecutor(
            4,
            64,
            60L,
            TimeUnit.SECONDS,
            SynchronousQueue(),
            tf,
            ThreadPoolExecutor.AbortPolicy()
        )
        executor = pool

        val srv = (sslContextRef.get().serverSocketFactory.createServerSocket(
            tlsListenPort,
            64,
            InetAddress.getByName("0.0.0.0")
        ) as SSLServerSocket).apply {
            enabledProtocols = supportedProtocols.filter { it == "TLSv1.2" || it == "TLSv1.3" }.toTypedArray()
        }
        serverSocket = srv
        running = true

        thread(isDaemon = true, name = "LanTlsAccept") {
            while (running) {
                try {
                    val client = srv.accept()
                    try {
                        pool.execute { proxySocket(client) }
                    } catch (_: Throwable) {
                        try { client.close() } catch (_: Throwable) {}
                    }
                } catch (_: Throwable) {
                    if (!running) break
                }
            }
        }
        return srv.localPort
    }

    @Synchronized
    fun updateLanIp(newIp: String) {
        val clean = newIp.trim()
        if (clean.isEmpty() || clean == "127.0.0.1" || clean == lanIp) return
        lanIp = clean
        if (running) {
            try {
                stop()
                start()
            } catch (_: Throwable) {}
        }
    }

    private fun loadOrCreateCa() {
        val storePass = "8it-gateway-ca-local".toCharArray()
        if (caKeyStoreFile != null && caKeyStoreFile.exists()) {
            try {
                val ks = KeyStore.getInstance("PKCS12")
                caKeyStoreFile.inputStream().use { ks.load(it, storePass) }
                val priv = ks.getKey("gateway-ca", storePass) as? PrivateKey
                val cert = ks.getCertificate("gateway-ca") as? X509Certificate
                if (priv != null && cert != null && cert.notAfter.after(Date())) {
                    caKeyPair = KeyPair(cert.publicKey, priv)
                    certificate = cert
                    return
                }
            } catch (_: Throwable) {}
        }
        val kpGen = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, SecureRandom()) }
        val kp = kpGen.generateKeyPair()
        val caCert = generateCaCert(kp)
        caKeyPair = kp
        certificate = caCert
        if (caKeyStoreFile != null) {
            try {
                caKeyStoreFile.parentFile?.mkdirs()
                val ks = KeyStore.getInstance("PKCS12").apply {
                    load(null, null)
                    setKeyEntry("gateway-ca", kp.private, storePass, arrayOf(caCert))
                }
                caKeyStoreFile.outputStream().use { ks.store(it, storePass) }
            } catch (_: Throwable) {}
        }
    }

    private fun rebuildSslContext(activeIp: String) {
        val srvPass = CharArray(24).also {
            val rnd = SecureRandom()
            val chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
            for (i in it.indices) it[i] = chars[rnd.nextInt(chars.length)]
        }
        val kpGen = KeyPairGenerator.getInstance("RSA").apply { initialize(2048, SecureRandom()) }
        val srvKp = kpGen.generateKeyPair()
        val srvCert = generateServerCert(srvKp, caKeyPair, activeIp)
        serverCertificate = srvCert

        val ks = KeyStore.getInstance("PKCS12").apply {
            load(null, null)
            setKeyEntry("gateway-lan", srvKp.private, srvPass, arrayOf(srvCert, certificate))
        }
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
            init(ks, srvPass)
        }
        val ctx = SSLContext.getInstance("TLS").apply {
            init(kmf.keyManagers, null, SecureRandom())
        }
        sslContextRef.set(ctx)
    }

    fun stop() {
        running = false
        try { serverSocket?.close() } catch (_: Throwable) {}
        serverSocket = null
        try { executor?.shutdownNow() } catch (_: Throwable) {}
        executor = null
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
            val ssl = tlsClient as? SSLSocket
            if (ssl != null) {
                // Swap to latest SSLContext parameters if LAN IP changed, and bound handshake wait
                ssl.soTimeout = 15_000
                ssl.startHandshake()
                ssl.soTimeout = 0
            }
            Socket("127.0.0.1", targetHttpPort).use { localBackend ->
                tlsClient.use { client ->
                    val pool = executor
                    val future = pool?.submit { copyStream(client.getInputStream(), localBackend.getOutputStream()) }
                    copyStream(localBackend.getInputStream(), client.getOutputStream())
                    try { future?.get(2, TimeUnit.SECONDS) } catch (_: Throwable) {}
                }
            }
        } catch (_: Throwable) {
            try { tlsClient.close() } catch (_: Throwable) {}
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
        } catch (_: Throwable) {}
    }

    companion object {
        private fun caDn() = derSeq(
            derSet(derSeq(derOid("2.5.4.3"), derUtf8("8it Cafe Local Gateway CA"))),
            derSet(derSeq(derOid("2.5.4.10"), derUtf8("8it Cafe")))
        )

        private fun serverDn() = derSeq(
            derSet(derSeq(derOid("2.5.4.3"), derUtf8("8it-gateway.local"))),
            derSet(derSeq(derOid("2.5.4.10"), derUtf8("8it Cafe Local Gateway")))
        )

        fun generateCaCert(caKeyPair: KeyPair): X509Certificate {
            val now = System.currentTimeMillis()
            val notBefore = Date(now - 60_000L)
            val notAfter = Date(now + 3650L * 24 * 60 * 60 * 1000L)
            val serial = BigInteger(64, SecureRandom()).abs().max(BigInteger.ONE)
            val sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), byteArrayOf(0x05, 0x00))

            // BasicConstraints: critical=TRUE, cA=TRUE
            val bcExt = derSeq(
                derOid("2.5.29.19"),
                byteArrayOf(0x01, 0x01, 0xFF.toByte()),
                derOctet(derSeq(byteArrayOf(0x01, 0x01, 0xFF.toByte())))
            )
            // KeyUsage: critical=TRUE, keyCertSign (0x04) | cRLSign (0x02) -> unusedBits=1, 0x06
            val kuExt = derSeq(
                derOid("2.5.29.15"),
                byteArrayOf(0x01, 0x01, 0xFF.toByte()),
                derOctet(tlv(0x03, byteArrayOf(0x01, 0x06)))
            )
            val extensions = derExplicit(3, derSeq(bcExt, kuExt))

            val tbs = derSeq(
                derExplicit(0, derInt(BigInteger.valueOf(2))),
                derInt(serial),
                sigAlg,
                caDn(),
                derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
                caDn(),
                caKeyPair.public.encoded,
                extensions
            )
            val sig = Signature.getInstance("SHA256withRSA").apply {
                initSign(caKeyPair.private)
                update(tbs)
            }.sign()
            val fullCert = derSeq(tbs, sigAlg, derBitString(sig))
            return CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(fullCert)) as X509Certificate
        }

        fun generateServerCert(serverKeyPair: KeyPair, caKeyPair: KeyPair, lanIp: String): X509Certificate {
            val now = System.currentTimeMillis()
            val notBefore = Date(now - 60_000L)
            val notAfter = Date(now + 365L * 24 * 60 * 60 * 1000L)
            val serial = BigInteger(64, SecureRandom()).abs().max(BigInteger.ONE)
            val sigAlg = derSeq(derOid("1.2.840.113549.1.1.11"), byteArrayOf(0x05, 0x00))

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
            // KeyUsage: digitalSignature (0x80) | keyEncipherment (0x20) -> 0xA0
            val kuExt = derSeq(
                derOid("2.5.29.15"),
                byteArrayOf(0x01, 0x01, 0xFF.toByte()),
                derOctet(tlv(0x03, byteArrayOf(0x05, 0xA0.toByte())))
            )
            // ExtendedKeyUsage: id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
            val ekuExt = derSeq(
                derOid("2.5.29.37"),
                derOctet(derSeq(derOid("1.3.6.1.5.5.7.3.1")))
            )
            val extensions = derExplicit(3, derSeq(sanExt, bcExt, kuExt, ekuExt))

            val tbs = derSeq(
                derExplicit(0, derInt(BigInteger.valueOf(2))),
                derInt(serial),
                sigAlg,
                caDn(),
                derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
                serverDn(),
                serverKeyPair.public.encoded,
                extensions
            )
            val sig = Signature.getInstance("SHA256withRSA").apply {
                initSign(caKeyPair.private)
                update(tbs)
            }.sign()
            val fullCert = derSeq(tbs, sigAlg, derBitString(sig))
            return CertificateFactory.getInstance("X.509")
                .generateCertificate(ByteArrayInputStream(fullCert)) as X509Certificate
        }

        /**
         * Backward-compatible helper for unit tests.
         */
        fun generateSelfSignedCert(keyPair: KeyPair, lanIp: String): X509Certificate =
            generateServerCert(keyPair, keyPair, lanIp)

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
