package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.UUID

data class BillingLineItemInput(
    val productId: String,
    val quantity: Int,
    val notes: String? = null
)

data class TenderInput(
    val paymentMethod: String,
    val amountPaise: Long,
    val tenderedAmountPaise: Long? = null
)

/**
 * Checkpoint C1: Complete Android Local Billing, Payment, Refund & Shift Engine.
 * Produces paise-exact calculations matching Node.js billing.service.js and atomically
 * commits invoices, payments, shifts, refunds, and cloud sync_outbox bundles.
 */
class AndroidBillingEngine(
    private val driver: GatewaySqlDriver,
    private val sequenceAllocator: GatewaySequenceAllocator,
    private val inventoryEngine: AndroidInventoryEngine? = null
) {
    private val writeMutex = Mutex()
    private val dateFmt = DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneOffset.UTC)

    suspend fun createAndCheckoutInvoice(
        user: GatewayAuthUser,
        items: List<BillingLineItemInput>,
        tenders: List<TenderInput>,
        orderType: String = "COUNTER",
        discountPaise: Long = 0L,
        packagingChargePaise: Long = 0L,
        isInterstate: Boolean = false,
        customerName: String? = null,
        notes: String? = null,
        tableSessionId: String? = null,
        consolidatedSessionIds: List<String> = emptyList(),
        consolidatedLabel: String? = null,
        printerId: String? = null,
        idempotencyKey: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        if (items.isEmpty()) {
            throw GatewaySecurityException("EMPTY_CART", 400, "At least one item is required.")
        }

        AndroidPosSupport.findIdempotencyResponse(driver, user.companyId, idempotencyKey)?.let {
            return JSONObject(it.second).getJSONObject("data")
        }

        val dateKey = dateFmt.format(Instant.now())
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        val invoiceNumber = sequenceAllocator.allocateNextInvoiceNumber(user.companyId, ctx.gatewaySeries, dateKey)

        return writeMutex.withLock {
            val res = driver.inImmediateTransaction {
                val resolvedLines = mutableListOf<ParityLineRequest>()
                val itemRows = mutableListOf<JSONObject>()

                for (it in items) {
                    if (it.quantity <= 0) throw GatewaySecurityException("INVALID_QTY", 400, "Quantity must be positive.")
                    val pRows = driver.query(
                        """
                        SELECT p.id, p.brand_id, p.name, p.base_price_paise, p.tax_rate_id,
                               COALESCE(tr.rate_bps, 0) AS rate_bps, COALESCE(tr.is_inclusive, 0) AS is_inclusive
                        FROM products p
                        LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
                        WHERE p.id = ? AND p.company_id = ? AND p.is_active = 1
                        """.trimIndent(),
                        arrayOf(it.productId, user.companyId)
                    )
                    if (pRows.isEmpty()) {
                        throw GatewaySecurityException("PRODUCT_NOT_FOUND", 404, "Product ${it.productId} not found.")
                    }
                    val p = pRows[0]
                    val unitPrice = (p["base_price_paise"] as Number).toLong()
                    val rateBps = (p["rate_bps"] as Number).toInt()
                    val isInc = ((p["is_inclusive"] as Number).toInt()) != 0
                    val req = ParityLineRequest(unitPrice, it.quantity, rateBps, isInc)
                    resolvedLines.add(req)

                    val lineCalc = FinancialParityEngine.calculateInvoiceTotals(listOf(req), 0L, isInterstate)
                    itemRows.add(JSONObject().apply {
                        put("id", UUID.randomUUID().toString())
                        put("product_id", p["id"] as String)
                        put("brand_id", p["brand_id"] as String)
                        put("item_name_snapshot", p["name"] as String)
                        put("quantity", it.quantity)
                        put("unit_price_paise", unitPrice)
                        put("taxable_paise", lineCalc.taxablePaise)
                        put("cgst_paise", lineCalc.cgstPaise)
                        put("sgst_paise", lineCalc.sgstPaise)
                        put("igst_paise", lineCalc.igstPaise)
                        put("total_paise", lineCalc.grandTotalPaise)
                    })
                }

                val totals = FinancialParityEngine.calculateInvoiceTotals(resolvedLines, discountPaise, isInterstate)
                val finalGrandPaise = totals.grandTotalPaise + packagingChargePaise

                val sumTenders = tenders.sumOf { it.amountPaise }
                val isPartial = sumTenders in 1L until finalGrandPaise
                val paymentStatus = when {
                    sumTenders == finalGrandPaise && FinancialParityEngine.validateSplitTenders(finalGrandPaise, tenders.map { it.amountPaise }) -> "PAID"
                    isPartial -> "PARTIAL"
                    sumTenders == 0L && tenders.isEmpty() -> "PENDING"
                    else -> throw GatewaySecurityException("TENDER_MISMATCH", 400, "Tender sum $sumTenders does not match grand total $finalGrandPaise.")
                }

                val invoiceId = UUID.randomUUID().toString()
                val nowIso = Instant.now().toString()
                driver.exec(
                    """
                    INSERT INTO invoices (
                        id, company_id, invoice_number, financial_year, counter_code, cashier_id,
                        subtotal_gross_paise, total_discount_paise, total_taxable_paise,
                        total_cgst_paise, total_sgst_paise, total_igst_paise,
                        rounding_adjustment_paise, grand_total_paise, payment_status,
                        order_type, table_session_id, customer_name, is_consolidated,
                        is_interstate, packaging_charge_paise, notes, consolidated_label, created_at
                    ) VALUES (?, ?, ?, '2026-27', 'COUNTER-01', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(
                        invoiceId, user.companyId, invoiceNumber, user.userId,
                        totals.grossPaise, discountPaise, totals.taxablePaise,
                        totals.cgstPaise, totals.sgstPaise, totals.igstPaise,
                        totals.roundingPaise, finalGrandPaise, paymentStatus,
                        orderType, tableSessionId, customerName,
                        if (consolidatedSessionIds.isNotEmpty()) 1 else 0,
                        if (isInterstate) 1 else 0, packagingChargePaise, notes, consolidatedLabel, nowIso
                    )
                )

                for (ir in itemRows) {
                    driver.exec(
                        """
                        INSERT INTO invoice_items (
                            id, company_id, invoice_id, product_id, brand_id, item_name_snapshot,
                            quantity, unit_price_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(
                            ir.getString("id"), user.companyId, invoiceId, ir.getString("product_id"),
                            ir.getString("brand_id"), ir.getString("item_name_snapshot"), ir.getInt("quantity"),
                            ir.getLong("unit_price_paise"), ir.getLong("taxable_paise"), ir.getLong("cgst_paise"),
                            ir.getLong("sgst_paise"), ir.getLong("igst_paise"), ir.getLong("total_paise")
                        )
                    )
                }

                val paymentRows = JSONArray()
                for (t in tenders) {
                    if (t.paymentMethod !in setOf("CASH", "UPI", "CARD", "OTHER")) {
                        throw GatewaySecurityException("INVALID_PAYMENT_METHOD", 400, "Unsupported payment method ${t.paymentMethod}")
                    }
                    val tendered = if (t.paymentMethod == "CASH") {
                        val tv = t.tenderedAmountPaise ?: throw GatewaySecurityException("CASH_TENDERED_AMOUNT_REQUIRED", 400, "Cash tendered_amount is required.")
                        if (tv < t.amountPaise) throw GatewaySecurityException("INSUFFICIENT_CASH", 400, "Tendered amount cannot be less than payment amount.")
                        tv
                    } else t.amountPaise
                    val change = if (t.paymentMethod == "CASH") tendered - t.amountPaise else 0L
                    val payId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO payments (id, company_id, invoice_id, payment_method, amount_paise, tendered_amount_paise, change_returned_paise, status, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?)
                        """.trimIndent(),
                        arrayOf(payId, user.companyId, invoiceId, t.paymentMethod, t.amountPaise, tendered, change, nowIso)
                    )
                    paymentRows.put(JSONObject().apply {
                        put("id", payId)
                        put("payment_method", t.paymentMethod)
                        put("amount", AndroidPosSupport.formatPaise(t.amountPaise))
                        put("tendered_amount", AndroidPosSupport.formatPaise(tendered))
                        put("change_returned", AndroidPosSupport.formatPaise(change))
                        put("status", "SUCCESS")
                        put("created_at", nowIso)
                    })
                }

                val closedSessions = mutableListOf<String>()
                if (paymentStatus == "PAID") {
                    if (tableSessionId != null) closedSessions.add(tableSessionId)
                    closedSessions.addAll(consolidatedSessionIds)
                    for (sid in closedSessions.distinct()) {
                        driver.exec(
                            "UPDATE table_sessions SET status = 'COMPLETED', closed_at = ?, updated_at = ? WHERE id = ? AND company_id = ?",
                            arrayOf(nowIso, nowIso, sid, user.companyId)
                        )
                        if (consolidatedSessionIds.isNotEmpty()) {
                            driver.exec(
                                "INSERT OR IGNORE INTO consolidated_invoice_sessions (company_id, invoice_id, table_session_id) VALUES (?, ?, ?)",
                                arrayOf(user.companyId, invoiceId, sid)
                            )
                        }
                    }
                }

                val cogsAndMovs = if (paymentStatus == "PAID" && inventoryEngine != null) {
                    inventoryEngine.consumeStockForInvoiceTx(user.companyId, invoiceId, itemRows, closedSessions.distinct())
                } else {
                    Pair(JSONArray(), JSONArray())
                }

                val invoiceOutbox = JSONObject().apply {
                    put("invoice", JSONObject().apply {
                        put("id", invoiceId)
                        put("invoice_number", invoiceNumber)
                        put("financial_year", "2026-27")
                        put("counter_code", "COUNTER-01")
                        put("cashier_id", user.userId)
                        put("company_legal_name_snapshot", "8it Cafe")
                        put("company_gstin_snapshot", "29AAAAA0000A1Z5")
                        put("company_address_snapshot", "Bengaluru")
                        put("cashier_name_snapshot", user.fullName)
                        put("subtotal_gross", AndroidPosSupport.formatPaise(totals.grossPaise))
                        put("total_discount_amount", AndroidPosSupport.formatPaise(discountPaise))
                        put("total_taxable_amount", AndroidPosSupport.formatPaise(totals.taxablePaise))
                        put("total_cgst_amount", AndroidPosSupport.formatPaise(totals.cgstPaise))
                        put("total_sgst_amount", AndroidPosSupport.formatPaise(totals.sgstPaise))
                        put("total_igst_amount", AndroidPosSupport.formatPaise(totals.igstPaise))
                        put("rounding_adjustment", AndroidPosSupport.formatPaise(totals.roundingPaise))
                        put("grand_total", AndroidPosSupport.formatPaise(finalGrandPaise))
                        put("payment_status", paymentStatus)
                        put("order_type", orderType)
                        put("table_session_id", tableSessionId)
                        put("customer_name", customerName)
                        put("is_consolidated", consolidatedSessionIds.isNotEmpty())
                        put("consolidated_label", consolidatedLabel)
                        put("created_at", nowIso)
                    })
                    put("items", JSONArray(itemRows))
                    put("payments", paymentRows)
                    put("closedSessionIds", JSONArray(closedSessions.distinct()))
                    put("cogsSnapshots", cogsAndMovs.first)
                    put("stockMovements", cogsAndMovs.second)
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "INVOICE", invoiceId, "INVOICE_BUNDLE_SYNC", invoiceOutbox)

                if (printerId != null && paymentStatus == "PAID") {
                    val pjId = UUID.randomUUID().toString()
                    val pjPayload = JSONObject().apply {
                        put("type", "CUSTOMER_RECEIPT")
                        put("invoiceId", invoiceId)
                        put("invoiceNumber", invoiceNumber)
                        put("grandTotal", AndroidPosSupport.formatPaise(finalGrandPaise))
                    }
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(pjId, user.companyId, invoiceId, printerId, pjPayload.toString(), nowIso, nowIso)
                    )
                }

                AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "INVOICE_CHECKOUT", "INVOICE", invoiceId)

                val resultData = JSONObject().apply {
                    put("invoiceId", invoiceId)
                    put("invoiceNumber", invoiceNumber)
                    put("paymentStatus", paymentStatus)
                    put("grandTotalPaise", finalGrandPaise)
                    put("grandTotal", AndroidPosSupport.formatPaise(finalGrandPaise))
                    put("cgstPaise", totals.cgstPaise)
                    put("sgstPaise", totals.sgstPaise)
                    put("igstPaise", totals.igstPaise)
                    put("roundingPaise", totals.roundingPaise)
                }
                AndroidPosSupport.saveIdempotencyResponse(
                    driver, user.companyId, idempotencyKey, "/api/v1/billing/invoices",
                    201, JSONObject().apply { put("success", true); put("data", resultData) }.toString()
                )
                resultData
            }
            res
        }
    }

    suspend fun recordPartialPayment(
        user: GatewayAuthUser,
        invoiceId: String,
        tender: TenderInput,
        idempotencyKey: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        AndroidPosSupport.findIdempotencyResponse(driver, user.companyId, idempotencyKey)?.let {
            return JSONObject(it.second).getJSONObject("data")
        }
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val invRows = driver.query("SELECT * FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, user.companyId))
                if (invRows.isEmpty()) throw GatewaySecurityException("NOT_FOUND", 404, "Invoice not found.")
                val inv = invRows[0]
                if ((inv["payment_status"] as String) == "PAID") {
                    throw GatewaySecurityException("ALREADY_PAID", 400, "Invoice is already settled.")
                }
                val grand = (inv["grand_total_paise"] as Number).toLong()
                val paidSoFar = ((driver.query("SELECT COALESCE(SUM(amount_paise),0) AS s FROM payments WHERE invoice_id = ? AND status = 'SUCCESS'", arrayOf(invoiceId))[0]["s"] as Number).toLong())
                if (paidSoFar + tender.amountPaise > grand) {
                    throw GatewaySecurityException("OVERPAYMENT", 400, "Payment exceeds remaining balance.")
                }
                val nowIso = Instant.now().toString()
                val payId = UUID.randomUUID().toString()
                val tendered = tender.tenderedAmountPaise ?: tender.amountPaise
                driver.exec(
                    """
                    INSERT INTO payments (id, company_id, invoice_id, payment_method, amount_paise, tendered_amount_paise, change_returned_paise, status, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?)
                    """.trimIndent(),
                    arrayOf(payId, user.companyId, invoiceId, tender.paymentMethod, tender.amountPaise, tendered, tendered - tender.amountPaise, nowIso)
                )
                val newPaid = paidSoFar + tender.amountPaise
                val newStatus = if (newPaid == grand) "PAID" else "PARTIAL"
                driver.exec("UPDATE invoices SET payment_status = ? WHERE id = ?", arrayOf(newStatus, invoiceId))

                val out = JSONObject().apply {
                    put("invoiceId", invoiceId)
                    put("paymentId", payId)
                    put("paidTotalPaise", newPaid)
                    put("remainingPaise", grand - newPaid)
                    put("paymentStatus", newStatus)
                }
                AndroidPosSupport.saveIdempotencyResponse(
                    driver, user.companyId, idempotencyKey, "/api/v1/billing/invoices/$invoiceId/payments",
                    200, JSONObject().apply { put("success", true); put("data", out) }.toString()
                )
                AndroidPosSupport.enqueueOutbox(driver, ctx, "INVOICE", invoiceId, "INVOICE_BUNDLE_SYNC", JSONObject().apply {
                    put("invoice", JSONObject().apply {
                        put("id", invoiceId)
                        put("invoice_number", inv["invoice_number"])
                        put("financial_year", inv["financial_year"])
                        put("cashier_id", inv["cashier_id"])
                        put("company_legal_name_snapshot", "8it Cafe")
                        put("company_gstin_snapshot", "29AAAAA0000A1Z5")
                        put("company_address_snapshot", "Bengaluru")
                        put("cashier_name_snapshot", user.fullName)
                        put("subtotal_gross", AndroidPosSupport.formatPaise((inv["subtotal_gross_paise"] as Number).toLong()))
                        put("total_taxable_amount", AndroidPosSupport.formatPaise((inv["total_taxable_paise"] as Number).toLong()))
                        put("grand_total", AndroidPosSupport.formatPaise(grand))
                        put("payment_status", newStatus)
                    })
                    put("items", JSONArray())
                    put("payments", JSONArray().put(JSONObject().apply {
                        put("id", payId)
                        put("payment_method", tender.paymentMethod)
                        put("amount", AndroidPosSupport.formatPaise(tender.amountPaise))
                        put("tendered_amount", AndroidPosSupport.formatPaise(tendered))
                        put("status", "SUCCESS")
                    }))
                })
                out
            }
        }
    }

    suspend fun refundInvoice(
        user: GatewayAuthUser,
        invoiceId: String,
        refundAmountPaise: Long,
        refundMethod: String = "CASH",
        reason: String
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
        if (reason.isBlank()) throw GatewaySecurityException("REASON_REQUIRED", 400, "Refund reason is required.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val invRows = driver.query("SELECT * FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, user.companyId))
                if (invRows.isEmpty()) throw GatewaySecurityException("NOT_FOUND", 404, "Invoice not found.")
                val inv = invRows[0]
                val grand = (inv["grand_total_paise"] as Number).toLong()
                val alreadyRefunded = ((driver.query("SELECT COALESCE(SUM(refund_amount_paise),0) AS r FROM refund_vouchers WHERE invoice_id = ?", arrayOf(invoiceId))[0]["r"] as Number).toLong())
                if (refundAmountPaise <= 0 || alreadyRefunded + refundAmountPaise > grand) {
                    throw GatewaySecurityException("INVALID_REFUND_AMOUNT", 400, "Refund exceeds refundable invoice balance.")
                }

                val payRows = driver.query("SELECT id, amount_paise FROM payments WHERE invoice_id = ? AND status = 'SUCCESS' ORDER BY created_at ASC", arrayOf(invoiceId))
                if (payRows.isEmpty()) throw GatewaySecurityException("NO_PAYMENTS_TO_REFUND", 400, "No settled payments found.")

                val nowIso = Instant.now().toString()
                val rvId = UUID.randomUUID().toString()
                val rvNum = "RV-${ctx.gatewaySeries}-${System.currentTimeMillis()}"
                driver.exec(
                    """
                    INSERT INTO refund_vouchers (id, company_id, invoice_id, voucher_number, refund_amount_paise, refund_method, reason, refunded_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(rvId, user.companyId, invoiceId, rvNum, refundAmountPaise, refundMethod, reason, user.userId, nowIso)
                )

                var remaining = refundAmountPaise
                val allocArr = JSONArray()
                for (p in payRows) {
                    if (remaining <= 0) break
                    val pAmt = (p["amount_paise"] as Number).toLong()
                    val alloc = minOf(remaining, pAmt)
                    val alId = UUID.randomUUID().toString()
                    driver.exec(
                        "INSERT INTO refund_allocations (id, refund_voucher_id, payment_id, allocated_amount_paise, created_at) VALUES (?, ?, ?, ?, ?)",
                        arrayOf(alId, rvId, p["id"] as String, alloc, nowIso)
                    )
                    allocArr.put(JSONObject().apply {
                        put("id", alId)
                        put("payment_id", p["id"] as String)
                        put("allocated_amount", AndroidPosSupport.formatPaise(alloc))
                        put("created_at", nowIso)
                    })
                    remaining -= alloc
                }

                val cnId = UUID.randomUUID().toString()
                val cnNum = "CN-${ctx.gatewaySeries}-${System.currentTimeMillis()}"
                driver.exec(
                    """
                    INSERT INTO gst_credit_notes (
                        id, company_id, invoice_id, refund_voucher_id, credit_note_number,
                        subtotal_reversed_paise, cgst_reversed_paise, sgst_reversed_paise, igst_reversed_paise,
                        total_reversed_paise, reason, issued_by, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(cnId, user.companyId, invoiceId, rvId, cnNum, refundAmountPaise, refundAmountPaise, reason, user.userId, nowIso)
                )

                AndroidPosSupport.enqueueOutbox(driver, ctx, "REFUND", rvId, "REFUND_SYNC", JSONObject().apply {
                    put("refundVoucher", JSONObject().apply {
                        put("id", rvId)
                        put("invoice_id", invoiceId)
                        put("voucher_number", rvNum)
                        put("refund_amount", AndroidPosSupport.formatPaise(refundAmountPaise))
                        put("refund_method", refundMethod)
                        put("reason", reason)
                        put("refunded_by", user.userId)
                        put("created_at", nowIso)
                    })
                    put("allocations", allocArr)
                    put("creditNote", JSONObject().apply {
                        put("id", cnId)
                        put("invoice_id", invoiceId)
                        put("credit_note_number", cnNum)
                        put("total_reversed", AndroidPosSupport.formatPaise(refundAmountPaise))
                        put("reason", reason)
                        put("issued_by", user.userId)
                        put("created_at", nowIso)
                    })
                })

                JSONObject().apply {
                    put("refundVoucherId", rvId)
                    put("voucherNumber", rvNum)
                    put("creditNoteNumber", cnNum)
                    put("refundAmountPaise", refundAmountPaise)
                }
            }
        }
    }

    suspend fun openCashierShift(user: GatewayAuthUser, openingFloatPaise: Long): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        if (openingFloatPaise < 0) throw GatewaySecurityException("INVALID_FLOAT", 400, "Opening float cannot be negative.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val open = driver.query(
                    "SELECT id FROM cashier_shifts WHERE company_id = ? AND cashier_id = ? AND status = 'OPEN'",
                    arrayOf(user.companyId, user.userId)
                )
                if (open.isNotEmpty()) {
                    throw GatewaySecurityException("SHIFT_ALREADY_OPEN", 409, "An open shift already exists.")
                }
                val shiftId = UUID.randomUUID().toString()
                val nowIso = Instant.now().toString()
                driver.exec(
                    """
                    INSERT INTO cashier_shifts (id, company_id, cashier_id, opening_float_paise, expected_cash_paise, status, opened_at)
                    VALUES (?, ?, ?, ?, ?, 'OPEN', ?)
                    """.trimIndent(),
                    arrayOf(shiftId, user.companyId, user.userId, openingFloatPaise, openingFloatPaise, nowIso)
                )
                AndroidPosSupport.enqueueOutbox(driver, ctx, "CASHIER_SHIFT", shiftId, "CASHIER_SHIFT_SYNC", JSONObject().apply {
                    put("shift", JSONObject().apply {
                        put("id", shiftId)
                        put("cashier_id", user.userId)
                        put("opening_float", AndroidPosSupport.formatPaise(openingFloatPaise))
                        put("expected_cash", AndroidPosSupport.formatPaise(openingFloatPaise))
                        put("status", "OPEN")
                        put("opened_at", nowIso)
                    })
                })
                JSONObject().apply { put("shiftId", shiftId); put("status", "OPEN"); put("openingFloatPaise", openingFloatPaise) }
            }
        }
    }

    suspend fun closeCashierShift(user: GatewayAuthUser, shiftId: String, actualCashPaise: Long): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val rows = driver.query("SELECT * FROM cashier_shifts WHERE id = ? AND company_id = ?", arrayOf(shiftId, user.companyId))
                if (rows.isEmpty()) throw GatewaySecurityException("NOT_FOUND", 404, "Shift not found.")
                val sh = rows[0]
                if ((sh["status"] as String) == "CLOSED") throw GatewaySecurityException("SHIFT_CLOSED", 400, "Shift already closed.")
                val opening = (sh["opening_float_paise"] as Number).toLong()
                val openedAt = sh["opened_at"] as String
                val cashSales = ((driver.query("SELECT COALESCE(SUM(amount_paise),0) AS s FROM payments WHERE company_id = ? AND payment_method = 'CASH' AND status = 'SUCCESS' AND created_at >= ?", arrayOf(user.companyId, openedAt))[0]["s"] as Number).toLong())
                val cashRefunds = ((driver.query("SELECT COALESCE(SUM(refund_amount_paise),0) AS s FROM refund_vouchers WHERE company_id = ? AND refund_method = 'CASH' AND created_at >= ?", arrayOf(user.companyId, openedAt))[0]["s"] as Number).toLong())
                val outflows = ((driver.query("SELECT COALESCE(SUM(amount_paise),0) AS s FROM cash_drawer_movements WHERE shift_id = ? AND company_id = ?", arrayOf(shiftId, user.companyId))[0]["s"] as Number).toLong())

                val (expected, variance) = FinancialParityEngine.calculateCashDrawerVariance(opening, cashSales, cashRefunds, outflows, actualCashPaise)
                val nowIso = Instant.now().toString()
                driver.exec(
                    "UPDATE cashier_shifts SET expected_cash_paise = ?, actual_cash_paise = ?, variance_paise = ?, status = 'CLOSED', closed_at = ? WHERE id = ?",
                    arrayOf(expected, actualCashPaise, variance, nowIso, shiftId)
                )
                AndroidPosSupport.enqueueOutbox(driver, ctx, "CASHIER_SHIFT", shiftId, "CASHIER_SHIFT_SYNC", JSONObject().apply {
                    put("shift", JSONObject().apply {
                        put("id", shiftId)
                        put("cashier_id", sh["cashier_id"])
                        put("opening_float", AndroidPosSupport.formatPaise(opening))
                        put("expected_cash", AndroidPosSupport.formatPaise(expected))
                        put("actual_cash", AndroidPosSupport.formatPaise(actualCashPaise))
                        put("variance", AndroidPosSupport.formatPaise(variance))
                        put("status", "CLOSED")
                        put("opened_at", openedAt)
                        put("closed_at", nowIso)
                    })
                })
                JSONObject().apply {
                    put("shiftId", shiftId)
                    put("status", "CLOSED")
                    put("expectedCashPaise", expected)
                    put("actualCashPaise", actualCashPaise)
                    put("variancePaise", variance)
                }
            }
        }
    }

    fun listInvoices(companyId: String, limit: Int = 50): JSONArray {
        val rows = driver.query(
            "SELECT * FROM invoices WHERE company_id = ? ORDER BY created_at DESC LIMIT ?",
            arrayOf(companyId, limit)
        )
        return JSONArray().apply {
            for (r in rows) {
                put(JSONObject().apply {
                    put("id", r["id"])
                    put("invoice_number", r["invoice_number"])
                    put("grand_total", AndroidPosSupport.formatPaise((r["grand_total_paise"] as Number).toLong()))
                    put("payment_status", r["payment_status"])
                    put("order_type", r["order_type"])
                    put("customer_name", r["customer_name"])
                    put("created_at", r["created_at"])
                })
            }
        }
    }
}
