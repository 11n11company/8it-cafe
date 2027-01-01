package com.eightitcafe.printagent.ui

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.StatFs
import android.widget.Button
import android.widget.ImageView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.eightitcafe.printagent.R
import com.eightitcafe.printagent.data.AppPreferences
import com.eightitcafe.printagent.data.SQLitePrintJobStore
import com.eightitcafe.printagent.gateway.AndroidGatewaySqlDriver
import com.eightitcafe.printagent.gateway.GatewayBackupManager
import com.eightitcafe.printagent.gateway.GatewayForegroundService
import com.eightitcafe.printagent.gateway.GatewayKtorServer
import com.eightitcafe.printagent.gateway.GatewayMigrations
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import java.io.File
import java.security.MessageDigest

/**
 * Dual-mode Hybrid POS Gateway setup wizard, QR discovery, diagnostics, and encrypted backup UI.
 */
class GatewaySettingsActivity : AppCompatActivity() {

    private lateinit var prefs: AppPreferences
    private lateinit var tvModeBanner: TextView
    private lateinit var tvLanAddress: TextView
    private lateinit var tvDiagnostics: TextView
    private lateinit var ivWaiterQr: ImageView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_gateway_settings)

        prefs = AppPreferences(this)
        tvModeBanner = findViewById(R.id.tvModeBanner)
        tvLanAddress = findViewById(R.id.tvLanAddress)
        tvDiagnostics = findViewById(R.id.tvDiagnostics)
        ivWaiterQr = findViewById(R.id.ivWaiterQr)

        findViewById<Button>(R.id.btnModeCloud).setOnClickListener { switchMode(AppPreferences.MODE_CLOUD_PRINT_AGENT) }
        findViewById<Button>(R.id.btnModeHybrid).setOnClickListener { switchMode(AppPreferences.MODE_HYBRID_GATEWAY) }
        findViewById<Button>(R.id.btnOpenPos).setOnClickListener {
            if (!prefs.isHybridGatewayMode) {
                Toast.makeText(this, "Switch to Hybrid Gateway Mode first to launch local POS.", Toast.LENGTH_LONG).show()
                return@setOnClickListener
            }
            startActivity(Intent(this, PosWebViewActivity::class.java))
        }

        findViewById<Button>(R.id.btnSwitchLocalMode).setOnClickListener {
            val driver = AndroidGatewaySqlDriver(this)
            try {
                GatewayMigrations.migrateUp(driver)
                val check = com.eightitcafe.printagent.gateway.AndroidPosSupport.evaluateLeaseFailover(
                    driver,
                    lastUncertainHeartbeatSentMs = com.eightitcafe.printagent.gateway.AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                    failoverLeaseSeconds = com.eightitcafe.printagent.gateway.AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                )
                if (!check.allowed) {
                    val waitMsg = if (check.remainingWaitSeconds > 0L) {
                        "Preparing Local Mode: wait ${check.remainingWaitSeconds}s for cloud safety lease (${check.reason})."
                    } else {
                        "Local Mode unavailable: ${check.reason}."
                    }
                    Toast.makeText(this, waitMsg, Toast.LENGTH_LONG).show()
                    refreshStatus()
                    return@setOnClickListener
                }
                val (activated, reason) = com.eightitcafe.printagent.gateway.AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                    driver,
                    lastUncertainHeartbeatSentMs = com.eightitcafe.printagent.gateway.AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                    failoverLeaseSeconds = com.eightitcafe.printagent.gateway.AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                )
                if (activated) {
                    if (!GatewayForegroundService.isRunning) {
                        val intent = Intent(this, GatewayForegroundService::class.java).apply {
                            action = GatewayForegroundService.ACTION_START
                        }
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
                    }
                    Toast.makeText(this, "Offline · Local Mode active ($reason)", Toast.LENGTH_SHORT).show()
                    refreshStatus()
                    startActivity(Intent(this, PosWebViewActivity::class.java))
                } else {
                    Toast.makeText(this, "Local Mode denied: $reason", Toast.LENGTH_LONG).show()
                }
            } finally {
                driver.close()
            }
        }

        findViewById<Button>(R.id.btnSwitchOnlineMode).setOnClickListener {
            GatewayForegroundService.triggerSyncNow()
            Toast.makeText(this, "Synchronizing & restoring Online Mode...", Toast.LENGTH_SHORT).show()
            tvDiagnostics.postDelayed({ refreshStatus() }, 1800)
        }

        findViewById<Button>(R.id.btnStartGateway).setOnClickListener {
            val intent = Intent(this, GatewayForegroundService::class.java).apply {
                action = GatewayForegroundService.ACTION_START
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
            tvLanAddress.postDelayed({ refreshStatus() }, 600)
        }

        findViewById<Button>(R.id.btnStopGateway).setOnClickListener {
            val intent = Intent(this, GatewayForegroundService::class.java).apply {
                action = GatewayForegroundService.ACTION_STOP
            }
            startService(intent)
            tvLanAddress.postDelayed({ refreshStatus() }, 400)
        }

        findViewById<Button>(R.id.btnCreateBackup).setOnClickListener {
            try {
                val driver = AndroidGatewaySqlDriver(this)
                GatewayMigrations.migrateUp(driver)
                val key = MessageDigest.getInstance("SHA-256").digest("8it-local-backup-key".toByteArray())
                val mgr = GatewayBackupManager(driver, key)
                val outDir = File(filesDir, "gateway-backups")
                val res = mgr.createEncryptedBackup(outDir)
                driver.close()
                Toast.makeText(this, "Backup saved (${res.invoiceCount} invoices)", Toast.LENGTH_LONG).show()
                findViewById<Button>(R.id.btnOpenProvisioningWizard).setOnClickListener {
            startActivity(Intent(this, ProvisioningWizardActivity::class.java))
        }

        findViewById<Button>(R.id.btnSyncNow).setOnClickListener {
            GatewayForegroundService.triggerSyncNow()
            Toast.makeText(this, "Sync triggered.", Toast.LENGTH_SHORT).show()
            tvDiagnostics.postDelayed({ refreshStatus() }, 1200)
        }

        refreshStatus()
            } catch (e: Exception) {
                Toast.makeText(this, "Backup failed: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }

        findViewById<Button>(R.id.btnOpenProvisioningWizard).setOnClickListener {
            startActivity(Intent(this, ProvisioningWizardActivity::class.java))
        }

        findViewById<Button>(R.id.btnSyncNow).setOnClickListener {
            GatewayForegroundService.triggerSyncNow()
            Toast.makeText(this, "Sync triggered.", Toast.LENGTH_SHORT).show()
            tvDiagnostics.postDelayed({ refreshStatus() }, 1200)
        }

        refreshStatus()
    }

    private fun switchMode(targetMode: String) {
        val jobStore = SQLitePrintJobStore(this)
        val pendingJobs = jobStore.getPendingAcknowledgements().size + jobStore.getUncertainJobs().size
        val driver = AndroidGatewaySqlDriver(this)
        var pendingOutbox = 0L
        try {
            GatewayMigrations.migrateUp(driver)
            pendingOutbox = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
        } finally {
            driver.close()
        }
        val (ok, reason) = prefs.canSwitchGatewayMode(pendingJobs, pendingOutbox)
        if (!ok) {
            Toast.makeText(this, reason, Toast.LENGTH_LONG).show()
            return
        }
        prefs.gatewayMode = targetMode
        findViewById<Button>(R.id.btnOpenProvisioningWizard).setOnClickListener {
            startActivity(Intent(this, ProvisioningWizardActivity::class.java))
        }

        findViewById<Button>(R.id.btnSyncNow).setOnClickListener {
            GatewayForegroundService.triggerSyncNow()
            Toast.makeText(this, "Sync triggered.", Toast.LENGTH_SHORT).show()
            tvDiagnostics.postDelayed({ refreshStatus() }, 1200)
        }

        refreshStatus()
    }

    private fun refreshStatus() {
        val modeLabel = if (prefs.isHybridGatewayMode) "HYBRID_POS_GATEWAY" else "CLOUD_PRINT_AGENT (Safe Default)"
        tvModeBanner.text = "Mode: $modeLabel"

        val baseUrl = if (GatewayForegroundService.isRunning) {
            GatewayForegroundService.activeTlsUrl.ifBlank { GatewayForegroundService.activeLanUrl }
        } else {
            "https://${GatewayKtorServer.detectLocalLanIp()}:${prefs.gatewayPort + 1}"
        }
        val fp = GatewayForegroundService.activeCertSha256.ifBlank { "Start gateway to generate CA" }
        val lanUrl = if (GatewayForegroundService.isRunning) {
            "Waiter Secure URL: $baseUrl\nCA Cert URL: $baseUrl/ca.crt\nCA SHA-256: $fp"
        } else {
            "Waiter Secure URL: $baseUrl (Stopped)"
        }
        tvLanAddress.text = lanUrl
        renderQr(baseUrl)

        val stat = StatFs(filesDir.absolutePath)
        val freeMb = stat.availableBytes / (1024 * 1024)
        var pendingOutbox = 0L
        var pendingPrints = 0L
        var failedPrints = 0L
        var isProvisioned = false
        var localSummary: com.eightitcafe.printagent.gateway.LocalReconciliationSummary? = null
        val driver = AndroidGatewaySqlDriver(this)
        try {
            GatewayMigrations.migrateUp(driver)
            val gw = driver.query("SELECT gateway_id, company_id FROM gateway_state WHERE id = 1").firstOrNull()
            isProvisioned = gw != null
            pendingOutbox = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            pendingPrints = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE status IN ('PENDING','RETRY_WAIT','CLAIMED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            failedPrints = ((driver.query("SELECT COUNT(*) AS c FROM print_jobs WHERE status IN ('FAILED','UNCERTAIN')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            val compId = gw?.get("company_id") as? String
            if (compId != null) {
                localSummary = com.eightitcafe.printagent.gateway.LocalReconciliationService(driver).computeLocalSummary(compId)
            }
        } finally {
            driver.close()
        }

        val statusEnum = com.eightitcafe.printagent.gateway.GatewayStatusCalculator.resolveStatus(
            com.eightitcafe.printagent.gateway.GatewayStatusSnapshot(
                isProvisioned = isProvisioned,
                isGatewayRunning = GatewayForegroundService.isRunning,
                isWifiConnected = GatewayKtorServer.detectLocalLanIp() != "127.0.0.1",
                isInternetAndRailwayReachable = GatewayForegroundService.isCloudReachable,
                isPrinterAvailable = prefs.kitchenPrinterIp.isNotBlank() || prefs.cashierPrinterIp.isNotBlank(),
                isSyncing = GatewayForegroundService.isSyncingNow
            )
        )

        tvDiagnostics.text = buildString {
            appendLine("Operational Status: ${statusEnum.label}")
            appendLine("Gateway Service: ${if (GatewayForegroundService.isRunning) "RUNNING" else "STOPPED"}")
            if (GatewayForegroundService.activeCertSha256.isNotBlank()) {
                appendLine("TLS Cert SHA-256: ${GatewayForegroundService.activeCertSha256}")
            }
            appendLine("Cloud / Railway: ${if (GatewayForegroundService.isCloudReachable) "REACHABLE" else "UNREACHABLE"}")
            appendLine("Sync Worker: ${GatewayForegroundService.lastSyncSummary}")
            appendLine("Connected Waiter WS Devices: ${GatewayForegroundService.currentWsClients}")
            GatewayForegroundService.lastError?.let { appendLine("Last Error: $it") }
            appendLine("Pending Print Jobs: $pendingPrints | Failed/Uncertain: $failedPrints")
            appendLine("Pending Sync Outbox: $pendingOutbox | Conflicts: ${localSummary?.conflictOutboxCount ?: 0} | Atts: ${localSummary?.pendingAttachmentCount ?: 0}")
            localSummary?.oldestUnsyncedAt?.let { appendLine("Oldest Unsynced Tx: $it") }
            localSummary?.lastSyncAt?.let { appendLine("Last Successful Sync: $it") }
            appendLine("Available Tablet Storage: $freeMb MB")
            appendLine("Kitchen Printer: ${prefs.kitchenPrinterIp}:${prefs.kitchenPrinterPort}")
            appendLine("Cashier Printer: ${prefs.cashierPrinterIp}:${prefs.cashierPrinterPort}")
        }
    }

    private fun renderQr(content: String) {
        try {
            val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, 360, 360)
            val bmp = Bitmap.createBitmap(360, 360, Bitmap.Config.RGB_565)
            for (x in 0 until 360) {
                for (y in 0 until 360) {
                    bmp.setPixel(x, y, if (matrix.get(x, y)) Color.BLACK else Color.WHITE)
                }
            }
            ivWaiterQr.setImageBitmap(bmp)
        } catch (_: Exception) {}
    }
}
