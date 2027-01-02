package com.eightitcafe.printagent.ui

import android.content.Context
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
import com.eightitcafe.printagent.gateway.AndroidCloudSyncClient
import com.eightitcafe.printagent.gateway.AndroidGatewaySqlDriver
import com.eightitcafe.printagent.gateway.AndroidPosSupport
import com.eightitcafe.printagent.gateway.AndroidSyncWorker
import com.eightitcafe.printagent.gateway.CloudBootstrapImporter
import com.eightitcafe.printagent.gateway.GatewayBackupManager
import com.eightitcafe.printagent.gateway.GatewayCloudCredentials
import com.eightitcafe.printagent.gateway.GatewayForegroundService
import com.eightitcafe.printagent.gateway.GatewayKtorServer
import com.eightitcafe.printagent.gateway.GatewayMigrations
import com.eightitcafe.printagent.security.CredentialVault
import com.google.zxing.BarcodeFormat
import com.google.zxing.qrcode.QRCodeWriter
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.time.Instant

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

        val btnSwitchLocal = findViewById<Button>(R.id.btnSwitchLocalMode)
        btnSwitchLocal.setOnClickListener {
            btnSwitchLocal.isEnabled = false
            Toast.makeText(this, "Preparing Local Mode (coordinating handover)...", Toast.LENGTH_SHORT).show()
            Thread {
                val driver = AndroidGatewaySqlDriver(this)
                var toastMsg = ""
                var shouldOpenPos = false
                try {
                    GatewayMigrations.migrateUp(driver)
                    val creds = loadGatewayCredentials(driver)
                    var handoverResp: JSONObject? = null
                    var handoverErr: String? = null
                    if (creds != null) {
                        runCatching {
                            driver.exec(
                                "UPDATE gateway_state SET authority_transition_state = 'PREPARING_LOCAL', updated_at = ? WHERE id = 1",
                                arrayOf(Instant.now().toString())
                            )
                            val client = AndroidCloudSyncClient()
                            runCatching {
                                val gwSeq = ((driver.query("SELECT last_replica_seq FROM gateway_state WHERE id = 1").firstOrNull()?.get("last_replica_seq") as? Number)?.toLong()) ?: 0L
                                val delta = client.fetchReplicaDelta(creds, gwSeq, 100)
                                val changes = delta.optJSONArray("changes") ?: JSONArray()
                                if (changes.length() > 0) {
                                    CloudBootstrapImporter(driver).applyReplicaDeltas(creds.companyId, creds.outletId, changes)
                                }
                            }
                            handoverResp = client.failoverLocalViaGateway(creds, "MANUAL_LOCAL_HANDOVER")
                        }.onFailure { e ->
                            handoverErr = e.message
                        }
                    }

                    if (handoverResp != null && creds != null) {
                        val cloudGen = handoverResp!!.optLong("active_authority_generation", handoverResp!!.optLong("authorityGeneration", 1L))
                        driver.inImmediateTransaction {
                            driver.exec(
                                """
                                UPDATE gateway_state SET
                                    authority_mode = 'LOCAL_FAILOVER',
                                    authority_generation = MAX(authority_generation, ?),
                                    manual_local_mode = 1,
                                    authority_transition_state = 'IDLE',
                                    last_authority_error = NULL,
                                    updated_at = ?
                                WHERE id = 1
                                """.trimIndent(),
                                arrayOf(cloudGen, Instant.now().toString())
                            )
                        }
                        if (!GatewayForegroundService.isRunning) {
                            val intent = Intent(this, GatewayForegroundService::class.java).apply {
                                action = GatewayForegroundService.ACTION_START
                            }
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
                        }
                        GatewayForegroundService.broadcastAuthorityChanged(creds.companyId, "LOCAL_FAILOVER", true, "ACKNOWLEDGED_CLOUD_HANDOVER")
                        toastMsg = "Local Mode active (acknowledged handover)"
                        shouldOpenPos = true
                    } else {
                        val check = AndroidPosSupport.evaluateLeaseFailover(
                            driver,
                            lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                            failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                        )
                        if (!check.allowed) {
                            driver.exec(
                                "UPDATE gateway_state SET pending_local_takeover = 1, authority_transition_state = 'PREPARING_LOCAL', last_authority_error = ?, updated_at = ? WHERE id = 1",
                                arrayOf(check.reason, Instant.now().toString())
                            )
                            GatewayForegroundService.triggerSyncNow()
                            toastMsg = if (check.remainingWaitSeconds > 0L) {
                                "Switching to Local Mode in ${check.remainingWaitSeconds}s (safety lease active — will complete automatically)."
                            } else {
                                "Local Mode unavailable: ${check.reason}."
                            }
                        } else {
                            val (activated, reason) = AndroidPosSupport.activateLocalFailoverIfLeaseExpired(
                                driver,
                                lastUncertainHeartbeatSentMs = AndroidSyncWorker.lastUncertainHeartbeatSentMs,
                                failoverLeaseSeconds = AndroidSyncWorker.lastKnownFailoverLeaseSeconds
                            )
                            if (activated) {
                                driver.exec(
                                    "UPDATE gateway_state SET manual_local_mode = 1, pending_local_takeover = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                                    arrayOf(Instant.now().toString())
                                )
                                if (!GatewayForegroundService.isRunning) {
                                    val intent = Intent(this, GatewayForegroundService::class.java).apply {
                                        action = GatewayForegroundService.ACTION_START
                                    }
                                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) startForegroundService(intent) else startService(intent)
                                }
                                if (creds != null) {
                                    GatewayForegroundService.broadcastAuthorityChanged(creds.companyId, "LOCAL_FAILOVER", true, reason)
                                }
                                toastMsg = "Local Mode active ($reason)"
                                shouldOpenPos = true
                            } else {
                                toastMsg = "Local Mode denied: $reason"
                            }
                        }
                    }
                } catch (e: Exception) {
                    toastMsg = "Local Mode switch failed: ${e.message}"
                } finally {
                    driver.close()
                }
                runOnUiThread {
                    btnSwitchLocal.isEnabled = true
                    if (toastMsg.isNotBlank()) Toast.makeText(this, toastMsg, Toast.LENGTH_LONG).show()
                    refreshStatus()
                    if (shouldOpenPos) startActivity(Intent(this, PosWebViewActivity::class.java))
                }
            }.start()
        }

        val btnSwitchOnline = findViewById<Button>(R.id.btnSwitchOnlineMode)
        btnSwitchOnline.setOnClickListener {
            btnSwitchOnline.isEnabled = false
            Toast.makeText(this, "Synchronizing & restoring Online Mode...", Toast.LENGTH_SHORT).show()
            Thread {
                val driver = AndroidGatewaySqlDriver(this)
                var msg = "Synchronizing & restoring Online Mode..."
                try {
                    GatewayMigrations.migrateUp(driver)
                    driver.exec(
                        "UPDATE gateway_state SET manual_local_mode = 0, authority_transition_state = 'SYNCHRONIZING', updated_at = ? WHERE id = 1",
                        arrayOf(Instant.now().toString())
                    )
                    val pending = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                    val conflicts = ((driver.query("SELECT COUNT(*) AS c FROM sync_outbox WHERE status = 'CONFLICT'").firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                    val creds = loadGatewayCredentials(driver)
                    var restoredNow = false
                    if (creds != null && pending == 0L && conflicts == 0L) {
                        runCatching {
                            val resp = AndroidCloudSyncClient().restoreCloudPrimaryViaGateway(creds, 0)
                            val restoredMode = resp.optString("authority_mode", resp.optString("authorityMode", "CLOUD_PRIMARY"))
                            val restoredGen = resp.optLong("active_authority_generation", resp.optLong("authorityGeneration", 1L))
                            if (restoredMode == "CLOUD_PRIMARY") {
                                driver.exec(
                                    "UPDATE gateway_state SET authority_mode = 'CLOUD_PRIMARY', authority_generation = MAX(authority_generation, ?), manual_local_mode = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                                    arrayOf(restoredGen, Instant.now().toString())
                                )
                                GatewayForegroundService.broadcastAuthorityChanged(creds.companyId, "CLOUD_PRIMARY", false, "MANUAL_ONLINE_RESTORE")
                                restoredNow = true
                                msg = "Online · Cloud Primary restored"
                            }
                        }
                    }
                    if (!restoredNow) {
                        GatewayForegroundService.triggerSyncNow()
                        msg = "Synchronizing $pending pending op(s) before restoring Online Mode..."
                    }
                } catch (e: Exception) {
                    msg = "Online restore failed: ${e.message}"
                } finally {
                    driver.close()
                }
                runOnUiThread {
                    btnSwitchOnline.isEnabled = true
                    Toast.makeText(this, msg, Toast.LENGTH_LONG).show()
                    refreshStatus()
                }
            }.start()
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
                val key = GatewayForegroundService.getOrCreateBackupAesKey(this)
                val mgr = GatewayBackupManager(driver, key)
                val outDir = File(filesDir, "gateway_backups")
                val res = mgr.createEncryptedBackup(outDir)
                mgr.verifyBackup(res.backupFile, res.manifestFile)
                driver.close()
                Toast.makeText(this, "Encrypted backup verified (${res.invoiceCount} invoices)", Toast.LENGTH_LONG).show()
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

    private fun loadGatewayCredentials(driver: AndroidGatewaySqlDriver): GatewayCloudCredentials? {
        val row = driver.query("SELECT gateway_id, company_id, outlet_id, cloud_base_url FROM gateway_state WHERE id = 1").firstOrNull()
            ?: return null
        val sp = getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
        val cred = CredentialVault.decrypt(sp.getString("gateway_cloud_credential_enc", null)) ?: return null
        val baseUrl = (row["cloud_base_url"] as? String) ?: return null
        if (baseUrl.isBlank() || cred.isBlank()) return null
        return GatewayCloudCredentials(
            cloudBaseUrl = baseUrl,
            gatewayId = row["gateway_id"] as String,
            credential = cred,
            companyId = row["company_id"] as String,
            outletId = row["outlet_id"] as String
        )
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
