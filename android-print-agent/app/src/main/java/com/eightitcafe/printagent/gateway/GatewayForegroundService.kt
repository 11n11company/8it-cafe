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
import kotlinx.coroutines.launch
import java.security.SecureRandom

/**
 * Android Foreground Service that runs the embedded Hybrid POS Gateway
 * (Ktor CIO HTTP + WebSocket server + SQLite WAL database + bundled React UI)
 * continuously across screen locks and backgrounding.
 */
class GatewayForegroundService : Service() {

    private var driver: AndroidGatewaySqlDriver? = null
    private var server: GatewayKtorServer? = null
    private var tlsTerminator: LocalLanTlsTerminator? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var syncJob: kotlinx.coroutines.Job? = null
    private var backupJob: kotlinx.coroutines.Job? = null
    private var cloudWsJob: kotlinx.coroutines.Job? = null
    @Volatile
    private var activeCloudWs: okhttp3.WebSocket? = null
    private var networkCallback: android.net.ConnectivityManager.NetworkCallback? = null
    private val serviceScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)

    companion object {
        const val CHANNEL_ID = "hybrid_gateway_channel"
        const val NOTIFICATION_ID = 8802
        const val ACTION_START = "com.eightitcafe.printagent.GATEWAY_START"
        const val ACTION_STOP = "com.eightitcafe.printagent.GATEWAY_STOP"
        const val ACTION_SYNC_NOW = "com.eightitcafe.printagent.GATEWAY_SYNC_NOW"

        @Volatile
        var isRunning: Boolean = false
            private set

        @Volatile
        var activeLanUrl: String = ""
            private set

        @Volatile
        var activeTlsUrl: String = ""
            private set

        @Volatile
        var activeCertSha256: String = ""
            private set

        @Volatile
        var lastError: String? = null
            private set

        @Volatile
        var isCloudReachable: Boolean = false
            private set

        @Volatile
        var isCloudWsConnected: Boolean = false
            private set

        @Volatile
        var isSyncingNow: Boolean = false
            private set

        @Volatile
        var lastBackupStatus: String = "PENDING"
            private set

        @Volatile
        var lastBackupAt: String? = null
            private set

        @Volatile
        var lastBackupError: String? = null
            private set

        @Volatile
        var lastSyncSummary: String = "Idle"
            private set

        @Volatile
        var currentWsClients: Int = 0
            get() = instanceServer?.activeWsCount() ?: 0
            private set

        @Volatile
        private var instanceServer: GatewayKtorServer? = null
        private val syncWakeup = kotlinx.coroutines.channels.Channel<Unit>(kotlinx.coroutines.channels.Channel.CONFLATED)

        fun triggerSyncNow() {
            syncWakeup.trySend(Unit)
        }

        fun broadcastAuthorityChanged(companyId: String, authorityMode: String, manualLocalMode: Boolean, reason: String) {
            val srv = instanceServer ?: return
            kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launch {
                runCatching {
                    srv.publishCommittedEvent(companyId, "authority.changed", org.json.JSONObject().apply {
                        put("authorityMode", authorityMode)
                        put("manualLocalMode", manualLocalMode)
                        put("reason", reason)
                    })
                }
            }
        }

        fun getOrCreateBackupAesKey(context: Context): ByteArray {
            val sp = context.getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
            val enc = sp.getString("backup_aes256_b64_enc", null)
            val existing = CredentialVault.decrypt(enc)
            if (!existing.isNullOrEmpty()) {
                return java.util.Base64.getDecoder().decode(existing)
            }
            val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val b64 = java.util.Base64.getEncoder().encodeToString(raw)
            sp.edit().putString("backup_aes256_b64_enc", CredentialVault.encrypt(b64)).apply()
            return raw
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopGatewayInternal()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_SYNC_NOW) {
            triggerSyncNow()
            return START_STICKY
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
            val lanIp = GatewayKtorServer.detectLocalLanIp()
            val caFile = java.io.File(filesDir, "gateway_ca.p12")
            val tls = LocalLanTlsTerminator(prefs.gatewayPort, prefs.gatewayPort + 1, lanIp, caFile)
            val tlsPort = tls.start() // Fail closed: if LAN TLS cannot start, abort gateway startup

            // Bind Ktor strictly to loopback (127.0.0.1) so cleartext HTTP is never exposed on LAN.
            val ktor = GatewayKtorServer(
                driver = sqlDriver,
                securityManager = secMgr,
                assetProvider = assetProvider,
                host = "127.0.0.1",
                port = prefs.gatewayPort,
                printBridge = bridge,
                caCertificatePemProvider = { tls.certificatePem() },
                backupDirProvider = { java.io.File(filesDir, "gateway_backups") },
                backupKeyProvider = { getOrCreateBackupAesKey() },
                cloudCredentialsProvider = { loadCloudCredentials(sqlDriver) }
            )
            ktor.start(wait = false)

            driver = sqlDriver
            server = ktor
            instanceServer = ktor
            tlsTerminator = tls
            activeLanUrl = "http://127.0.0.1:${prefs.gatewayPort}"
            activeTlsUrl = "https://$lanIp:$tlsPort"
            activeCertSha256 = tls.certificateSha256Fingerprint()
            lastError = null
            isRunning = true

            AndroidPosSupport.onOutboxEnqueued = { triggerSyncNow() }
            registerNetworkMonitor(tlsPort)
            startBackgroundSyncLoop(sqlDriver, ktor)
            startCloudWebSocketLoop(sqlDriver)
            startBackupLoop(sqlDriver)
        } catch (e: Throwable) {
            lastError = e.message ?: "Failed to start embedded gateway"
            isRunning = false
        }
    }

    private fun registerNetworkMonitor(tlsPort: Int) {
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager ?: return
            val cb = object : android.net.ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: android.net.Network) {
                    refreshLanIp(tlsPort)
                }

                override fun onLinkPropertiesChanged(network: android.net.Network, linkProperties: android.net.LinkProperties) {
                    refreshLanIp(tlsPort)
                }
            }
            networkCallback = cb
            cm.registerDefaultNetworkCallback(cb)
        } catch (_: Throwable) {}
    }

    private fun refreshLanIp(tlsPort: Int) {
        val detected = GatewayKtorServer.detectLocalLanIp()
        if (detected.isNotBlank() && detected != "127.0.0.1") {
            tlsTerminator?.updateLanIp(detected)
            activeTlsUrl = "https://$detected:$tlsPort"
        }
    }

    private fun startBackgroundSyncLoop(sqlDriver: AndroidGatewaySqlDriver, ktor: GatewayKtorServer) {
        syncJob?.cancel()
        val cloudClient = AndroidCloudSyncClient()
        val worker = AndroidSyncWorker(sqlDriver, cloudClient) { newVersion ->
            val gw = sqlDriver.query("SELECT company_id FROM gateway_state WHERE id = 1").firstOrNull()
            val compId = gw?.get("company_id") as? String
            if (compId != null) {
                ktor.publishCommittedEvent(compId, "config.updated", org.json.JSONObject().apply {
                    put("configVersion", newVersion)
                })
            }
        }
        syncJob = serviceScope.launch {
            var backoffMs = 5_000L
            var consecutiveIdleCycles = 0
            while (isRunning) {
                val creds = loadCloudCredentials(sqlDriver)
                if (creds != null) {
                    isSyncingNow = true
                    try {
                        val res = worker.syncOnce(creds)
                        isCloudReachable = res.cloudReachable
                        lastSyncSummary = when {
                            !res.cloudReachable -> "Cloud unreachable (offline billing active)"
                            res.conflictError != null -> "Conflict: ${res.conflictError}"
                            res.transientError != null -> "Retry pending: ${res.transientError}"
                            else -> "Synced ${res.acknowledgedCount} ops, cfg v${res.configVersion}"
                        }
                        if (res.cloudReachable && res.transientError == null) {
                            val connectedKeepaliveMs = if (AndroidSyncWorker.lastKnownFailoverLeaseEnabled) {
                                (AndroidSyncWorker.lastKnownFailoverLeaseSeconds * 1000L / 4L).coerceIn(5_000L, 15_000L)
                            } else {
                                300_000L
                            }
                            if (res.authorityMode == "CLOUD_PRIMARY") {
                                ktor.publishCommittedEvent(creds.companyId, "authority.changed", org.json.JSONObject().apply {
                                    put("authorityMode", "CLOUD_PRIMARY")
                                })
                            }
                            if (res.hadWork || res.pushedCount > 0 || res.attachmentsUploaded > 0) {
                                consecutiveIdleCycles = 0
                                backoffMs = if (isCloudWsConnected) connectedKeepaliveMs else 60_000L
                            } else {
                                consecutiveIdleCycles++
                                backoffMs = when {
                                    isCloudWsConnected -> connectedKeepaliveMs // WS-first: keepalive or quarter-lease renewal
                                    consecutiveIdleCycles >= 3 -> 120_000L
                                    else -> 60_000L
                                }
                            }
                        } else {
                            consecutiveIdleCycles = 0
                            var leaseWaitMs: Long? = null
                            if (!res.cloudReachable) {
                                val gwFlags = sqlDriver.query("SELECT pending_local_takeover FROM gateway_state WHERE id = 1").firstOrNull()
                                val pendingTakeover = ((gwFlags?.get("pending_local_takeover") as? Number)?.toInt() ?: 0) != 0
                                if (pendingTakeover) {
                                    val leaseCheck = AndroidPosSupport.evaluateLeaseFailover(
                                        sqlDriver,
                                        lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                                        failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                                    )
                                    if (leaseCheck.allowed) {
                                        val (activated, reason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                                            sqlDriver,
                                            lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                                            failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                                        )
                                        if (activated) {
                                            sqlDriver.exec(
                                                "UPDATE gateway_state SET manual_local_mode = 1, pending_local_takeover = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                                                arrayOf(java.time.Instant.now().toString())
                                            )
                                            lastSyncSummary = "Local Mode active ($reason)"
                                            ktor.publishCommittedEvent(creds.companyId, "authority.changed", org.json.JSONObject().apply {
                                                put("authorityMode", "LOCAL_FAILOVER")
                                                put("manualLocalMode", true)
                                                put("reason", reason)
                                            })
                                            leaseWaitMs = 5_000L
                                        }
                                    } else if (leaseCheck.remainingWaitSeconds > 0L) {
                                        lastSyncSummary = "Switching to Local Mode (${leaseCheck.remainingWaitSeconds}s)"
                                        leaseWaitMs = (leaseCheck.remainingWaitSeconds * 1000L).coerceIn(1_000L, 2_000L)
                                    }
                                } else {
                                    lastSyncSummary = "Internet Disconnected (Online Mode retained)"
                                }
                            }
                            backoffMs = leaseWaitMs ?: (backoffMs * 2).coerceAtMost(300_000L)
                        }
                    } catch (e: Exception) {
                        consecutiveIdleCycles = 0
                        isCloudReachable = false
                        lastSyncSummary = "Sync error: ${e.message}"
                        backoffMs = (backoffMs * 2).coerceAtMost(300_000L)
                    } finally {
                        isSyncingNow = false
                    }
                } else {
                    consecutiveIdleCycles = 0
                    isCloudReachable = false
                    lastSyncSummary = "Not enrolled"
                    backoffMs = 30_000L
                }
                val jitter = (0..2000).random().toLong()
                kotlinx.coroutines.withTimeoutOrNull(backoffMs + jitter) {
                    syncWakeup.receive()
                }
            }
        }

        fun getOrCreateBackupAesKey(context: Context): ByteArray {
            val sp = context.getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
            val enc = sp.getString("backup_aes256_b64_enc", null)
            val existing = CredentialVault.decrypt(enc)
            if (!existing.isNullOrEmpty()) {
                return java.util.Base64.getDecoder().decode(existing)
            }
            val raw = ByteArray(32).also { SecureRandom().nextBytes(it) }
            val b64 = java.util.Base64.getEncoder().encodeToString(raw)
            sp.edit().putString("backup_aes256_b64_enc", CredentialVault.encrypt(b64)).apply()
            return raw
        }
    }

    private fun loadCloudCredentials(sqlDriver: AndroidGatewaySqlDriver): GatewayCloudCredentials? {
        val row = sqlDriver.query("SELECT gateway_id, company_id, outlet_id, cloud_base_url FROM gateway_state WHERE id = 1").firstOrNull()
            ?: return null
        val sp = getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
        val cred = CredentialVault.decrypt(sp.getString("gateway_cloud_credential_enc", null)) ?: return null
        val baseUrl = row["cloud_base_url"] as? String ?: return null
        if (baseUrl.isBlank() || cred.isBlank()) return null
        return GatewayCloudCredentials(
            cloudBaseUrl = baseUrl,
            gatewayId = row["gateway_id"] as String,
            credential = cred,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String
        )
    }

    @Synchronized
    private fun stopGatewayInternal() {
        isRunning = false
        try {
            val cb = networkCallback
            if (cb != null) {
                val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? android.net.ConnectivityManager
                cm?.unregisterNetworkCallback(cb)
            }
        } catch (_: Throwable) {}
        networkCallback = null
        syncJob?.cancel()
        syncJob = null
        cloudWsJob?.cancel()
        cloudWsJob = null
        try { activeCloudWs?.close(1000, "Gateway stopping") } catch (_: Exception) {}
        activeCloudWs = null
        isCloudWsConnected = false
        backupJob?.cancel()
        backupJob = null
        tlsTerminator?.stop()
        tlsTerminator = null
        activeTlsUrl = ""
        activeCertSha256 = ""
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

    private fun getOrCreateBackupAesKey(): ByteArray = getOrCreateBackupAesKey(this)

    private fun startBackupLoop(sqlDriver: AndroidGatewaySqlDriver) {
        backupJob?.cancel()
        backupJob = serviceScope.launch {
            val backupDir = java.io.File(filesDir, "gateway_backups")
            while (isRunning) {
                try {
                    val mgr = GatewayBackupManager(sqlDriver, getOrCreateBackupAesKey())
                    val res = mgr.createEncryptedBackup(backupDir)
                    mgr.verifyBackup(res.backupFile, res.manifestFile)
                    mgr.pruneBackups(backupDir, 14)
                    lastBackupStatus = "OK"
                    lastBackupAt = java.time.Instant.now().toString()
                    lastBackupError = null
                } catch (e: Exception) {
                    lastBackupStatus = "FAILED"
                    lastBackupError = e.message ?: "Backup failed"
                }
                kotlinx.coroutines.delay(6L * 3600L * 1000L)
            }
        }
    }

    private fun startCloudWebSocketLoop(sqlDriver: AndroidGatewaySqlDriver) {
        cloudWsJob?.cancel()
        val cloudClient = AndroidCloudSyncClient()
        cloudWsJob = serviceScope.launch {
            var wsBackoffMs = 2_000L
            while (isRunning) {
                val creds = loadCloudCredentials(sqlDriver)
                if (creds == null) {
                    isCloudWsConnected = false
                    kotlinx.coroutines.delay(15_000L)
                    continue
                }
                val closedSignal = kotlinx.coroutines.CompletableDeferred<Unit>()
                try {
                    val ticket = cloudClient.fetchGatewayWsTicket(creds)
                    activeCloudWs = cloudClient.openCloudWebSocket(
                        creds = creds,
                        ticket = ticket,
                        onEvent = { eventType, _ ->
                            if (eventType == "hybrid.admin_command_queued" ||
                                eventType == "hybrid.config_updated" ||
                                eventType == "hybrid.replica_delta" ||
                                eventType == "authority.changed" ||
                                eventType == "realtime.resync"
                            ) {
                                triggerSyncNow()
                            }
                        },
                        onOpen = {
                            isCloudWsConnected = true
                            wsBackoffMs = 2_000L
                            triggerSyncNow()
                        },
                        onClosedOrFailed = {
                            isCloudWsConnected = false
                            closedSignal.complete(Unit)
                        }
                    )
                    closedSignal.await()
                } catch (_: Exception) {
                    isCloudWsConnected = false
                } finally {
                    try { activeCloudWs?.cancel() } catch (_: Exception) {}
                    activeCloudWs = null
                }
                val jitter = (0..1000).random().toLong()
                kotlinx.coroutines.delay(wsBackoffMs + jitter)
                wsBackoffMs = (wsBackoffMs * 2).coerceAtMost(60_000L)
            }
        }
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
