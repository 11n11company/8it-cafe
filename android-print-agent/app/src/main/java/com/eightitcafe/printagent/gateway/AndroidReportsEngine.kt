package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject

/**
 * Checkpoint C5: Android Local Financial, Inventory & Profitability Reports Engine.
 * Computes operational reports from local SQLite records without cloud dependency
 * and surfaces incomplete-cost warnings when historical COGS snapshots are missing.
 */
class AndroidReportsEngine(private val driver: GatewaySqlDriver) {

    fun getProfitabilityAndSalesSummary(companyId: String): JSONObject {
        val salesRow = driver.query(
            """
            SELECT COUNT(*) AS invoice_count,
                   COALESCE(SUM(grand_total_paise), 0) AS gross_sales_paise,
                   COALESCE(SUM(total_discount_paise), 0) AS total_discounts_paise,
                   COALESCE(SUM(total_taxable_paise), 0) AS net_sales_excl_gst_paise
            FROM invoices
            WHERE company_id = ? AND payment_status IN ('PAID', 'PARTIAL')
            """.trimIndent(),
            arrayOf(companyId)
        )[0]

        val refundRow = driver.query(
            "SELECT COALESCE(SUM(refund_amount_paise), 0) AS total_refunds_paise FROM refund_vouchers WHERE company_id = ?",
            arrayOf(companyId)
        )[0]

        val cogsRow = driver.query(
            """
            SELECT COALESCE(SUM(total_cogs_paise), 0) AS total_cogs_paise,
                   COALESCE(SUM(CASE WHEN cost_incomplete = 1 THEN 1 ELSE 0 END), 0) AS incomplete_count
            FROM invoice_item_cogs_snapshots
            WHERE company_id = ?
            """.trimIndent(),
            arrayOf(companyId)
        )[0]

        val wastageRow = driver.query(
            "SELECT COALESCE(SUM(total_cost_paise), 0) AS wastage_cost_paise FROM stock_movement_ledger WHERE company_id = ? AND movement_type = 'WASTAGE'",
            arrayOf(companyId)
        )[0]

        val expRow = driver.query(
            "SELECT COALESCE(SUM(amount_paise), 0) AS total_expenses_paise FROM expenses WHERE company_id = ? AND approval_status != 'REJECTED'",
            arrayOf(companyId)
        )[0]

        val stockValRow = driver.query(
            """
            SELECT COALESCE(SUM((quantity_on_hand_millis * average_cost_micros) / 100000), 0) AS stock_val_paise
            FROM stock_balances
            WHERE company_id = ?
            """.trimIndent(),
            arrayOf(companyId)
        )[0]

        val netSalesExclGst = (salesRow["net_sales_excl_gst_paise"] as Number).toLong() - (refundRow["total_refunds_paise"] as Number).toLong()
        val totalCogs = (cogsRow["total_cogs_paise"] as Number).toLong()
        val wastageCost = (wastageRow["wastage_cost_paise"] as Number).toLong()
        val totalExpenses = (expRow["total_expenses_paise"] as Number).toLong()
        val grossProfit = netSalesExclGst - totalCogs
        val operatingProfit = grossProfit - wastageCost - totalExpenses

        val payBreakdown = JSONArray()
        val payRows = driver.query(
            "SELECT payment_method, COALESCE(SUM(amount_paise), 0) AS total_paise FROM payments WHERE company_id = ? AND status = 'SUCCESS' GROUP BY payment_method",
            arrayOf(companyId)
        )
        for (p in payRows) {
            payBreakdown.put(JSONObject().apply {
                put("paymentMethod", p["payment_method"])
                put("totalPaise", (p["total_paise"] as Number).toLong())
                put("total", AndroidPosSupport.formatPaise((p["total_paise"] as Number).toLong()))
            })
        }

        return JSONObject().apply {
            put("invoiceCount", (salesRow["invoice_count"] as Number).toLong())
            put("grossSalesPaise", (salesRow["gross_sales_paise"] as Number).toLong())
            put("totalDiscountsPaise", (salesRow["total_discounts_paise"] as Number).toLong())
            put("totalRefundsPaise", (refundRow["total_refunds_paise"] as Number).toLong())
            put("netSalesExclGstPaise", netSalesExclGst)
            put("totalCogsPaise", totalCogs)
            put("wastageCostPaise", wastageCost)
            put("totalExpensesPaise", totalExpenses)
            put("grossProfitPaise", grossProfit)
            put("estimatedOperatingProfitPaise", operatingProfit)
            put("stockValuationPaise", (stockValRow["stock_val_paise"] as Number).toLong())
            put("incompleteCostSnapshots", (cogsRow["incomplete_count"] as Number).toLong())
            put("paymentBreakdown", payBreakdown)
            put("localOnlyWarning", "Includes local gateway records; cloud reports reflect last-synchronized state when offline.")
        }
    }
}
