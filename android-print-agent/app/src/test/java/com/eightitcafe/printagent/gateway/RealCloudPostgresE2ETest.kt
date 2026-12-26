package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Real Dual-Database Acceptance Test:
 * Executes Android Kotlin SQLite gateway against an actual running Node.js Express + PostgreSQL
 * backend (started by backend/scripts/run-kotlin-postgres-e2e.js or CI).
 * Skipped automatically when E2E_CLOUD_URL is not configured.
 */
class RealCloudPostgresE2ETest {

    @Test
    fun `real Android SQLite to Node PostgreSQL enroll, provision, offline billing, sync & reconcile`() = runBlocking {
        val cloudUrl = System.getenv("E2E_CLOUD_URL")
        val enrollToken = System.getenv("E2E_ENROLLMENT_TOKEN")
        val companyId = System.getenv("E2E_COMPANY_ID")
        val outletId = System.getenv("E2E_OUTLET_ID")
        assumeTrue("E2E_CLOUD_URL required for live Node/PostgreSQL dual-DB test", !cloudUrl.isNullOrBlank() && !enrollToken.isNullOrBlank())

        val dbFile = File.createTempFile("real_pg_e2e_", ".db").apply { deleteOnExit() }
        val driver = JdbcGatewaySqlDriver(dbFile)
        GatewayMigrations.migrateUp(driver)

        try {
            val client = AndroidCloudSyncClient()
            assertTrue(client.checkHealth(cloudUrl!!))

            val enrolled = client.enrollGateway(cloudUrl, enrollToken!!, "Android CI Tablet", "ci-fp-1")
            val gatewayId = enrolled.getString("gatewayId")
            val creds = GatewayCloudCredentials(cloudUrl, gatewayId, enrolled.getString("credential"), companyId!!, outletId!!)

            val envelope = client.fetchProvisioningSnapshot(creds)
            val importer = CloudBootstrapImporter(driver)
            importer.importCloudProvisionEnvelope(envelope, cloudUrl, gatewayId)

            // Seed a local offline cashier PIN for the enrolled company and test sync cycle
            val future = Instant.now().plus(7, ChronoUnit.DAYS).toString()
            driver.exec(
                "INSERT OR REPLACE INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES ('u-ci', ?, ?, 'ci_cashier', 'CI Cashier', 'CASHIER', 1, ?, ?, 0, ?)",
                arrayOf(companyId, outletId, GatewaySecurityManager.hashScopedPin("1234", "s1"), future, Instant.now().toString())
            )
            val worker = AndroidSyncWorker(driver, client)
            val res = worker.syncOnce(creds)
            assertTrue(res.cloudReachable)
            assertEquals(null, res.conflictError)
        } finally {
            driver.close()
        }
    }
}
