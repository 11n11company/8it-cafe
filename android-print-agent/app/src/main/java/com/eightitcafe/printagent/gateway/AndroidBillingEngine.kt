package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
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
    private val dateFmt = DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneId.of("Asia/Kolkata"))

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
        idempotencyKey: String? = null,
        parcelOrderNumber: String? = null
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
        val resolvedParcelNumber = if (orderType.equals("PARCEL", ignoreCase = true)) {
            parcelOrderNumber?.trim()?.takeIf { it.matches(Regex("^PCL-\\d{8}-\\d{4,}$")) }
                ?: sequenceAllocator.allocateNextParcelNumber(user.companyId, dateKey)
        } else {
            null
        }

        return writeMutex.withLock {
            val res = driver.inImmediateTransaction {
                val resolvedLines = mutableListOf<ParityLineRequest>()
                val itemRows = mutableListOf<JSONObject>()

                for (it in items) {
                    if (it.quantity <= 0) throw GatewaySecurityException("INVALID_QTY", 400, "Quantity must be positive.")
                    val pRows = driver.query(
                        """
                        SELECT p.id, p.brand_id, p.name, p.base_price_paise, p.tax_rate_id,
                               COALESCE(b.name, '8it Cafe') AS brand_name,
                               COALESCE(b.code, '8IT') AS brand_code,
                               COALESCE(tr.rate_bps, 0) AS rate_bps,
                               CASE WHEN p.is_tax_inclusive IS NOT NULL THEN p.is_tax_inclusive ELSE COALESCE(tr.is_inclusive, 0) END AS is_inclusive
                        FROM products p
                        LEFT JOIN brands b ON b.id = p.brand_id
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
                        put("brand_name_snapshot", p["brand_name"] as String)
                        put("brand_code_snapshot", p["brand_code"] as String)
                        put("item_name_snapshot", p["name"] as String)
                        put("quantity", it.quantity)
                        put("unit_price_paise", unitPrice)
                        put("taxable_paise", lineCalc.taxablePaise)
                        put("cgst_paise", lineCalc.cgstPaise)
                        put("sgst_paise", lineCalc.sgstPaise)
                        put("igst_paise", lineCalc.igstPaise)
                        put("total_paise", lineCalc.grandTotalPaise)
                        put("unit_price", AndroidPosSupport.formatPaise(unitPrice))
                        put("gross_amount", AndroidPosSupport.formatPaise(unitPrice * it.quantity))
                        put("discount_amount", "0.00")
                        put("taxable_value", AndroidPosSupport.formatPaise(lineCalc.taxablePaise))
                        put("tax_rate_percentage", rateBps / 100.0)
                        put("cgst_rate", if (isInterstate) 0.0 else rateBps / 200.0)
                        put("cgst_amount", AndroidPosSupport.formatPaise(lineCalc.cgstPaise))
                        put("sgst_rate", if (isInterstate) 0.0 else rateBps / 200.0)
                        put("sgst_amount", AndroidPosSupport.formatPaise(lineCalc.sgstPaise))
                        put("igst_rate", if (isInterstate) rateBps / 100.0 else 0.0)
                        put("igst_amount", AndroidPosSupport.formatPaise(lineCalc.igstPaise))
                        put("line_total", AndroidPosSupport.formatPaise(lineCalc.grandTotalPaise))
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
                val cleanCustomerName = customerName?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
                val resolvedTableNumber = consolidatedLabel?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
                    ?: tableSessionId?.let { sid ->
                        driver.query(
                            """
                            SELECT COALESCE(ts.group_label_snapshot, rt.table_number) AS tbl
                            FROM table_sessions ts
                            LEFT JOIN restaurant_tables rt ON rt.id = ts.table_id
                            WHERE ts.id = ?
                            """.trimIndent(),
                            arrayOf(sid)
                        ).firstOrNull()?.get("tbl") as? String
                    }
                driver.exec(
                    """
                    INSERT INTO invoices (
                        id, company_id, invoice_number, financial_year, counter_code, cashier_id, cashier_name,
                        subtotal_gross_paise, total_discount_paise, total_taxable_paise,
                        total_cgst_paise, total_sgst_paise, total_igst_paise,
                        rounding_adjustment_paise, grand_total_paise, payment_status,
                        order_type, table_session_id, parcel_order_number, customer_name, is_consolidated,
                        is_interstate, packaging_charge_paise, notes, consolidated_label, created_at
                    ) VALUES (?, ?, ?, '2026-27', 'COUNTER-01', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(
                        invoiceId, user.companyId, invoiceNumber, user.userId, user.fullName,
                        totals.grossPaise, discountPaise, totals.taxablePaise,
                        totals.cgstPaise, totals.sgstPaise, totals.igstPaise,
                        totals.roundingPaise, finalGrandPaise, paymentStatus,
                        orderType, tableSessionId, resolvedParcelNumber, cleanCustomerName,
                        if (consolidatedSessionIds.isNotEmpty()) 1 else 0,
                        if (isInterstate) 1 else 0, packagingChargePaise, notes, resolvedTableNumber, nowIso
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
                        put("payment_status", if (paymentStatus == "PARTIAL") "PARTIALLY_PAID" else paymentStatus)
                        put("order_type", if (orderType == "DINE_IN" || tableSessionId != null) "DINE_IN" else "PARCEL")
                        put("table_session_id", tableSessionId)
                        if (resolvedParcelNumber != null) put("parcel_order_number", resolvedParcelNumber)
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

                val resolvedPrinterId = printerId ?: (driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'COUNTER_RECEIPT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String)
                if (resolvedPrinterId != null && paymentStatus == "PAID") {
                    val pjId = UUID.randomUUID().toString()
                    val pjItems = JSONArray().apply {
                        for (ir in itemRows) {
                            put(JSONObject().apply {
                                put("itemName", ir.getString("item_name_snapshot"))
                                put("quantity", ir.getInt("quantity"))
                                put("unitPrice", ir.getLong("unit_price_paise") / 100.0)
                                put("lineTotal", ir.getLong("total_paise") / 100.0)
                            })
                        }
                    }
                    val pjPayments = JSONArray().apply {
                        for (t in tenders) {
                            put(JSONObject().apply {
                                put("method", t.paymentMethod)
                                put("amount", t.amountPaise / 100.0)
                            })
                        }
                    }
                    val gwMeta = driver.query("SELECT company_gstin, company_address FROM gateway_state WHERE id = 1").firstOrNull()
                    val pjPayload = JSONObject().apply {
                        put("type", "RECEIPT")
                        put("title", "TAX INVOICE")
                        put("header", "Seri's Hub & 8it Cafe")
                        put("gstin", (gwMeta?.get("company_gstin") as? String)?.trim()?.ifBlank { null } ?: "32AAACA0000A1Z0")
                        put("address", (gwMeta?.get("company_address") as? String)?.trim()?.ifBlank { null } ?: "Swagathamad Kottakkal Kerala")
                        put("invoiceId", invoiceId)
                        put("invoiceNumber", invoiceNumber)
                        put("orderType", orderType)
                        if (resolvedParcelNumber != null) put("parcelOrderNumber", resolvedParcelNumber)
                        if (resolvedTableNumber != null) put("tableNumber", resolvedTableNumber)
                        put("cashierName", user.fullName)
                        if (cleanCustomerName != null) put("customerName", cleanCustomerName)
                        put("createdAt", nowIso)
                        put("items", pjItems)
                        put("payments", pjPayments)
                        put("subtotalGross", totals.grossPaise / 100.0)
                        put("totalDiscountAmount", discountPaise / 100.0)
                        put("totalTaxableAmount", totals.taxablePaise / 100.0)
                        put("subtotal", totals.taxablePaise / 100.0)
                        put("totalCgstAmount", totals.cgstPaise / 100.0)
                        put("cgstTotal", totals.cgstPaise / 100.0)
                        put("totalSgstAmount", totals.sgstPaise / 100.0)
                        put("sgstTotal", totals.sgstPaise / 100.0)
                        put("roundingAdjustment", totals.roundingPaise / 100.0)
                        put("grandTotal", finalGrandPaise / 100.0)
                        put("grand_total", finalGrandPaise / 100.0)
                    }
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(pjId, user.companyId, invoiceId, resolvedPrinterId, pjPayload.toString(), nowIso, nowIso)
                    )
                }

                AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "INVOICE_CHECKOUT", "INVOICE", invoiceId)

                val resultData = JSONObject().apply {
                    put("id", invoiceId)
                    put("invoice_id", invoiceId)
                    put("invoiceId", invoiceId)
                    put("invoice_number", invoiceNumber)
                    put("invoiceNumber", invoiceNumber)
                    if (resolvedParcelNumber != null) {
                        put("parcel_order_number", resolvedParcelNumber)
                        put("parcelOrderNumber", resolvedParcelNumber)
                    }
                    put("payment_status", paymentStatus)
                    put("paymentStatus", paymentStatus)
                    put("grandTotalPaise", finalGrandPaise)
                    put("grand_total", AndroidPosSupport.formatPaise(finalGrandPaise))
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

    suspend fun checkoutExistingInvoice(
        user: GatewayAuthUser,
        invoiceId: String,
        tenders: List<TenderInput>,
        customerName: String? = null,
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
                val paidSoFar = (driver.query("SELECT COALESCE(SUM(amount_paise),0) AS s FROM payments WHERE invoice_id = ? AND status = 'SUCCESS'", arrayOf(invoiceId))[0]["s"] as Number).toLong()
                val sumTenders = tenders.sumOf { it.amountPaise }
                if (paidSoFar + sumTenders > grand) {
                    throw GatewaySecurityException("OVERPAYMENT", 400, "Payment exceeds remaining balance.")
                }
                val nowIso = Instant.now().toString()
                val pjPayments = JSONArray()
                for (t in tenders) {
                    val payId = UUID.randomUUID().toString()
                    val tendered = t.tenderedAmountPaise ?: t.amountPaise
                    driver.exec(
                        """
                        INSERT INTO payments (id, company_id, invoice_id, payment_method, amount_paise, tendered_amount_paise, change_returned_paise, status, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 'SUCCESS', ?)
                        """.trimIndent(),
                        arrayOf(payId, user.companyId, invoiceId, t.paymentMethod, t.amountPaise, tendered, (tendered - t.amountPaise).coerceAtLeast(0L), nowIso)
                    )
                    pjPayments.put(JSONObject().apply {
                        put("method", t.paymentMethod)
                        put("amount", t.amountPaise / 100.0)
                    })
                }
                val newPaid = paidSoFar + sumTenders
                val newStatus = if (newPaid == grand) "PAID" else "PARTIAL"
                val finalCustomer = customerName?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
                    ?: (inv["customer_name"] as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
                driver.exec(
                    "UPDATE invoices SET payment_status = ?, customer_name = ?, cashier_name = COALESCE(cashier_name, ?) WHERE id = ?",
                    arrayOf(newStatus, finalCustomer, user.fullName, invoiceId)
                )

                val resolvedPrinterId = driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'COUNTER_RECEIPT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String
                if (resolvedPrinterId != null && newStatus == "PAID") {
                    val items = driver.query("SELECT * FROM invoice_items WHERE invoice_id = ?", arrayOf(invoiceId))
                    val pjItems = JSONArray().apply {
                        for (ir in items) {
                            put(JSONObject().apply {
                                put("itemName", ir["item_name_snapshot"])
                                put("quantity", ir["quantity"])
                                put("unitPrice", (ir["unit_price_paise"] as Number).toLong() / 100.0)
                                put("lineTotal", (ir["total_paise"] as Number).toLong() / 100.0)
                            })
                        }
                    }
                    val gwMeta = driver.query("SELECT company_gstin, company_address FROM gateway_state WHERE id = 1").firstOrNull()
                    val orderTypeStr = (inv["order_type"] as? String) ?: "COUNTER"
                    val invNoStr = inv["invoice_number"] as? String
                    val parcelNoStr = (inv["parcel_order_number"] as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
                        ?: if (orderTypeStr == "PARCEL") invNoStr else null
                    val tblLabel = (inv["consolidated_label"] as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
                    val pjPayload = JSONObject().apply {
                        put("type", "RECEIPT")
                        put("title", "TAX INVOICE")
                        put("header", "Seri's Hub & 8it Cafe")
                        put("gstin", (gwMeta?.get("company_gstin") as? String)?.trim()?.ifBlank { null } ?: "32AAACA0000A1Z0")
                        put("address", (gwMeta?.get("company_address") as? String)?.trim()?.ifBlank { null } ?: "Swagathamad Kottakkal Kerala")
                        put("invoiceId", invoiceId)
                        put("invoiceNumber", invNoStr)
                        put("orderType", orderTypeStr)
                        if (parcelNoStr != null) put("parcelOrderNumber", parcelNoStr)
                        if (tblLabel != null) put("tableNumber", tblLabel)
                        put("cashierName", (inv["cashier_name"] as? String)?.takeIf { it.isNotBlank() } ?: user.fullName)
                        if (finalCustomer != null) put("customerName", finalCustomer)
                        put("createdAt", (inv["created_at"] as? String) ?: nowIso)
                        put("items", pjItems)
                        put("payments", pjPayments)
                        put("subtotalGross", (inv["subtotal_gross_paise"] as Number).toLong() / 100.0)
                        put("totalDiscountAmount", (inv["total_discount_paise"] as Number).toLong() / 100.0)
                        put("totalTaxableAmount", (inv["total_taxable_paise"] as Number).toLong() / 100.0)
                        put("subtotal", (inv["total_taxable_paise"] as Number).toLong() / 100.0)
                        put("totalCgstAmount", (inv["total_cgst_paise"] as Number).toLong() / 100.0)
                        put("cgstTotal", (inv["total_cgst_paise"] as Number).toLong() / 100.0)
                        put("totalSgstAmount", (inv["total_sgst_paise"] as Number).toLong() / 100.0)
                        put("sgstTotal", (inv["total_sgst_paise"] as Number).toLong() / 100.0)
                        put("roundingAdjustment", (inv["rounding_adjustment_paise"] as Number).toLong() / 100.0)
                        put("grandTotal", grand / 100.0)
                        put("grand_total", grand / 100.0)
                    }
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(UUID.randomUUID().toString(), user.companyId, invoiceId, resolvedPrinterId, pjPayload.toString(), nowIso, nowIso)
                    )
                }

                val out = JSONObject().apply {
                    put("id", invoiceId)
                    put("invoice_id", invoiceId)
                    put("invoiceId", invoiceId)
                    put("invoice_number", inv["invoice_number"])
                    put("invoiceNumber", inv["invoice_number"])
                    put("payment_status", newStatus)
                    put("paymentStatus", newStatus)
                    put("grandTotalPaise", grand)
                    put("grand_total", AndroidPosSupport.formatPaise(grand))
                }
                AndroidPosSupport.saveIdempotencyResponse(
                    driver, user.companyId, idempotencyKey, "/api/v1/billing/invoices/$invoiceId/checkout",
                    200, JSONObject().apply { put("success", true); put("data", out) }.toString()
                )
                val syncBundle = buildInvoiceBundlePayloadFromDb(driver, user.companyId, invoiceId, user.fullName)
                    ?: throw GatewaySecurityException("SYNC_BUNDLE_INVALID", 500, "Failed to assemble invoice sync bundle.")
                AndroidPosSupport.enqueueOutbox(driver, ctx, "INVOICE", invoiceId, "INVOICE_BUNDLE_SYNC", syncBundle)
                out
            }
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
                val syncBundle = buildInvoiceBundlePayloadFromDb(driver, user.companyId, invoiceId, user.fullName)
                    ?: throw GatewaySecurityException("SYNC_BUNDLE_INVALID", 500, "Failed to assemble invoice sync bundle.")
                AndroidPosSupport.enqueueOutbox(driver, ctx, "INVOICE", invoiceId, "INVOICE_BUNDLE_SYNC", syncBundle)
                out
            }
        }
    }

    suspend fun refundInvoice(
        user: GatewayAuthUser,
        invoiceId: String,
        refundAmountPaise: Long,
        refundMethod: String = "CASH",
        reason: String,
        adminCommandId: String? = null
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

                val out = JSONObject().apply {
                    put("refundVoucherId", rvId)
                    put("voucherNumber", rvNum)
                    put("creditNoteNumber", cnNum)
                    put("refundAmountPaise", refundAmountPaise)
                }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "REFUND_INVOICE", "EXECUTED", out.toString())
                out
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

    fun calculateCartPreview(
        companyId: String,
        items: List<BillingLineItemInput>,
        discountPaise: Long = 0L,
        packagingChargePaise: Long = 0L,
        isInterstate: Boolean = false
    ): JSONObject {
        if (items.isEmpty()) {
            return JSONObject().apply {
                put("subtotal", "0.00")
                put("taxTotal", "0.00")
                put("cgstTotal", "0.00")
                put("sgstTotal", "0.00")
                put("igstTotal", "0.00")
                put("discountTotal", AndroidPosSupport.formatPaise(discountPaise))
                put("packagingCharge", AndroidPosSupport.formatPaise(packagingChargePaise))
                put("grandTotal", AndroidPosSupport.formatPaise(packagingChargePaise))
                put("items", JSONArray())
            }
        }
        val resolvedLines = mutableListOf<ParityLineRequest>()
        val lineOutputs = JSONArray()
        for (it in items) {
            if (it.quantity <= 0) continue
            val pRows = driver.query(
                """
                SELECT p.id, p.name, p.base_price_paise, COALESCE(tr.rate_bps, 0) AS rate_bps,
                       CASE WHEN p.is_tax_inclusive IS NOT NULL THEN p.is_tax_inclusive ELSE COALESCE(tr.is_inclusive, 0) END AS is_inclusive
                FROM products p
                LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
                WHERE p.id = ? AND p.company_id = ? AND p.is_active = 1
                """.trimIndent(),
                arrayOf(it.productId, companyId)
            )
            if (pRows.isEmpty()) throw GatewaySecurityException("PRODUCT_NOT_FOUND", 404, "Product ${it.productId} not found.")
            val p = pRows[0]
            val unitPrice = (p["base_price_paise"] as Number).toLong()
            val req = ParityLineRequest(unitPrice, it.quantity, (p["rate_bps"] as Number).toInt(), ((p["is_inclusive"] as Number).toInt()) != 0)
            resolvedLines.add(req)
            val single = FinancialParityEngine.calculateInvoiceTotals(listOf(req), 0L, isInterstate)
            lineOutputs.put(JSONObject().apply {
                put("productId", p["id"])
                put("name", p["name"])
                put("quantity", it.quantity)
                put("unitPrice", AndroidPosSupport.formatPaise(unitPrice))
                put("lineTotal", AndroidPosSupport.formatPaise(single.grandTotalPaise))
            })
        }
        val totals = FinancialParityEngine.calculateInvoiceTotals(resolvedLines, discountPaise, isInterstate)
        val totalTaxPaise = totals.cgstPaise + totals.sgstPaise + totals.igstPaise
        val grandWithPkg = totals.grandTotalPaise + packagingChargePaise
        return JSONObject().apply {
            put("subtotal", AndroidPosSupport.formatPaise(totals.taxablePaise))
            put("taxTotal", AndroidPosSupport.formatPaise(totalTaxPaise))
            put("cgstTotal", AndroidPosSupport.formatPaise(totals.cgstPaise))
            put("sgstTotal", AndroidPosSupport.formatPaise(totals.sgstPaise))
            put("igstTotal", AndroidPosSupport.formatPaise(totals.igstPaise))
            put("discountTotal", AndroidPosSupport.formatPaise(discountPaise))
            put("packagingCharge", AndroidPosSupport.formatPaise(packagingChargePaise))
            put("grandTotal", AndroidPosSupport.formatPaise(grandWithPkg))
            put("grandTotalPaise", grandWithPkg)
            put("items", lineOutputs)
        }
    }

    fun getInvoice(companyId: String, invoiceId: String): JSONObject {
        val rows = driver.query("SELECT * FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, companyId))
        if (rows.isEmpty()) throw GatewaySecurityException("INVOICE_NOT_FOUND", 404, "Invoice not found.")
        val inv = rows[0]
        val items = driver.query("SELECT * FROM invoice_items WHERE invoice_id = ?", arrayOf(invoiceId))
        val payments = driver.query("SELECT * FROM payments WHERE invoice_id = ? ORDER BY created_at ASC", arrayOf(invoiceId))
        val refunds = driver.query("SELECT * FROM refund_vouchers WHERE invoice_id = ? ORDER BY created_at ASC", arrayOf(invoiceId))
        val taxTotalPaise = (inv["total_cgst_paise"] as Number).toLong() +
            (inv["total_sgst_paise"] as Number).toLong() +
            (inv["total_igst_paise"] as Number).toLong()
        val paidSumPaise = payments.filter { (it["status"] as? String) == "SUCCESS" }
            .sumOf { (it["amount_paise"] as Number).toLong() }
        val resolvedCashierName = (inv["cashier_name"] as? String)?.trim()?.ifBlank { null }
            ?: (inv["cashier_id"] as? String)?.let { cid ->
                driver.query("SELECT full_name FROM staff_offline_auth WHERE user_id = ? LIMIT 1", arrayOf(cid))
                    .firstOrNull()?.get("full_name") as? String
            }
        val gwMeta = driver.query("SELECT company_gstin, company_address FROM gateway_state WHERE id = 1").firstOrNull()
        val resolvedGstin = (gwMeta?.get("company_gstin") as? String)?.trim()?.ifBlank { null } ?: "32AAACA0000A1Z0"
        val resolvedAddress = (gwMeta?.get("company_address") as? String)?.trim()?.ifBlank { null } ?: "Swagathamad Kottakkal Kerala"
        return JSONObject().apply {
            put("id", inv["id"])
            put("invoice_number", inv["invoice_number"])
            put("order_type", inv["order_type"])
            put("payment_status", inv["payment_status"])
            put("parcel_order_number", inv["parcel_order_number"])
            put("customer_name", inv["customer_name"])
            put("consolidated_label", inv["consolidated_label"])
            put("cashier_name", resolvedCashierName)
            put("gstin", resolvedGstin)
            put("address", resolvedAddress)
            put("subtotal_gross", AndroidPosSupport.formatPaise((inv["subtotal_gross_paise"] as Number).toLong()))
            put("subtotal", AndroidPosSupport.formatPaise((inv["total_taxable_paise"] as Number).toLong()))
            put("tax_total", AndroidPosSupport.formatPaise(taxTotalPaise))
            put("cgst_total", AndroidPosSupport.formatPaise((inv["total_cgst_paise"] as Number).toLong()))
            put("sgst_total", AndroidPosSupport.formatPaise((inv["total_sgst_paise"] as Number).toLong()))
            put("discount_total", AndroidPosSupport.formatPaise((inv["total_discount_paise"] as Number).toLong()))
            put("rounding_adjustment", AndroidPosSupport.formatPaise((inv["rounding_adjustment_paise"] as Number).toLong()))
            put("grand_total", AndroidPosSupport.formatPaise((inv["grand_total_paise"] as Number).toLong()))
            put("paid_amount", AndroidPosSupport.formatPaise(paidSumPaise))
            put("created_at", inv["created_at"])
            put("items", JSONArray().apply {
                for (it in items) {
                    put(JSONObject().apply {
                        put("id", it["id"])
                        put("product_id", it["product_id"])
                        put("item_name", it["item_name_snapshot"])
                        put("quantity", it["quantity"])
                        put("unit_price", AndroidPosSupport.formatPaise((it["unit_price_paise"] as Number).toLong()))
                        put("line_total", AndroidPosSupport.formatPaise((it["total_paise"] as Number).toLong()))
                    })
                }
            })
            put("payments", JSONArray().apply {
                for (p in payments) {
                    put(JSONObject().apply {
                        put("id", p["id"])
                        put("payment_method", p["payment_method"])
                        put("amount", AndroidPosSupport.formatPaise((p["amount_paise"] as Number).toLong()))
                        put("status", p["status"])
                        put("created_at", p["created_at"])
                    })
                }
            })
            put("refunds", JSONArray().apply {
                for (r in refunds) {
                    put(JSONObject().apply {
                        put("id", r["id"])
                        put("refund_number", r["voucher_number"])
                        put("refund_amount", AndroidPosSupport.formatPaise((r["refund_amount_paise"] as Number).toLong()))
                        put("reason", r["reason"])
                        put("created_at", r["created_at"])
                    })
                }
            })
        }
    }

    suspend fun enqueueReceiptReprint(user: GatewayAuthUser, invoiceId: String, printerId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        val inv = getInvoice(user.companyId, invoiceId)
        val jobId = UUID.randomUUID().toString()
        val nowIso = Instant.now().toString()
        val resolvedPrinter = printerId ?: (driver.query(
            "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'COUNTER_RECEIPT' AND is_active = 1 LIMIT 1",
            arrayOf(user.companyId)
        ).firstOrNull()?.get("id") as? String)
        driver.inImmediateTransaction {
            AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
            if (resolvedPrinter == null) throw GatewaySecurityException("PRINTER_NOT_FOUND", 404, "No active receipt printer configured.")
            val rawRows = driver.query("SELECT * FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, user.companyId))
            val rawInv = rawRows.firstOrNull()
            val items = driver.query("SELECT * FROM invoice_items WHERE invoice_id = ?", arrayOf(invoiceId))
            val payments = driver.query("SELECT * FROM payments WHERE invoice_id = ? AND status = 'SUCCESS' ORDER BY created_at ASC", arrayOf(invoiceId))
            val pjItems = JSONArray().apply {
                for (it in items) {
                    put(JSONObject().apply {
                        put("itemName", it["item_name_snapshot"])
                        put("quantity", it["quantity"])
                        put("unitPrice", (it["unit_price_paise"] as Number).toLong() / 100.0)
                        put("lineTotal", (it["total_paise"] as Number).toLong() / 100.0)
                    })
                }
            }
            val pjPayments = JSONArray().apply {
                for (p in payments) {
                    put(JSONObject().apply {
                        put("method", p["payment_method"])
                        put("amount", (p["amount_paise"] as Number).toLong() / 100.0)
                    })
                }
            }
            val orderTypeStr = (rawInv?.get("order_type") as? String) ?: inv.optString("order_type", "COUNTER")
            val invNoStr = (rawInv?.get("invoice_number") as? String) ?: inv.optString("invoice_number", "")
            val parcelNoStr = (rawInv?.get("parcel_order_number") as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
                ?: if (orderTypeStr == "PARCEL" && invNoStr.isNotBlank()) invNoStr else null
            val tblLabel = (rawInv?.get("consolidated_label") as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            val custName = (rawInv?.get("customer_name") as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            val cashierDisplay = if (!inv.isNull("cashier_name")) inv.optString("cashier_name", "").trim().ifBlank { null } else null
            val reprintPayload = JSONObject().apply {
                put("type", "RECEIPT")
                put("title", "TAX INVOICE (DUPLICATE / REPRINT)")
                put("header", "Seri's Hub & 8it Cafe")
                put("gstin", inv.optString("gstin", "32AAACA0000A1Z0"))
                put("address", inv.optString("address", "Swagathamad Kottakkal Kerala"))
                put("invoiceId", invoiceId)
                put("invoiceNumber", invNoStr)
                put("orderType", orderTypeStr)
                if (parcelNoStr != null) put("parcelOrderNumber", parcelNoStr)
                if (tblLabel != null) put("tableNumber", tblLabel)
                put("cashierName", cashierDisplay ?: user.fullName)
                if (custName != null) put("customerName", custName)
                put("isReprint", true)
                put("createdAt", (rawInv?.get("created_at") as? String) ?: nowIso)
                put("items", pjItems)
                put("payments", pjPayments)
                put("subtotalGross", ((rawInv?.get("subtotal_gross_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("totalDiscountAmount", ((rawInv?.get("total_discount_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("totalTaxableAmount", ((rawInv?.get("total_taxable_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("subtotal", ((rawInv?.get("total_taxable_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("totalCgstAmount", ((rawInv?.get("total_cgst_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("cgstTotal", ((rawInv?.get("total_cgst_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("totalSgstAmount", ((rawInv?.get("total_sgst_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("sgstTotal", ((rawInv?.get("total_sgst_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("roundingAdjustment", ((rawInv?.get("rounding_adjustment_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("grandTotal", ((rawInv?.get("grand_total_paise") as? Number)?.toLong() ?: 0L) / 100.0)
                put("grand_total", ((rawInv?.get("grand_total_paise") as? Number)?.toLong() ?: 0L) / 100.0)
            }
            driver.exec(
                "INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)",
                arrayOf(jobId, user.companyId, invoiceId, resolvedPrinter, reprintPayload.toString(), nowIso, nowIso)
            )
            AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "MANUAL_RECEIPT_REPRINT", "PRINT_JOB", jobId, JSONObject().apply {
                put("invoiceId", invoiceId)
                put("invoiceNumber", inv.optString("invoice_number"))
            })
        }
        return JSONObject().apply { put("jobId", jobId); put("status", "PENDING") }
    }

    fun getCashierSummary(user: GatewayAuthUser): JSONObject {
        val openShift = driver.query(
            "SELECT * FROM cashier_shifts WHERE company_id = ? AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1",
            arrayOf(user.companyId)
        ).firstOrNull()
        val todayPrefix = dateFmt.format(Instant.now()).let { "${it.substring(0, 4)}-${it.substring(4, 6)}-${it.substring(6, 8)}" }
        val salesRow = driver.query(
            "SELECT COUNT(*) AS cnt, COALESCE(SUM(grand_total_paise),0) AS tot FROM invoices WHERE company_id = ? AND created_at LIKE ?",
            arrayOf(user.companyId, "$todayPrefix%")
        ).first()
        return JSONObject().apply {
            put("todayInvoiceCount", (salesRow["cnt"] as Number).toInt())
            put("todaySalesTotal", AndroidPosSupport.formatPaise((salesRow["tot"] as Number).toLong()))
            if (openShift != null) {
                put("activeShift", JSONObject().apply {
                    put("id", openShift["id"])
                    put("cashierId", openShift["cashier_id"])
                    put("openingFloat", AndroidPosSupport.formatPaise((openShift["opening_float_paise"] as Number).toLong()))
                    put("openedAt", openShift["opened_at"])
                })
            } else {
                put("activeShift", JSONObject.NULL)
            }
        }
    }

    fun listReconciliations(companyId: String, limit: Int = 30): JSONArray {
        val rows = driver.query("SELECT * FROM cashier_shifts WHERE company_id = ? ORDER BY opened_at DESC LIMIT ?", arrayOf(companyId, limit))
        return JSONArray().apply {
            for (r in rows) {
                put(JSONObject().apply {
                    put("id", r["id"])
                    put("cashier_id", r["cashier_id"])
                    put("status", r["status"])
                    put("opening_float", AndroidPosSupport.formatPaise((r["opening_float_paise"] as Number).toLong()))
                    put("expected_cash", (r["expected_cash_paise"] as? Number)?.let { AndroidPosSupport.formatPaise(it.toLong()) } ?: JSONObject.NULL)
                    put("actual_cash", (r["actual_cash_paise"] as? Number)?.let { AndroidPosSupport.formatPaise(it.toLong()) } ?: JSONObject.NULL)
                    put("variance", (r["variance_paise"] as? Number)?.let { AndroidPosSupport.formatPaise(it.toLong()) } ?: JSONObject.NULL)
                    put("opened_at", r["opened_at"])
                    put("closed_at", r["closed_at"] ?: JSONObject.NULL)
                })
            }
        }
    }

    fun listInvoices(companyId: String, limit: Int = 50, offset: Int = 0, status: String? = null, fromIso: String? = null, toIso: String? = null): JSONArray {
        val where = StringBuilder("WHERE i.company_id = ?")
        val args = mutableListOf<Any?>(companyId)
        if (!status.isNullOrBlank()) {
            where.append(" AND i.payment_status = ?")
            args.add(status)
        }
        if (!fromIso.isNullOrBlank()) {
            where.append(" AND i.created_at >= ?")
            args.add(fromIso)
        }
        if (!toIso.isNullOrBlank()) {
            where.append(" AND i.created_at <= ?")
            args.add(toIso)
        }
        args.add(limit)
        args.add(offset)
        val rows = driver.query(
            """
            SELECT i.*, u.full_name AS cashier_full_name, u.username AS cashier_username,
                   (SELECT GROUP_CONCAT(DISTINCT p.payment_method) FROM payments p WHERE p.invoice_id = i.id AND p.status IN ('CAPTURED', 'SUCCESS')) AS payment_methods,
                   (SELECT COALESCE(SUM(ii.quantity), 0) FROM invoice_items ii WHERE ii.invoice_id = i.id) AS item_count,
                   (SELECT k.parcel_order_number FROM kots k WHERE k.invoice_id = i.id AND k.parcel_order_number IS NOT NULL ORDER BY k.created_at DESC LIMIT 1) AS kot_parcel_ref
            FROM invoices i
            LEFT JOIN staff_offline_auth u ON u.user_id = i.cashier_id
            $where
            ORDER BY i.created_at DESC LIMIT ? OFFSET ?
            """.trimIndent(),
            args.toTypedArray()
        )
        return JSONArray().apply {
            for (r in rows) {
                val totalStr = AndroidPosSupport.formatPaise((r["grand_total_paise"] as Number).toLong())
                val cashierName = (r["cashier_full_name"] as? String)?.ifBlank { null }
                    ?: (r["cashier_username"] as? String)?.ifBlank { null }
                    ?: "Cashier"
                val parcelRef = (r["parcel_order_number"] as? String)?.ifBlank { null }
                    ?: (r["kot_parcel_ref"] as? String)?.ifBlank { null }
                val payMethod = (r["payment_methods"] as? String)?.ifBlank { null }
                put(JSONObject().apply {
                    put("id", r["id"])
                    put("invoice_number", r["invoice_number"])
                    put("grand_total", totalStr)
                    put("total_amount", totalStr)
                    put("payment_status", r["payment_status"])
                    put("order_type", r["order_type"])
                    put("customer_name", r["customer_name"])
                    put("parcel_reference", parcelRef ?: JSONObject.NULL)
                    put("parcel_order_number", parcelRef ?: JSONObject.NULL)
                    put("cashier_name_snapshot", cashierName)
                    put("created_by_name", cashierName)
                    put("cashier_name", cashierName)
                    put("payment_method", payMethod ?: JSONObject.NULL)
                    put("item_count", (r["item_count"] as? Number)?.toInt() ?: 0)
                    put("created_at", r["created_at"])
                })
            }
        }
    }

    suspend fun deleteEligibleInvoice(
        companyId: String,
        userId: String,
        invoiceId: String,
        reason: String? = null,
        adminCommandId: String? = null
    ): JSONObject = writeMutex.withLock {
        driver.inImmediateTransaction {
            val ctx = AndroidPosSupport.requireGatewayAuthority(driver, companyId)
            val rows = driver.query("SELECT * FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, companyId))
            if (rows.isEmpty()) throw GatewaySecurityException("INVOICE_NOT_FOUND", 404, "Invoice not found.")
            val inv = rows[0]
            val payStatus = (inv["payment_status"] as? String) ?: "PAID"
            if (payStatus !in setOf("PENDING", "DRAFT")) {
                throw GatewaySecurityException("INVOICE_NOT_ELIGIBLE", 409, "Paid or partially paid invoices cannot be permanently deleted; use refund workflow.")
            }
            val payCount = ((driver.query("SELECT COUNT(*) AS c FROM payments WHERE invoice_id = ? AND status = 'SUCCESS'", arrayOf(invoiceId)).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            val kotCount = ((driver.query("SELECT COUNT(*) AS c FROM kots WHERE invoice_id = ?", arrayOf(invoiceId)).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
            if (payCount > 0L || kotCount > 0L) {
                throw GatewaySecurityException("INVOICE_HAS_DEPENDENCIES", 409, "Invoices with payments or dispatched KOTs cannot be deleted.")
            }
            driver.exec("DELETE FROM invoice_items WHERE invoice_id = ? AND company_id = ?", arrayOf(invoiceId, companyId))
            driver.exec("DELETE FROM invoices WHERE id = ? AND company_id = ?", arrayOf(invoiceId, companyId))
            AndroidPosSupport.recordAudit(driver, companyId, userId, "INVOICE_DELETED_ADMIN", "INVOICE", invoiceId, JSONObject().apply {
                put("invoiceNumber", inv["invoice_number"])
                if (!reason.isNullOrBlank()) put("reason", reason)
            })
            AndroidPosSupport.enqueueOutbox(driver, ctx, "INVOICE", invoiceId, "INVOICE_DELETED_SYNC", JSONObject().apply {
                put("invoiceId", invoiceId)
                put("invoiceNumber", inv["invoice_number"])
            })
            val out = JSONObject().apply {
                put("deleted", true)
                put("invoiceId", invoiceId)
                put("invoiceNumber", inv["invoice_number"])
            }
            AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "DELETE_INVOICE", "EXECUTED", out.toString())
            out
        }
    }

    companion object {
        /**
         * Reconstructs a complete, schema-compliant INVOICE_BUNDLE_SYNC payload from
         * authoritative SQLite records (`invoices`, `invoice_items`, `payments`).
         * Returns null if the invoice or its line items do not exist, or if a settled
         * invoice has no corresponding payment rows (never fabricates records).
         */
        fun buildInvoiceBundlePayloadFromDb(
            driver: GatewaySqlDriver,
            companyId: String,
            invoiceId: String,
            fallbackCashierName: String? = null,
            closedSessionIds: List<String> = emptyList(),
            cogsSnapshots: JSONArray = JSONArray(),
            stockMovements: JSONArray = JSONArray()
        ): JSONObject? {
            val inv = driver.query(
                "SELECT * FROM invoices WHERE id = ? AND company_id = ?",
                arrayOf(invoiceId, companyId)
            ).firstOrNull() ?: return null

            val itemRows = driver.query(
                """
                SELECT ii.*, COALESCE(b.name, '8it Cafe') AS brand_name, COALESCE(b.code, '8IT') AS brand_code
                FROM invoice_items ii
                LEFT JOIN brands b ON b.id = ii.brand_id
                WHERE ii.invoice_id = ? AND ii.company_id = ?
                """.trimIndent(),
                arrayOf(invoiceId, companyId)
            )
            if (itemRows.isEmpty()) return null

            val rawStatus = (inv["payment_status"] as? String) ?: "PAID"
            val normalizedStatus = if (rawStatus == "PARTIAL") "PARTIALLY_PAID" else rawStatus

            val payRows = driver.query(
                "SELECT * FROM payments WHERE invoice_id = ? AND company_id = ? AND status = 'SUCCESS' ORDER BY created_at ASC",
                arrayOf(invoiceId, companyId)
            )
            if (normalizedStatus in setOf("PAID", "PARTIALLY_PAID") && payRows.isEmpty()) {
                return null
            }

            val gwMeta = driver.query("SELECT company_gstin, company_address FROM gateway_state WHERE id = 1").firstOrNull()
            val cashierId = inv["cashier_id"] as String
            val cashierName = (inv["cashier_name"] as? String)?.takeIf { it.isNotBlank() }
                ?: fallbackCashierName?.takeIf { it.isNotBlank() }
                ?: (driver.query("SELECT full_name FROM users WHERE id = ?", arrayOf(cashierId)).firstOrNull()?.get("full_name") as? String)
                ?: "Cashier"

            val tableSessionId = inv["table_session_id"] as? String
            val orderTypeRaw = (inv["order_type"] as? String) ?: "PARCEL"
            val orderType = if (orderTypeRaw == "DINE_IN" || tableSessionId != null) "DINE_IN" else "PARCEL"
            val parcelOrderNumber = (inv["parcel_order_number"] as? String)?.takeIf { it.isNotBlank() }
            val consolidatedLabel = (inv["consolidated_label"] as? String)?.takeIf { it.isNotBlank() }
            val customerName = (inv["customer_name"] as? String)?.takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }

            val itemsJson = JSONArray()
            for (ir in itemRows) {
                val qty = (ir["quantity"] as Number).toInt()
                val unitPaise = (ir["unit_price_paise"] as Number).toLong()
                val taxablePaise = (ir["taxable_paise"] as Number).toLong()
                val cgstPaise = (ir["cgst_paise"] as Number).toLong()
                val sgstPaise = (ir["sgst_paise"] as Number).toLong()
                val igstPaise = (ir["igst_paise"] as Number).toLong()
                val totalPaise = (ir["total_paise"] as Number).toLong()
                itemsJson.put(JSONObject().apply {
                    put("id", ir["id"])
                    put("product_id", ir["product_id"])
                    put("brand_id", ir["brand_id"])
                    put("brand_name_snapshot", ir["brand_name"])
                    put("brand_code_snapshot", ir["brand_code"])
                    put("item_name_snapshot", ir["item_name_snapshot"])
                    put("hsn_sac_code_snapshot", "996331")
                    put("is_kitchen_item_snapshot", true)
                    put("quantity", qty)
                    put("unit_price", AndroidPosSupport.formatPaise(unitPaise))
                    put("gross_amount", AndroidPosSupport.formatPaise(unitPaise * qty))
                    put("discount_amount", "0.00")
                    put("taxable_value", AndroidPosSupport.formatPaise(taxablePaise))
                    put("cgst_amount", AndroidPosSupport.formatPaise(cgstPaise))
                    put("sgst_amount", AndroidPosSupport.formatPaise(sgstPaise))
                    put("igst_amount", AndroidPosSupport.formatPaise(igstPaise))
                    put("line_total", AndroidPosSupport.formatPaise(totalPaise))
                })
            }

            val paymentsJson = JSONArray()
            for (pr in payRows) {
                paymentsJson.put(JSONObject().apply {
                    put("id", pr["id"])
                    put("payment_method", pr["payment_method"])
                    put("amount", AndroidPosSupport.formatPaise((pr["amount_paise"] as Number).toLong()))
                    put("tendered_amount", AndroidPosSupport.formatPaise((pr["tendered_amount_paise"] as Number).toLong()))
                    put("change_returned", AndroidPosSupport.formatPaise((pr["change_returned_paise"] as Number).toLong()))
                    put("status", pr["status"] ?: "SUCCESS")
                    put("created_at", pr["created_at"])
                })
            }

            val invoiceJson = JSONObject().apply {
                put("id", invoiceId)
                put("invoice_number", inv["invoice_number"])
                put("financial_year", inv["financial_year"] ?: "2026-27")
                put("counter_code", inv["counter_code"] ?: "COUNTER-01")
                put("cashier_id", cashierId)
                put("company_legal_name_snapshot", "8it Cafe")
                put("company_gstin_snapshot", (gwMeta?.get("company_gstin") as? String)?.takeIf { it.isNotBlank() } ?: "32AAACA0000A1Z0")
                put("company_address_snapshot", (gwMeta?.get("company_address") as? String)?.takeIf { it.isNotBlank() } ?: "Swagathamad Kottakkal Kerala")
                put("cashier_name_snapshot", cashierName)
                put("subtotal_gross", AndroidPosSupport.formatPaise((inv["subtotal_gross_paise"] as Number).toLong()))
                put("total_discount_amount", AndroidPosSupport.formatPaise((inv["total_discount_paise"] as Number).toLong()))
                put("total_taxable_amount", AndroidPosSupport.formatPaise((inv["total_taxable_paise"] as Number).toLong()))
                put("total_cgst_amount", AndroidPosSupport.formatPaise((inv["total_cgst_paise"] as Number).toLong()))
                put("total_sgst_amount", AndroidPosSupport.formatPaise((inv["total_sgst_paise"] as Number).toLong()))
                put("total_igst_amount", AndroidPosSupport.formatPaise((inv["total_igst_paise"] as Number).toLong()))
                put("rounding_adjustment", AndroidPosSupport.formatPaise((inv["rounding_adjustment_paise"] as Number).toLong()))
                put("grand_total", AndroidPosSupport.formatPaise((inv["grand_total_paise"] as Number).toLong()))
                put("payment_status", normalizedStatus)
                put("order_type", orderType)
                if (tableSessionId != null) put("table_session_id", tableSessionId)
                if (parcelOrderNumber != null) put("parcel_order_number", parcelOrderNumber)
                if (customerName != null) put("customer_name", customerName)
                put("is_consolidated", ((inv["is_consolidated"] as? Number)?.toInt() ?: 0) != 0)
                if (consolidatedLabel != null) put("consolidated_label", consolidatedLabel)
                put("is_interstate", ((inv["is_interstate"] as? Number)?.toInt() ?: 0) != 0)
                val notes = (inv["notes"] as? String)?.takeIf { it.isNotBlank() }
                if (notes != null) put("notes", notes)
                put("created_at", inv["created_at"])
            }

            return JSONObject().apply {
                put("invoice", invoiceJson)
                put("items", itemsJson)
                put("payments", paymentsJson)
                put("closedSessionIds", JSONArray(closedSessionIds.distinct()))
                put("cogsSnapshots", cogsSnapshots)
                put("stockMovements", stockMovements)
            }
        }
    }
}
