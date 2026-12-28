package com.eightitcafe.printagent.ui

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.eightitcafe.printagent.R
import com.eightitcafe.printagent.data.AppPreferences
import com.eightitcafe.printagent.gateway.AndroidCloudSyncClient
import com.eightitcafe.printagent.gateway.AndroidGatewaySqlDriver
import com.eightitcafe.printagent.gateway.CloudBootstrapImporter
import com.eightitcafe.printagent.gateway.GatewayCloudCredentials
import com.eightitcafe.printagent.gateway.GatewayForegroundService
import com.eightitcafe.printagent.gateway.GatewayMigrations
import com.eightitcafe.printagent.security.CredentialVault
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

/**
 * Guided customer setup wizard for enrolling the Android cashier tablet,
 * verifying the SHA-256 cloud snapshot, and initializing local SQLite.
 */
class ProvisioningWizardActivity : AppCompatActivity() {

    private lateinit var prefs: AppPreferences
    private lateinit var tvStatus: TextView
    private lateinit var tvLog: TextView
    private val log = StringBuilder()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_provisioning_wizard)

        prefs = AppPreferences(this)
        tvStatus = findViewById(R.id.tvWizardStatus)
        tvLog = findViewById(R.id.tvWizardLog)

        val etCloudUrl = findViewById<EditText>(R.id.etCloudUrl)
        val etAdminUser = findViewById<EditText>(R.id.etAdminUser)
        val etAdminPass = findViewById<EditText>(R.id.etAdminPass)
        val etGatewayName = findViewById<EditText>(R.id.etGatewayName)
        val btnRun = findViewById<Button>(R.id.btnRunProvisioning)

        etCloudUrl.setText(prefs.serverUrl)

        btnRun.setOnClickListener {
            val baseUrl = etCloudUrl.text.toString().trim().trimEnd('/')
            val user = etAdminUser.text.toString().trim()
            val pass = etAdminPass.text.toString()
            val gwName = etGatewayName.text.toString().trim().ifBlank { "8it Cashier Tablet" }
            if (baseUrl.isBlank() || user.isBlank() || pass.isBlank()) {
                tvStatus.text = "Cloud URL, admin username, and password are required."
                return@setOnClickListener
            }
            btnRun.isEnabled = false
            lifecycleScope.launch {
                runProvisioning(baseUrl, user, pass, gwName)
                btnRun.isEnabled = true
            }
        }
    }

    private fun appendStep(msg: String) {
        log.appendLine("• $msg")
        runOnUiThread { tvLog.text = log.toString() }
    }

    private suspend fun runProvisioning(baseUrl: String, user: String, pass: String, gwName: String) {
        withContext(Dispatchers.IO) {
            try {
                log.clear()
                val client = AndroidCloudSyncClient()
                appendStep("1/6 Checking cloud health at $baseUrl...")
                if (!client.checkHealth(baseUrl)) {
                    throw RuntimeException("Cloud backend unreachable at $baseUrl")
                }

                appendStep("2/6 Authenticating administrator...")
                val loginData = client.adminLogin(baseUrl, user, pass)
                val jwt = loginData.getString("token")

                appendStep("3/6 Fetching authorized outlets...")
                val outletsResp = client.listAdminOutlets(baseUrl, jwt)
                val outlets = outletsResp.optJSONArray("data") ?: outletsResp.optJSONArray("outlets")
                    ?: throw RuntimeException("No outlets returned by server.")
                val outletId = outlets.getJSONObject(0).getString("id")

                val sp = getSharedPreferences("gateway_secrets", Context.MODE_PRIVATE)
                val existingEncCred = sp.getString("gateway_cloud_credential_enc", null)
                val savedGwId = sp.getString("gateway_id", null)
                val savedCompanyId = sp.getString("gateway_company_id", null)
                val savedOutletId = sp.getString("gateway_outlet_id", null)
                val savedAuthGen = sp.getLong("gateway_auth_gen", 1L)

                var resumedCreds: GatewayCloudCredentials? = null
                var resumedAuthGen = savedAuthGen
                var resumedEnvelope: org.json.JSONObject? = null

                // Resume partial enrollment safely if encrypted credential already exists on this tablet
                if (!existingEncCred.isNullOrBlank()) {
                    try {
                        val existingCred = CredentialVault.decrypt(existingEncCred)
                        val recon = runCatching { client.fetchCloudReconciliation(baseUrl, jwt, outletId) }.getOrNull()
                        val gwHealth = recon?.optJSONObject("gatewayHealth")
                        val serverGw = recon?.optJSONObject("gateway")
                        val candidateGwId = savedGwId?.takeIf { it.isNotBlank() }
                            ?: gwHealth?.optString("gatewayId")?.takeIf { it.isNotBlank() }
                            ?: serverGw?.optString("id")?.takeIf { it.isNotBlank() }
                        val candidateCompanyId = savedCompanyId?.takeIf { it.isNotBlank() }
                            ?: recon?.optString("companyId")?.takeIf { it.isNotBlank() }
                            ?: outlets.getJSONObject(0).optString("company_id").takeIf { it.isNotBlank() }
                            ?: serverGw?.optString("company_id")?.takeIf { it.isNotBlank() }
                        val candidateOutletId = savedOutletId?.takeIf { it.isNotBlank() }
                            ?: recon?.optString("outletId")?.takeIf { it.isNotBlank() }
                            ?: outletId
                        if (!existingCred.isNullOrBlank() && !candidateGwId.isNullOrBlank() && !candidateCompanyId.isNullOrBlank()) {
                            appendStep("4/6 Resuming existing gateway registration $candidateGwId...")
                            val candidateCreds = GatewayCloudCredentials(baseUrl, candidateGwId, existingCred, candidateCompanyId, candidateOutletId)
                            val env = client.fetchProvisioningSnapshot(candidateCreds)
                            resumedCreds = candidateCreds
                            resumedAuthGen = gwHealth?.optLong("authorityGeneration", savedAuthGen)
                                ?: serverGw?.optLong("authority_generation", savedAuthGen)
                                ?: savedAuthGen
                            resumedEnvelope = env
                            sp.edit()
                                .putString("gateway_id", candidateGwId)
                                .putString("gateway_company_id", candidateCompanyId)
                                .putString("gateway_outlet_id", candidateOutletId)
                                .putLong("gateway_auth_gen", resumedAuthGen)
                                .apply()
                        }
                    } catch (_: Exception) {
                        resumedCreds = null
                        resumedEnvelope = null
                    }
                }

                val creds: GatewayCloudCredentials
                val authGen: Long
                val envelope: org.json.JSONObject
                if (resumedCreds != null && resumedEnvelope != null) {
                    creds = resumedCreds
                    authGen = resumedAuthGen
                    envelope = resumedEnvelope
                    appendStep("5/6 Existing gateway credential verified — skipping duplicate enrollment.")
                } else {
                    appendStep("4/6 Creating one-time enrollment token for outlet $outletId...")
                    val enrollTokenResp = client.createEnrollmentToken(baseUrl, jwt, outletId, gwName)
                    val token = enrollTokenResp.getString("enrollmentToken")

                    appendStep("5/6 Enrolling Android gateway & storing encrypted credential...")
                    val enrollCompanyId = enrollTokenResp.optString("companyId").takeIf { it.isNotBlank() }
                    val enrolled = client.enrollGateway(
                        cloudBaseUrl = baseUrl,
                        enrollmentToken = token,
                        gatewayName = gwName,
                        deviceFingerprint = "android-${UUID.randomUUID()}",
                        companyId = enrollCompanyId,
                        outletId = outletId
                    )
                    val gwObj = enrolled.optJSONObject("gateway")
                    val gatewayId = gwObj?.optString("id")?.takeIf { it.isNotBlank() } ?: enrolled.getString("gatewayId")
                    val credential = enrolled.getString("credential")
                    val companyId = gwObj?.optString("companyId")?.takeIf { it.isNotBlank() }
                        ?: enrolled.optString("companyId").takeIf { it.isNotBlank() }
                        ?: enrollCompanyId
                        ?: throw RuntimeException("Missing companyId from gateway enrollment response")
                    authGen = gwObj?.optLong("authorityGeneration", 1L) ?: enrolled.optLong("authorityGeneration", 1L)

                    sp.edit()
                        .putString("gateway_cloud_credential_enc", CredentialVault.encrypt(credential))
                        .putString("gateway_id", gatewayId)
                        .putString("gateway_company_id", companyId)
                        .putString("gateway_outlet_id", outletId)
                        .putLong("gateway_auth_gen", authGen)
                        .apply()

                    creds = GatewayCloudCredentials(baseUrl, gatewayId, credential, companyId, outletId)
                    appendStep("6/6 Downloading & verifying SHA-256 provisioning snapshot...")
                    envelope = client.fetchProvisioningSnapshot(creds)
                }

                val snapHybridCfg = envelope.optJSONObject("snapshot")?.optJSONObject("hybridConfig")
                val serverAuthorityMode = snapHybridCfg?.optString("authority_mode", "PROVISIONING")?.ifBlank { "PROVISIONING" } ?: "PROVISIONING"
                val driver = AndroidGatewaySqlDriver(this@ProvisioningWizardActivity)
                try {
                    GatewayMigrations.migrateUp(driver)
                    CloudBootstrapImporter(driver).importCloudProvisionEnvelope(
                        envelope = envelope,
                        cloudBaseUrl = baseUrl,
                        gatewayId = creds.gatewayId,
                        authorityGeneration = authGen,
                        authorityMode = serverAuthorityMode
                    )
                } finally {
                    driver.close()
                }
                prefs.gatewayMode = AppPreferences.MODE_HYBRID_GATEWAY
                val svcIntent = Intent(this@ProvisioningWizardActivity, GatewayForegroundService::class.java).apply {
                    action = GatewayForegroundService.ACTION_START
                }
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    startForegroundService(svcIntent)
                } else {
                    startService(svcIntent)
                }
                runOnUiThread {
                    tvStatus.text = "Provisioning complete! Local gateway is active."
                }
                appendStep("Completed successfully. Local gateway started automatically — you can now open POS.")
            } catch (e: Exception) {
                runOnUiThread {
                    tvStatus.text = "Provisioning error: ${e.message}"
                }
                appendStep("FAILED: ${e.message}")
            }
        }
    }
}
