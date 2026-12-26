package com.eightitcafe.printagent.gateway

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.eightitcafe.printagent.R
import com.eightitcafe.printagent.data.AppPreferences
import com.eightitcafe.printagent.security.CredentialVault
import com.eightitcafe.printagent.ui.GatewaySettingsActivity
import java.security.SecureRandom

/**
 * Android Foreground Service that runs the embedded Hybrid POS Gateway
 * (Ktor CIO HTTP + WebSocket server + SQLite WAL database + bundled React UI)
 * continuously across screen locks and backgrounding.
 */
class GatewayForegroundService : Service() {

    private var driver: AndroidGatewaySqlDriver? = null
    private var server: GatewayKtorServer? = null
    private var wakeLock: PowerManager.WakeLock? = null

    companion object {
        const val CHANNEL_ID = "hybrid_gateway_channel"
        const val NOTIFICATION_ID = 8802
        const val ACTION_START = "com.eightitcafe.printagent.GATEWAY_START"
        const val ACTION_STOP = "com.eightitcafe.printagent.GATEWAY_STOP"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var activeLanUrl: String = ""
            private set

        @Volatile
        var lastError: String? = null
            private set

        @Volatile
        var currentWsClients: Int = 0
            get() = instanceServer?.activeWsCount() ?: 0
            private set

        @Volatile
        private var instanceServer: GatewayKtorServer? = null
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopGatewayInternal()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        startForegroundNotification()
        startGatewayInternal()
        return START_STICKY
    }

    private fun startForegroundNotification() {
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(CHANNEL_ID, "8it Cafe Hybrid POS Gateway", NotificationManager.IMPORTANCE_LOW)
            mgr.createNotificationChannel(ch)
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            Intent(this, GatewaySettingsActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE
        )
        val notif: Notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("8it Cafe Local POS Gateway Active")
            .setContentText("Serving local POS & WebSocket on Wi-Fi LAN")
            .setSmallIcon(R.drawable.ic_printer)
            .setContentIntent(pi)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notif)
        }
    }

    @Synchronized
    private fun startGatewayInternal() {
        if (isRunning) return
        try {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "8itCafe::HybridGatewayWakeLock").apply {
                acquire(12 * 60 * 60 * 1000L)
            }

            val prefs = AppPreferences(this)
            val sqlDriver = AndroidGatewaySqlDriver(this)
            GatewayMigrations.migrateUp(sqlDriver)

            val secretBytes = getOrCreateJwtSecret(prefs)
            val secMgr = GatewaySecurityManager(sqlDriver) { secretBytes }
            val assetProvider = AndroidFrontendAssetProvider(this)

            val app = application as com.eightitcafe.printagent.PrintAgentApp
            val printJobStore = com.eightitcafe.printagent.data.SQLitePrintJobStore(this)
            val bridge = LocalGatewayPrintBridge(
                driver = sqlDriver,
                printJobStore = printJobStore,
                printerTransport = app.printerTransport,
                fallbackPrinterProvider = { role ->
                    if (role == "KITCHEN_KOT" && prefs.kitchenPrinterIp.isNotBlank()) {
                        com.eightitcafe.printagent.data.PrinterDeviceConfig(
                            id = "local-kitchen",
                            printerCode = "KITCHEN-1",
                            displayName = "Kitchen Printer",
                            role = "KITCHEN_KOT",
                            ipAddress = prefs.kitchenPrinterIp,
                            port = prefs.kitchenPrinterPort
                        )
                    } else if (role == "COUNTER_RECEIPT" && prefs.cashierPrinterIp.isNotBlank()) {
                        com.eightitcafe.printagent.data.PrinterDeviceConfig(
                            id = "local-cashier",
                            printerCode = "COUNTER-1",
                            displayName = "Cashier Printer",
                            role = "COUNTER_RECEIPT",
                            ipAddress = prefs.cashierPrinterIp,
                            port = prefs.cashierPrinterPort
                        )
                    } else null
                }
            )
            val ktor = GatewayKtorServer(
                driver = sqlDriver,
                securityManager = secMgr,
                assetProvider = assetProvider,
                host = "0.0.0.0",
                port = prefs.gatewayPort,
                printBridge = bridge
            )
            ktor.start(wait = false)

            driver = sqlDriver
            server = ktor
            instanceServer = ktor
            activeLanUrl = "http://${GatewayKtorServer.detectLocalLanIp()}:${prefs.gatewayPort}"
            lastError = null
            isRunning = true
        } catch (e: Exception) {
            lastError = e.message ?: "Failed to start embedded gateway"
            isRunning = false
        }
    }

    @Synchronized
    private fun stopGatewayInternal() {
        isRunning = false
        instanceServer = null
        server?.stop()
        server = null
        driver?.checkpointWal()
        driver?.close()
        driver = null
        activeLanUrl = ""
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {}
        wakeLock = null
    }

    private fun getOrCreateJwtSecret(prefs: AppPreferences): ByteArray {
        val sp = getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
        val enc = sp.getString("jwt_hmac_secret_enc", null)
        val existing = CredentialVault.decrypt(enc)
        if (!existing.isNullOrEmpty()) {
            return existing.toByteArray(Charsets.UTF_8)
        }
        val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val hex = raw.joinToString("") { "%02x".format(it) }
        sp.edit().putString("jwt_hmac_secret_enc", CredentialVault.encrypt(hex)).apply()
        return hex.toByteArray(Charsets.UTF_8)
    }

    override fun onDestroy() {
        stopGatewayInternal()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}

class AndroidFrontendAssetProvider(private val context: Context) : FrontendAssetProvider {
    override fun loadAsset(relativePath: String): Pair<ByteArray, String>? {
        val clean = relativePath.trimStart('/').replace("..", "")
        val fullPath = "frontend/$clean"
        return try {
            context.assets.open(fullPath).use { input ->
                val bytes = input.readBytes()
                val mime = when {
                    clean.endsWith(".html") -> "text/html; charset=utf-8"
                    clean.endsWith(".js") || clean.endsWith(".mjs") -> "application/javascript; charset=utf-8"
                    clean.endsWith(".css") -> "text/css; charset=utf-8"
                    clean.endsWith(".json") || clean.endsWith(".webmanifest") -> "application/json; charset=utf-8"
                    clean.endsWith(".svg") -> "image/svg+xml"
                    clean.endsWith(".png") -> "image/png"
                    clean.endsWith(".jpg") || clean.endsWith(".jpeg") -> "image/jpeg"
                    clean.endsWith(".webp") -> "image/webp"
                    clean.endsWith(".ico") -> "image/x-icon"
                    clean.endsWith(".woff2") -> "font/woff2"
                    clean.endsWith(".woff") -> "font/woff"
                    clean.endsWith(".ttf") -> "font/ttf"
                    else -> "application/octet-stream"
                }
                bytes to mime
            }
        } catch (_: Exception) {
            null
        }
    }
}
