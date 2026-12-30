package com.eightitcafe.printagent.gateway

import com.eightitcafe.printagent.data.PaymentItem
import com.eightitcafe.printagent.data.PrintJobItem
import com.eightitcafe.printagent.data.PrintJobPayload
import com.eightitcafe.printagent.data.PrintJobStore
import com.eightitcafe.printagent.data.PrinterDeviceConfig
import com.eightitcafe.printagent.escpos.EscPosBuilder
import com.eightitcafe.printagent.network.PrintTransmissionResult
import com.eightitcafe.printagent.transport.PrinterTransport
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.time.Instant
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

data class LocalPrintDispatchOutcome(
    val jobId: String,
    val jobType: String,
    val status: String,
    val printerIp: String,
    val printerPort: Int,
    val bytesWritten: Int = 0,
    val errorCode: String? = null,
    val errorMessage: String? = null
)

/**
 * Durable bridge between GatewayDatabase.print_jobs and the native Android Print Agent
 * (EscPosBuilder + PrinterTransport + PrintJobStore).
 * Prevents duplicate prints across restarts, blocks auto-reprint on UNCERTAIN delivery,
 * and supports authorized manual reprints with audit trail.
 */
class LocalGatewayPrintBridge(
    private val driver: GatewaySqlDriver,
    private val printJobStore: PrintJobStore,
    private val printerTransport: PrinterTransport,
    private val fallbackPrinterProvider: (role: String) -> PrinterDeviceConfig? = { null },
    private val onJobUpdated: (suspend (jobId: String, status: String, jobType: String) -> Unit)? = null
) {
    private val dispatchMutex = Mutex()
    private val attemptCounts = ConcurrentHashMap<String, Int>()

    suspend fun drainPendingJobs(companyId: String? = null, maxJobs: Int = 25): List<LocalPrintDispatchOutcome> {
        return dispatchMutex.withLock {
            val outcomes = mutableListOf<LocalPrintDispatchOutcome>()
            val jobs = if (companyId != null) {
                driver.query(
                    "SELECT * FROM print_jobs WHERE company_id = ? AND ownership_mode = 'LOCAL_GATEWAY' AND status IN ('PENDING','RETRY_WAIT') ORDER BY created_at ASC LIMIT ?",
                    arrayOf(companyId, maxJobs)
                )
            } else {
                driver.query(
                    "SELECT * FROM print_jobs WHERE ownership_mode = 'LOCAL_GATEWAY' AND status IN ('PENDING','RETRY_WAIT') ORDER BY created_at ASC LIMIT ?",
                    arrayOf(maxJobs)
                )
            }
            for (job in jobs) {
                outcomes.add(processSingleJob(job))
            }
            outcomes
        }
    }

    private suspend fun processSingleJob(job: Map<String, Any?>): LocalPrintDispatchOutcome {
        val jobId = job["id"] as String
        val compId = job["company_id"] as String
        val printerId = job["printer_id"] as? String
        val payloadJson = JSONObject(job["payload_json"] as String)
        val jobType = payloadJson.optString("type", if (job["kot_id"] != null) "KOT" else "RECEIPT")
        val attemptCount = attemptCounts.getOrDefault(jobId, 0)

        // Guard against duplicate physical printing via PrintJobStore
        val existing = printJobStore.getJob(jobId)
        if (existing != null && existing.executionState in setOf("SENT_TO_PRINTER", "PRINTER_STATUS_CONFIRMED", "ACKNOWLEDGED", "UNCERTAIN")) {
            val mappedStatus = if (existing.executionState == "UNCERTAIN") "UNCERTAIN" else "COMPLETED"
            driver.exec(
                "UPDATE print_jobs SET status = ?, local_status = ?, updated_at = ? WHERE id = ?",
                arrayOf(mappedStatus, mappedStatus, Instant.now().toString(), jobId)
            )
            return LocalPrintDispatchOutcome(jobId, jobType, mappedStatus, existing.printerIp, existing.printerPort, existing.bytesWritten)
        }

        val config = resolvePrinterConfig(compId, printerId, jobType)
        if (config == null || !config.isEnabled || config.ipAddress.isBlank()) {
            val nowIso = Instant.now().toString()
            attemptCounts[jobId] = attemptCount + 1
            driver.exec(
                "UPDATE print_jobs SET status = 'FAILED', local_status = 'FAILED', updated_at = ? WHERE id = ?",
                arrayOf(nowIso, jobId)
            )
            printJobStore.recordFailed(jobId, "PRINTER_NOT_CONFIGURED", "No active printer configured for $jobType", 0L)
            onJobUpdated?.invoke(jobId, "FAILED", jobType)
            return LocalPrintDispatchOutcome(jobId, jobType, "FAILED", "", 0, errorCode = "PRINTER_NOT_CONFIGURED", errorMessage = "No active printer configured")
        }

        // Claim atomically
        attemptCounts[jobId] = attemptCount + 1
        driver.exec(
            "UPDATE print_jobs SET status = 'CLAIMED', local_status = 'CLAIMED', updated_at = ? WHERE id = ? AND status IN ('PENDING','RETRY_WAIT')",
            arrayOf(Instant.now().toString(), jobId)
        )
        printJobStore.recordClaimed(jobId, jobId, jobType, config.ipAddress, config.port)

        val escPosBytes = buildEscPosBytes(config, jobType, payloadJson)
        val started = System.currentTimeMillis()
        val txResult = printerTransport.transmit(config, escPosBytes, checkStatusBeforePrint = true)
        val durationMs = (System.currentTimeMillis() - started).coerceAtLeast(0L)
        val nowIso = Instant.now().toString()

        return when (txResult) {
            is PrintTransmissionResult.Success -> {
                printJobStore.recordWritten(jobId, jobId, txResult.executionState, txResult.bytesWritten, durationMs)
                printJobStore.recordAcknowledged(jobId)
                driver.exec(
                    "UPDATE print_jobs SET status = 'COMPLETED', local_status = 'COMPLETED', updated_at = ? WHERE id = ?",
                    arrayOf(nowIso, jobId)
                )
                onJobUpdated?.invoke(jobId, "COMPLETED", jobType)
                LocalPrintDispatchOutcome(jobId, jobType, "COMPLETED", config.ipAddress, config.port, txResult.bytesWritten)
            }
            is PrintTransmissionResult.Failure -> {
                printJobStore.recordFailed(jobId, txResult.errorCode, txResult.message, durationMs)
                val nextStatus = if (txResult.isRetryable && (attemptCount + 1) < config.maxRetries) "RETRY_WAIT" else "FAILED"
                driver.exec(
                    "UPDATE print_jobs SET status = ?, local_status = ?, updated_at = ? WHERE id = ?",
                    arrayOf(nextStatus, nextStatus, nowIso, jobId)
                )
                onJobUpdated?.invoke(jobId, nextStatus, jobType)
                LocalPrintDispatchOutcome(jobId, jobType, nextStatus, config.ipAddress, config.port, errorCode = txResult.errorCode, errorMessage = txResult.message)
            }
            is PrintTransmissionResult.Uncertain -> {
                // CRITICAL SAFETY RULE: Never auto-reprint when physical delivery is uncertain!
                printJobStore.recordUncertain(jobId, txResult.errorCode, txResult.message, durationMs)
                driver.exec(
                    "UPDATE print_jobs SET status = 'UNCERTAIN', local_status = 'UNCERTAIN', updated_at = ? WHERE id = ?",
                    arrayOf(nowIso, jobId)
                )
                onJobUpdated?.invoke(jobId, "UNCERTAIN", jobType)
                LocalPrintDispatchOutcome(jobId, jobType, "UNCERTAIN", config.ipAddress, config.port, errorCode = txResult.errorCode, errorMessage = txResult.message)
            }
        }
    }

    fun manualReprint(user: GatewayAuthUser, originalJobId: String, reason: String = "Manual authorized reprint"): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER", "WAITER"))
        val rows = driver.query("SELECT * FROM print_jobs WHERE id = ? AND company_id = ?", arrayOf(originalJobId, user.companyId))
        if (rows.isEmpty()) throw GatewaySecurityException("PRINT_JOB_NOT_FOUND", 404, "Print job not found.")
        val orig = rows[0]
        val newJobId = UUID.randomUUID().toString()
        val nowIso = Instant.now().toString()
        val payload = JSONObject(orig["payload_json"] as String).apply {
            put("isReprint", true)
            put("reprintReason", reason)
        }
        driver.inImmediateTransaction {
            driver.exec(
                """
                INSERT INTO print_jobs (
                    id, company_id, kot_id, invoice_id, printer_id, payload_json,
                    status, ownership_mode, local_status, manual_reprint_of_job_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?, ?)
                """.trimIndent(),
                arrayOf(newJobId, user.companyId, orig["kot_id"], orig["invoice_id"], orig["printer_id"], payload.toString(), originalJobId, nowIso, nowIso)
            )
            AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "MANUAL_REPRINT", "PRINT_JOB", newJobId, JSONObject().apply {
                put("originalJobId", originalJobId)
                put("jobType", payload.optString("type", "RECEIPT"))
                put("reason", reason)
            })
        }
        return JSONObject().apply {
            put("jobId", newJobId)
            put("originalJobId", originalJobId)
            put("status", "PENDING")
        }
    }

    private fun resolvePrinterConfig(companyId: String, printerId: String?, jobType: String): PrinterDeviceConfig? {
        val role = when (jobType) {
            "KOT", "KOT_CANCELLATION", "PARCEL_KOT", "TRANSFER_NOTICE", "TABLE_TRANSFER_NOTICE" -> "KITCHEN_KOT"
            else -> "COUNTER_RECEIPT"
        }
        // Prefer the active local Print Agent printer configuration (unified with Settings/Test Print)
        val localOverride = fallbackPrinterProvider(role)
        if (localOverride != null && localOverride.isEnabled && localOverride.ipAddress.isNotBlank()) {
            return localOverride
        }
        val row = if (!printerId.isNullOrBlank()) {
            driver.query("SELECT * FROM printers WHERE id = ? AND company_id = ? AND is_active = 1", arrayOf(printerId, companyId)).firstOrNull()
        } else {
            driver.query("SELECT * FROM printers WHERE company_id = ? AND printer_role = ? AND is_active = 1 LIMIT 1", arrayOf(companyId, role)).firstOrNull()
        }
        if (row != null) {
            return PrinterDeviceConfig(
                id = row["id"] as String,
                printerCode = row["printer_code"] as String,
                displayName = row["printer_name"] as String,
                role = row["printer_role"] as String,
                ipAddress = row["ip_address"] as String,
                port = (row["port"] as Number).toInt(),
                paperWidthMm = 80,
                charactersPerLine = 48,
                isEnabled = true
            )
        }
        return null
    }

    fun buildEscPosBytes(config: PrinterDeviceConfig, jobType: String, payloadJson: JSONObject): ByteArray {
        val builder = EscPosBuilder(config)
        val isTransfer = jobType == "TRANSFER_NOTICE" || jobType == "TABLE_TRANSFER_NOTICE" || payloadJson.optBoolean("isTransferNotice", false)
        if (isTransfer) {
            val targetLabel = payloadJson.optString("targetLabel", payloadJson.optString("tableLabel", "New Table"))
            val sourceLabel = payloadJson.optString("sourceLabel", "")
            val timeStr = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
            return builder.init()
                .alignCenter()
                .doubleDivider()
                .bold(true).doubleSize(true)
                .line("TABLE TRANSFER - NO PREP")
                .doubleSize(false).bold(false)
                .doubleDivider()
                .alignLeft()
                .line("TIME: $timeStr")
                .apply { if (sourceLabel.isNotBlank()) line("FROM: $sourceLabel") }
                .line("TO:   $targetLabel")
                .doubleDivider()
                .alignCenter()
                .bold(true)
                .line("DO NOT PREPARE ITEMS AGAIN")
                .bold(false)
                .cut()
                .toByteArray()
        }

        if (jobType == "REFUND_VOUCHER") {
            return builder.init()
                .alignCenter()
                .doubleDivider()
                .bold(true).doubleSize(true)
                .line("REFUND VOUCHER")
                .doubleSize(false).bold(false)
                .doubleDivider()
                .alignLeft()
                .line("REFUND #: ${payloadJson.optString("refundNumber", "N/A")}")
                .line("INVOICE:  ${payloadJson.optString("invoiceNumber", "N/A")}")
                .line("AMOUNT:   Rs. ${payloadJson.optString("refundAmount", "0.00")}")
                .line("METHOD:   ${payloadJson.optString("refundMethod", "CASH")}")
                .line("REASON:   ${payloadJson.optString("reason", "")}")
                .doubleDivider()
                .cut()
                .toByteArray()
        }

        val itemsArr = payloadJson.optJSONArray("items") ?: JSONArray()
        val items = (0 until itemsArr.length()).map { i ->
            val o = itemsArr.getJSONObject(i)
            PrintJobItem(
                itemName = o.optString("item_name_snapshot", o.optString("itemName", o.optString("item_name", o.optString("name", "Item")))),
                brandName = o.optString("brand_name_snapshot", o.optString("brandName", "")),
                quantity = o.optInt("quantity", 1),
                unitPrice = o.optDouble("unitPrice", 0.0),
                lineTotal = o.optDouble("lineTotal", 0.0),
                notes = if (o.isNull("preparation_notes") && o.isNull("notes")) null else o.optString("preparation_notes", o.optString("notes", "")).ifBlank { null }
            )
        }
        val paymentsArr = payloadJson.optJSONArray("payments") ?: JSONArray()
        val payments = (0 until paymentsArr.length()).map { i ->
            val o = paymentsArr.getJSONObject(i)
            PaymentItem(
                method = o.optString("payment_method", o.optString("method", "CASH")),
                amount = o.optDouble("amount", 0.0)
            )
        }
        fun optNonBlank(obj: JSONObject, vararg keys: String): String? {
            for (k in keys) {
                if (!obj.isNull(k)) {
                    val v = obj.optString(k, "").trim()
                    if (v.isNotEmpty() && !v.equals("null", ignoreCase = true)) return v
                }
            }
            return null
        }

        val gwRow = driver.query("SELECT company_gstin, company_address FROM gateway_state WHERE id = 1").firstOrNull()
        val gwGstin = (gwRow?.get("company_gstin") as? String)?.trim()?.ifBlank { null }
        val gwAddress = (gwRow?.get("company_address") as? String)?.trim()?.ifBlank { null }

        val rawTable = optNonBlank(payloadJson, "tableNumber", "tableLabel", "consolidated_label")
            ?.replace(Regex("^Table\\s+", RegexOption.IGNORE_CASE), "")
            ?.trim()
            ?.ifBlank { null }
        val isReprintFlag = payloadJson.optBoolean("isReprint", false)
        val defaultTitle = if (jobType == "RECEIPT") {
            if (isReprintFlag) "TAX INVOICE (DUPLICATE / REPRINT)" else "TAX INVOICE"
        } else {
            jobType
        }

        val payload = PrintJobPayload(
            title = optNonBlank(payloadJson, "title") ?: defaultTitle,
            header = optNonBlank(payloadJson, "header") ?: "Seri's Hub & 8it Cafe",
            orderType = optNonBlank(payloadJson, "orderType", "order_type") ?: "DINE_IN",
            tableNumber = rawTable,
            parcelOrderNumber = optNonBlank(payloadJson, "parcelOrderNumber"),
            waiterName = optNonBlank(payloadJson, "waiterName"),
            cashierName = optNonBlank(payloadJson, "cashierName", "cashier_name"),
            kotNumber = optNonBlank(payloadJson, "kotNumber", "kot_number"),
            invoiceNumber = optNonBlank(payloadJson, "invoiceNumber", "invoice_number"),
            isReprint = isReprintFlag,
            createdAt = optNonBlank(payloadJson, "createdAt", "created_at") ?: "",
            items = items,
            gstin = optNonBlank(payloadJson, "gstin") ?: gwGstin ?: "32AAACA0000A1Z0",
            address = optNonBlank(payloadJson, "address") ?: gwAddress ?: "Swagathamad Kottakkal Kerala",
            subtotalGross = payloadJson.optDouble("subtotalGross", payloadJson.optDouble("subtotal", 0.0)),
            totalDiscountAmount = payloadJson.optDouble("totalDiscountAmount", payloadJson.optDouble("discount_total", 0.0)),
            totalTaxableAmount = payloadJson.optDouble("totalTaxableAmount", payloadJson.optDouble("subtotal", 0.0)),
            totalCgstAmount = payloadJson.optDouble("totalCgstAmount", payloadJson.optDouble("cgstTotal", 0.0)),
            totalSgstAmount = payloadJson.optDouble("totalSgstAmount", payloadJson.optDouble("sgstTotal", 0.0)),
            roundingAdjustment = payloadJson.optDouble("roundingAdjustment", 0.0),
            grandTotal = payloadJson.optDouble("grandTotal", payloadJson.optDouble("grand_total", 0.0)),
            payments = payments,
            cancellationReason = optNonBlank(payloadJson, "reason"),
            reprintReason = optNonBlank(payloadJson, "reprintReason"),
            batchNumber = if (payloadJson.isNull("batchNumber")) null else payloadJson.optInt("batchNumber"),
            isAdditional = payloadJson.optBoolean("isAdditional", false),
            customerName = optNonBlank(payloadJson, "customerName", "customer_name")
        )

        return when (jobType) {
            "KOT_CANCELLATION" -> builder.buildKotCancellation(payload)
            "KOT", "PARCEL_KOT" -> builder.buildKot(payload)
            else -> builder.buildReceipt(payload)
        }
    }
}
