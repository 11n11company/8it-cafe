package com.eightitcafe.printagent.gateway

import org.json.JSONObject

data class LocalReconciliationSummary(
    val invoiceCount: Long,
    val taxablePaise: Long,
    val taxPaise: Long,
    val grandTotalPaise: Long,
    val paidPaise: Long,
    val refundCount: Long,
    val refundPaise: Long,
    val expenseCount: Long,
    val expensePaise: Long,
    val pendingOutboxCount: Long,
    val conflictOutboxCount: Long,
    val pendingAttachmentCount: Long,
    val oldestUnsyncedAt: String?,
    val lastAcknowledgedSeq: Long,
    val lastSyncAt: String?
)

/**
 * Computes authoritative local SQLite financial & sync diagnostics and compares
 * acknowledged checkpoint totals with cloud PostgreSQL reconciliation data.
 */
class LocalReconciliationService(private val driver: GatewaySqlDriver) {

    fun computeLocalSummary(companyId: String): LocalReconciliationSummary {
        val invRow = driver.query(
            """
            SELECT COUNT(*) AS cnt,
                   COALESCE(SUM(total_taxable_paise), 0) AS taxable,
                   COALESCE(SUM(total_cgst_paise + total_sgst_paise + total_igst_paise), 0) AS tax,
                   COALESCE(SUM(grand_total_paise), 0) AS grand
            FROM invoices WHERE company_id = ?
            """.trimIndent(),
            arrayOf(companyId)
        ).first()
        val payRow = driver.query(
            "SELECT COALESCE(SUM(amount_paise), 0) AS paid FROM payments WHERE company_id = ? AND status = 'SUCCESS'",
            arrayOf(companyId)
        ).first()
        val refRow = driver.query(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(refund_amount_paise), 0) AS tot FROM refund_vouchers WHERE company_id = ?",
            arrayOf(companyId)
        ).first()
        val expRow = driver.query(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(amount_paise), 0) AS tot FROM expenses WHERE company_id = ?",
            arrayOf(companyId)
        ).first()
        val pendingRow = driver.query(
            "SELECT COUNT(*) AS cnt, MIN(created_at) AS oldest FROM sync_outbox WHERE company_id = ? AND status IN ('PENDING','RETRY_REQUIRED')",
            arrayOf(companyId)
        ).first()
        val conflictCount = ((driver.query(
            "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE company_id = ? AND status IN ('CONFLICT','VALIDATION_FAILED')",
            arrayOf(companyId)
        ).first()["cnt"] as Number).toLong())
        val attCount = ((driver.query(
            "SELECT COUNT(*) AS cnt FROM expense_attachment_sync_queue WHERE company_id = ? AND upload_status IN ('PENDING','RETRY_REQUIRED')",
            arrayOf(companyId)
        ).first()["cnt"] as Number).toLong())
        val cpRow = driver.query("SELECT last_acknowledged_seq FROM sync_checkpoints LIMIT 1").firstOrNull()
        val gwRow = driver.query("SELECT last_sync_at FROM gateway_state WHERE id = 1").firstOrNull()

        return LocalReconciliationSummary(
            invoiceCount = (invRow["cnt"] as Number).toLong(),
            taxablePaise = (invRow["taxable"] as Number).toLong(),
            taxPaise = (invRow["tax"] as Number).toLong(),
            grandTotalPaise = (invRow["grand"] as Number).toLong(),
            paidPaise = (payRow["paid"] as Number).toLong(),
            refundCount = (refRow["cnt"] as Number).toLong(),
            refundPaise = (refRow["tot"] as Number).toLong(),
            expenseCount = (expRow["cnt"] as Number).toLong(),
            expensePaise = (expRow["tot"] as Number).toLong(),
            pendingOutboxCount = (pendingRow["cnt"] as Number).toLong(),
            conflictOutboxCount = conflictCount,
            pendingAttachmentCount = attCount,
            oldestUnsyncedAt = pendingRow["oldest"] as? String,
            lastAcknowledgedSeq = (cpRow?.get("last_acknowledged_seq") as? Number)?.toLong() ?: 0L,
            lastSyncAt = gwRow?.get("last_sync_at") as? String
        )
    }

    fun compareWithCloud(local: LocalReconciliationSummary, cloudReconcileData: JSONObject): JSONObject {
        val cloudInvoices = cloudReconcileData.optLong("syncedInvoiceCount", cloudReconcileData.optLong("invoiceCount", -1L))
        val status = when {
            local.conflictOutboxCount > 0L -> "CONFLICT_DETECTED"
            local.pendingOutboxCount > 0L -> "PENDING_SYNC_AHEAD"
            cloudInvoices >= 0L && cloudInvoices != local.invoiceCount -> "DISCREPANCY"
            else -> "MATCHED"
        }
        return JSONObject().apply {
            put("status", status)
            put("localInvoiceCount", local.invoiceCount)
            put("cloudInvoiceCount", cloudInvoices)
            put("localGrandTotal", AndroidPosSupport.formatPaise(local.grandTotalPaise))
            put("localPaidTotal", AndroidPosSupport.formatPaise(local.paidPaise))
            put("localExpenseTotal", AndroidPosSupport.formatPaise(local.expensePaise))
            put("pendingOutboxCount", local.pendingOutboxCount)
            put("conflictOutboxCount", local.conflictOutboxCount)
            put("lastAcknowledgedSeq", local.lastAcknowledgedSeq)
        }
    }
}
