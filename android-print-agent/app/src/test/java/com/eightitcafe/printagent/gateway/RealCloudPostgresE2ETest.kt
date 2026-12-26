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

        val adminId = System.getenv("E2E_ADMIN_ID")!!
        val cashierId = System.getenv("E2E_CASHIER_ID")!!
        val waiterId = System.getenv("E2E_WAITER_ID")!!
        val latteId = System.getenv("E2E_PROD_LATTE_ID")!!
        val bunId = System.getenv("E2E_PROD_BUN_ID")!!
        val tbl1Id = System.getenv("E2E_TBL1_ID")!!
        val tbl2Id = System.getenv("E2E_TBL2_ID")!!
        val locId = System.getenv("E2E_LOC_ID")!!
        val invMilkId = System.getenv("E2E_INV_MILK_ID")!!
        val supplierId = System.getenv("E2E_SUPPLIER_ID")!!
        val expCatId = System.getenv("E2E_EXP_CAT_ID")!!

        val dbFile = File.createTempFile("real_pg_e2e_", ".db").apply { deleteOnExit() }
        val attFile = File.createTempFile("pg_receipt_", ".txt").apply {
            writeText("Real PostgreSQL attachment receipt bytes")
            deleteOnExit()
        }
        val driver = JdbcGatewaySqlDriver(dbFile)
        GatewayMigrations.migrateUp(driver)

        try {
            val client = AndroidCloudSyncClient()
            assertTrue(client.checkHealth(cloudUrl!!))

            // 1. Enroll, record heartbeat, download SHA-256 verified PostgreSQL snapshot, then activate HYBRID_ACTIVE
            val enrolled = client.enrollGateway(
                cloudBaseUrl = cloudUrl,
                enrollmentToken = enrollToken!!,
                gatewayName = "Android CI Tablet",
                deviceFingerprint = "ci-fp-1",
                companyId = companyId,
                outletId = outletId
            )
            val gwObj = enrolled.optJSONObject("gateway")
            val gatewayId = gwObj?.optString("id")?.takeIf { it.isNotBlank() } ?: enrolled.getString("gatewayId")
            val creds = GatewayCloudCredentials(cloudUrl, gatewayId, enrolled.getString("credential"), companyId!!, outletId!!)

            client.heartbeat(creds)
            val envelope = client.fetchProvisioningSnapshot(creds)
            val adminJwt = System.getenv("E2E_ADMIN_TOKEN")
            if (!adminJwt.isNullOrBlank()) {
                client.activateOutletHybrid(cloudUrl, adminJwt, outletId!!)
            }
            val importer = CloudBootstrapImporter(driver)
            importer.importCloudProvisionEnvelope(envelope, cloudUrl, gatewayId)

            // Configure offline staff PINs
            val future = Instant.now().plus(7, ChronoUnit.DAYS).toString()
            val now = Instant.now().toString()
            driver.exec(
                "INSERT OR REPLACE INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES (?, ?, ?, 'e2e_cashier', 'E2E Cashier', 'CASHIER', 1, ?, ?, 0, ?)",
                arrayOf(cashierId, companyId, outletId, GatewaySecurityManager.hashScopedPin("1234", "s1"), future, now)
            )
            driver.exec(
                "INSERT OR REPLACE INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES (?, ?, ?, 'e2e_waiter', 'E2E Waiter', 'WAITER', 1, ?, ?, 0, ?)",
                arrayOf(waiterId, companyId, outletId, GatewaySecurityManager.hashScopedPin("2222", "s2"), future, now)
            )
            driver.exec(
                "INSERT OR REPLACE INTO staff_offline_auth (user_id, company_id, outlet_id, username, full_name, role_code, token_version, pin_hash_scoped, max_offline_until, is_revoked, updated_at) VALUES (?, ?, ?, 'e2e_admin', 'E2E Admin', 'ADMIN', 1, ?, ?, 0, ?)",
                arrayOf(adminId, companyId, outletId, GatewaySecurityManager.hashScopedPin("9999", "s3"), future, now)
            )

            val sec = GatewaySecurityManager(driver) { "real-pg-e2e-jwt-secret-32-bytes!".toByteArray() }
            val (_, cashier) = sec.authenticateOfflinePin("e2e_cashier", "1234", companyId)
            val (_, waiter) = sec.authenticateOfflinePin("e2e_waiter", "2222", companyId)
            val (_, admin) = sec.authenticateOfflinePin("e2e_admin", "9999", companyId)

            val invEngine = AndroidInventoryEngine(driver)
            val seqAlloc = GatewaySequenceAllocator(driver)
            val billing = AndroidBillingEngine(driver, seqAlloc, invEngine)
            val tableKot = AndroidTableAndKotEngine(driver, billing, invEngine)
            val supExp = AndroidSupplierAndExpenseEngine(driver, invEngine)

            // 2. Execute full offline restaurant lifecycle
            billing.openCashierShift(cashier, 100_000L)
            val s1 = tableKot.openTableSession(waiter, tbl1Id, null, "Rifa").getString("sessionId")
            val s2 = tableKot.openTableSession(waiter, tbl2Id, null, "Arjun").getString("sessionId")
            tableKot.addOrderItemsAndSendKot(waiter, s1, listOf(BillingLineItemInput(latteId, 1)))
            tableKot.addOrderItemsAndSendKot(waiter, s2, listOf(BillingLineItemInput(bunId, 2)))
            tableKot.mergeTables(waiter, listOf(tbl1Id, tbl2Id), confirmMergeIfOccupied = true)

            // Consolidated checkout
            val combInv = tableKot.checkoutCombinedSessions(
                user = cashier,
                sessionIds = listOf(s1, s2),
                tenders = listOf(TenderInput("CASH", 37800L, 50000L)),
                consolidatedLabel = "Table 1 + Table 2",
                idempotencyKey = "pg-comb-1"
            )
            // Partial payment invoice + completion + refund
            val partInv = billing.createAndCheckoutInvoice(
                user = cashier,
                items = listOf(BillingLineItemInput(bunId, 1)),
                tenders = listOf(TenderInput("CASH", 5000L, 5000L)),
                idempotencyKey = "pg-part-1"
            )
            billing.recordPartialPayment(cashier, partInv.getString("invoiceId"), TenderInput("UPI", 5500L), "pg-part-2")
            billing.refundInvoice(admin, partInv.getString("invoiceId"), 2000L, "CASH", "Partial item refund")

            // Supplier purchase, expense & private attachment
            supExp.createAndReceivePurchase(
                cashier, supplierId, locId,
                listOf(PurchaseLineInput(invMilkId, 1_000_000L, 1_000_000L, 600L))
            )
            val expId = supExp.createExpense(cashier, expCatId, "Milk cups", 5000L, 5000L).getString("expenseId")
            val attSha = CloudBootstrapImporter.sha256Hex(attFile.readBytes())
            driver.exec(
                """
                INSERT INTO expense_attachment_sync_queue (id, company_id, outlet_id, gateway_id, expense_id, local_file_path, mime_type, file_size_bytes, file_sha256, upload_status, created_at)
                VALUES ('pg-att-1', ?, ?, ?, ?, ?, 'text/plain', ?, ?, 'PENDING', ?)
                """.trimIndent(),
                arrayOf(companyId, outletId, gatewayId, expId, attFile.absolutePath, attFile.length(), attSha, now)
            )

            // 3. Synchronize to actual Node.js + PostgreSQL
            val worker = AndroidSyncWorker(driver, client)
            val sync1 = worker.syncOnce(creds)
            assertTrue(sync1.cloudReachable)
            assertEquals(null, sync1.conflictError)
            assertEquals(null, sync1.transientError)
            assertTrue(sync1.acknowledgedCount >= 5)
            assertEquals(1, sync1.attachmentsUploaded)

            // 4. Verify zero pending outbox & exact reconciliation
            val recon = LocalReconciliationService(driver)
            val localSum = recon.computeLocalSummary(companyId)
            assertEquals(0L, localSum.pendingOutboxCount)
            assertEquals(0L, localSum.pendingAttachmentCount)
            assertEquals(2L, localSum.invoiceCount)
            assertTrue(combInv.getString("invoiceNumber").isNotBlank())
        } finally {
            driver.close()
        }
    }
}
