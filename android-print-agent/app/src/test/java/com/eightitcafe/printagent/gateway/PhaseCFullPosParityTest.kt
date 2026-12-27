package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.UUID

class PhaseCFullPosParityTest {

    private fun seedBaseData(driver: GatewaySqlDriver, companyId: String, outletId: String, gatewayId: String, userId: String) {
        driver.exec(
            """
            INSERT INTO gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, gateway_series, cloud_base_url, authority_generation, config_version, authority_mode, updated_at)
            VALUES (1, ?, ?, ?, 'Android Gateway', 'G1', 'https://8it-cafe-production.up.railway.app', 1, 1, 'HYBRID_ACTIVE', datetime('now'))
            """.trimIndent(),
            arrayOf(gatewayId, companyId, outletId)
        )
        driver.exec("INSERT INTO brands (id, company_id, name, code) VALUES ('b1', ?, '8it Cafe', '8IT')", arrayOf(companyId))
        driver.exec("INSERT INTO categories (id, company_id, brand_id, name) VALUES ('c1', ?, 'b1', 'Coffee')", arrayOf(companyId))
        driver.exec("INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive) VALUES ('t5', ?, 'GST 5%', 500, 0)", arrayOf(companyId))
        driver.exec("INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price_paise) VALUES ('p-latte', ?, 'b1', 'c1', 't5', 'LATTE', 'Cafe Latte', 15000)", arrayOf(companyId))
        driver.exec("INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count) VALUES ('tbl-1', ?, 1, 'Table 1', 1), ('tbl-2', ?, 2, 'Table 2', 1), ('tbl-3', ?, 3, 'Table 3', 1)", arrayOf(companyId, companyId, companyId))
        driver.exec("INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label) VALUES ('bg-1', ?, 'tbl-1', 1, '', 'Table 1'), ('bg-2', ?, 'tbl-2', 1, '', 'Table 2'), ('bg-3', ?, 'tbl-3', 1, '', 'Table 3')", arrayOf(companyId, companyId, companyId))
        driver.exec("INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port) VALUES ('pr-kit', ?, 'KIT', 'Kitchen', 'KITCHEN_KOT', '192.168.1.50', 9100), ('pr-rec', ?, 'REC', 'Receipt', 'COUNTER_RECEIPT', '192.168.1.51', 9100)", arrayOf(companyId, companyId))
        driver.exec("INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default) VALUES ('loc-1', ?, ?, 'MAIN', 'Main Store', 1)", arrayOf(companyId, outletId))
        driver.exec("INSERT INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis) VALUES ('ing-milk', ?, 'MILK', 'Milk', 'INGREDIENT', 600, 500000)", arrayOf(companyId))
        driver.exec("INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at) VALUES ('sb-1', ?, 'ing-milk', 'loc-1', 10000000, 0, 600, datetime('now'))", arrayOf(companyId))
        driver.exec("INSERT INTO product_recipes (id, company_id, product_id, version, is_active) VALUES ('rec-1', ?, 'p-latte', 1, 1)", arrayOf(companyId))
        driver.exec("INSERT INTO recipe_components (id, recipe_id, inventory_item_id, quantity_millis) VALUES ('rc-1', 'rec-1', 'ing-milk', 200000)", arrayOf())
        driver.exec("INSERT INTO suppliers (id, company_id, code, name) VALUES ('sup-1', ?, 'DAIRY', 'Dairy Co')", arrayOf(companyId))
        driver.exec("INSERT INTO expense_categories (id, company_id, code, name, expense_class) VALUES ('ec-1', ?, 'UTIL', 'Utilities', 'OPERATING')", arrayOf(companyId))
    }

    @Test
    fun `C1-C6 full offline restaurant lifecycle billing, merge, transfer, KOT, COGS, purchase, expense, shift, refund & reports`() = runBlocking {
        val tempDir = File(System.getProperty("java.io.tmpdir"), "pC-suite-${UUID.randomUUID()}")
        tempDir.mkdirs()
        val dbFile = File(tempDir, "gateway_c.db")
        val driver = JdbcGatewaySqlDriver(dbFile)
        try {
            GatewayMigrations.migrateUp(driver)
            assertEquals(GatewayMigrations.ALL.size.toLong(), (driver.query("SELECT COUNT(*) AS c FROM gateway_schema_migrations")[0]["c"] as Number).toLong())

            val companyId = UUID.randomUUID().toString()
            val outletId = UUID.randomUUID().toString()
            val gatewayId = UUID.randomUUID().toString()
            val adminUser = GatewayAuthUser(UUID.randomUUID().toString(), companyId, outletId, "admin", "Admin User", "ADMIN", 1)
            val waiterUser = GatewayAuthUser(UUID.randomUUID().toString(), companyId, outletId, "waiter", "Waiter User", "WAITER", 1)
            val cashierUser = GatewayAuthUser(UUID.randomUUID().toString(), companyId, outletId, "cashier", "Cashier User", "CASHIER", 1)

            seedBaseData(driver, companyId, outletId, gatewayId, adminUser.userId)

            val invEngine = AndroidInventoryEngine(driver)
            val seqAlloc = GatewaySequenceAllocator(driver)
            val billEngine = AndroidBillingEngine(driver, seqAlloc, invEngine)
            val tableEngine = AndroidTableAndKotEngine(driver, billEngine, invEngine)
            val supExpEngine = AndroidSupplierAndExpenseEngine(driver, invEngine)
            val reportsEngine = AndroidReportsEngine(driver)

            // 1. Open cashier shift (₹1000 float = 100000 paise)
            val shift = billEngine.openCashierShift(cashierUser, 100_000L)
            val shiftId = shift.getString("shiftId")

            // 2. Waiter opens Table 1 & Table 2, sends KOTs (reserves 2 * 200ml + 1 * 200ml = 600ml milk)
            val s1 = tableEngine.openTableSession(waiterUser, "tbl-1", "bg-1", "Arjun").getString("sessionId")
            val s2 = tableEngine.openTableSession(waiterUser, "tbl-2", "bg-2", "Meera").getString("sessionId")
            tableEngine.addOrderItemsAndSendKot(waiterUser, s1, listOf(BillingLineItemInput("p-latte", 2)), "pr-kit")
            tableEngine.addOrderItemsAndSendKot(waiterUser, s2, listOf(BillingLineItemInput("p-latte", 1)), "pr-kit")

            // Transfer Table 2 -> Table 3 (must create TRANSFER_NOTICE with noPrep=true, no duplicate KOT)
            val kotCountBeforeTransfer = (driver.query("SELECT COUNT(*) AS c FROM kots")[0]["c"] as Number).toLong()
            tableEngine.transferTableSession(waiterUser, s2, "tbl-3", "pr-kit")
            assertEquals(kotCountBeforeTransfer, (driver.query("SELECT COUNT(*) AS c FROM kots")[0]["c"] as Number).toLong())
            val transferPrint = driver.query("SELECT payload_json FROM print_jobs WHERE kot_id IS NULL ORDER BY created_at DESC LIMIT 1")
            assertTrue((transferPrint[0]["payload_json"] as String).contains("noPrep"))

            // Merge Table 1 & Table 3 (occupied requires confirmation)
            var mergeBlocked = false
            try { tableEngine.mergeTables(waiterUser, listOf("tbl-1", "tbl-3"), confirmMergeIfOccupied = false) } catch (e: GatewaySecurityException) {
                mergeBlocked = e.code == "OCCUPIED_MERGE_CONFIRMATION_REQUIRED"
            }
            assertTrue(mergeBlocked)
            tableEngine.mergeTables(waiterUser, listOf("tbl-1", "tbl-3"), confirmMergeIfOccupied = true)

            // 3. Combined Checkout (3 Lattes * 150 = 450 + 5% GST 22.50 => rounded 473.00 = 47300 paise) + Idempotency
            val idem = UUID.randomUUID().toString()
            val c1 = tableEngine.checkoutCombinedSessions(
                cashierUser, listOf(s1, s2),
                listOf(TenderInput("CASH", 47300L, 50000L)),
                "Table 1 + Table 3", idem
            )
            val c2 = tableEngine.checkoutCombinedSessions(
                cashierUser, listOf(s1, s2),
                listOf(TenderInput("CASH", 47300L, 50000L)),
                "Table 1 + Table 3", idem
            )
            assertEquals(c1.getString("invoiceNumber"), c2.getString("invoiceNumber"))
            assertEquals(47300L, c1.getLong("grandTotalPaise"))

            // Verify milk balance: 10000ml - (3 * 200ml) = 9400ml, reserved = 0
            val bal = driver.query("SELECT quantity_on_hand_millis, reserved_quantity_millis FROM stock_balances WHERE id = 'sb-1'")[0]
            assertEquals(9_400_000L, (bal["quantity_on_hand_millis"] as Number).toLong())
            assertEquals(0L, (bal["reserved_quantity_millis"] as Number).toLong())

            // 4. Concurrent Counter POS checkouts (6 parallel requests -> 6 unique sequences)
            val concurrent = (1..6).map {
                async {
                    billEngine.createAndCheckoutInvoice(
                        cashierUser,
                        listOf(BillingLineItemInput("p-latte", 1)),
                        listOf(TenderInput("CASH", 15800L, 20000L)),
                        orderType = "COUNTER"
                    )
                }
            }.awaitAll()
            assertEquals(6, concurrent.map { it.getString("invoiceNumber") }.toSet().size)

            // 5. Partial payment + final payment + Refund + GST Credit Note
            val partial = billEngine.createAndCheckoutInvoice(
                cashierUser,
                listOf(BillingLineItemInput("p-latte", 2)),
                listOf(TenderInput("CASH", 10000L, 10000L)),
                orderType = "PARCEL"
            )
            assertEquals("PARTIAL", partial.getString("paymentStatus"))
            val pInvId = partial.getString("invoiceId")
            val settled = billEngine.recordPartialPayment(cashierUser, pInvId, TenderInput("UPI", 21500L))
            assertEquals("PAID", settled.getString("paymentStatus"))

            val refund = billEngine.refundInvoice(adminUser, pInvId, 10000L, "CASH", "Customer spilled order")
            assertTrue(refund.getString("creditNoteNumber").startsWith("CN-G1-"))

            // 6. Supplier partial receiving + Cash drawer supplier payment + Expense approval/payment/attachment
            val po = supExpEngine.createAndReceivePurchase(
                cashierUser, "sup-1", "loc-1",
                listOf(PurchaseLineInput("ing-milk", 2_000_000L, 1_000_000L, 600L)),
                receiveNow = true
            )
            assertEquals("PARTIALLY_RECEIVED", po.getString("status"))
            supExpEngine.recordSupplierPayment(cashierUser, "sup-1", po.getString("purchaseId"), 5000L, "CASH", "POS_CASH_DRAWER", shiftId)

            val exp = supExpEngine.createExpense(cashierUser, "ec-1", "Ice & Milk Bags", 20000L, 10000L, "CASH", "POS_CASH_DRAWER", requiresApproval = true)
            assertEquals("PENDING_APPROVAL", exp.getString("approvalStatus"))
            assertEquals("PARTIALLY_PAID", exp.getString("paymentStatus"))
            val rev = supExpEngine.reviewExpense(adminUser, exp.getString("expenseId"), "APPROVED")
            assertEquals("APPROVED", rev.getString("approvalStatus"))

            val attFile = File(tempDir, "bill.pdf").apply { writeText("PDF-RECEIPT") }
            val attRes = supExpEngine.queueExpenseAttachment(cashierUser, exp.getString("expenseId"), attFile)
            assertEquals("PENDING_UPLOAD", attRes.getString("status"))

            // 7. Close cashier shift & check drawer reconciliation
            // Expected = 100000 + (47300 + 6*15800 + 10000) - 10000 (refund) - 5000 (sup) - 10000 (exp) = 227100
            val closedShift = billEngine.closeCashierShift(cashierUser, shiftId, 227100L)
            assertEquals(227100L, closedShift.getLong("expectedCashPaise"))
            assertEquals(0L, closedShift.getLong("variancePaise"))

            // 8. Local operational profitability & COGS report
            val report = reportsEngine.getProfitabilityAndSalesSummary(companyId)
            assertTrue(report.getLong("invoiceCount") == 8L)
            assertTrue(report.getLong("totalCogsPaise") > 0L)
            assertEquals(20000L, report.getLong("totalExpensesPaise"))

            // 9. Verify outbox generated valid cloud-compatible operation types
            val outboxTypes = driver.query("SELECT DISTINCT operation_type FROM sync_outbox").map { it["operation_type"] as String }.toSet()
            assertTrue(outboxTypes.containsAll(setOf(
                "INVOICE_BUNDLE_SYNC", "KOT_SYNC", "TABLE_SESSION_SYNC", "TABLE_OP_SYNC",
                "STOCK_MOVEMENT_SYNC", "SUPPLIER_PURCHASE_SYNC", "EXPENSE_BUNDLE_SYNC",
                "CASHIER_SHIFT_SYNC", "REFUND_SYNC"
            )))
        } finally {
            driver.close()
            tempDir.deleteRecursively()
        }
    }
}
