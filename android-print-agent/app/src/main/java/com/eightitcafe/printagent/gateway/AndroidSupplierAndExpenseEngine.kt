package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

data class PurchaseLineInput(
    val inventoryItemId: String,
    val quantityOrderedMillis: Long,
    val quantityReceivedMillis: Long,
    val unitCostMicros: Long
)

/**
 * Checkpoint C4: Android Local Supplier Purchases (Partial/Complete Receiving, Moving-Avg Cost),
 * Supplier Payments, Expenses (Approval, Partial Payments, Reversals, Drawer Outflows, Attachments).
 */
class AndroidSupplierAndExpenseEngine(
    private val driver: GatewaySqlDriver,
    private val inventoryEngine: AndroidInventoryEngine
) {
    private val writeMutex = Mutex()

    suspend fun createAndReceivePurchase(
        user: GatewayAuthUser,
        supplierId: String,
        locationId: String,
        lines: List<PurchaseLineInput>,
        receiveNow: Boolean = true,
        adminCommandId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        if (lines.isEmpty()) throw GatewaySecurityException("EMPTY_PURCHASE", 400, "Purchase lines required.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)

        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                val purchaseId = UUID.randomUUID().toString()
                val poNum = "PO-${ctx.gatewaySeries}-${System.currentTimeMillis()}"
                var totalPaise = 0L
                val itemArr = JSONArray()
                val status = when {
                    !receiveNow -> "ORDERED"
                    lines.all { it.quantityReceivedMillis >= it.quantityOrderedMillis } -> "RECEIVED"
                    else -> "PARTIALLY_RECEIVED"
                }

                driver.exec(
                    """
                    INSERT INTO stock_purchases (id, company_id, supplier_id, location_id, purchase_number, total_amount_paise, paid_amount_paise, payment_status, status, created_at)
                    VALUES (?, ?, ?, ?, ?, 0, 0, 'UNPAID', ?, ?)
                    """.trimIndent(),
                    arrayOf(purchaseId, user.companyId, supplierId, locationId, poNum, status, nowIso)
                )

                for (l in lines) {
                    val recQty = if (receiveNow) l.quantityReceivedMillis else 0L
                    val lineCostPaise = (l.quantityOrderedMillis * l.unitCostMicros) / 100_000L
                    totalPaise += lineCostPaise
                    val piId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO stock_purchase_items (
                            id, company_id, purchase_id, inventory_item_id,
                            quantity_ordered_millis, quantity_received_millis, unit_cost_micros, total_cost_paise, cost_missing
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(piId, user.companyId, purchaseId, l.inventoryItemId, l.quantityOrderedMillis, recQty, l.unitCostMicros, lineCostPaise, if (l.unitCostMicros <= 0) 1 else 0)
                    )
                    itemArr.put(JSONObject().apply {
                        put("id", piId)
                        put("inventory_item_id", l.inventoryItemId)
                        put("quantity_ordered", l.quantityOrderedMillis / 1000.0)
                        put("quantity_received", recQty / 1000.0)
                        put("unit_cost", l.unitCostMicros / 10_000.0)
                        put("total_cost", AndroidPosSupport.formatPaise(lineCostPaise))
                    })
                }

                driver.exec("UPDATE stock_purchases SET total_amount_paise = ? WHERE id = ?", arrayOf(totalPaise, purchaseId))

                if (receiveNow) {
                    for (l in lines) {
                        if (l.quantityReceivedMillis > 0) {
                            inventoryEngine.recordStockMovement(
                                user, l.inventoryItemId, locationId, "PURCHASE_RECEIPT", l.quantityReceivedMillis, l.unitCostMicros
                            )
                        }
                    }
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "SUPPLIER_PURCHASE", purchaseId, "SUPPLIER_PURCHASE_SYNC", JSONObject().apply {
                    put("purchase", JSONObject().apply {
                        put("id", purchaseId)
                        put("supplier_id", supplierId)
                        put("location_id", locationId)
                        put("purchase_number", poNum)
                        put("purchase_date", nowIso.substring(0, 10))
                        put("total_amount", AndroidPosSupport.formatPaise(totalPaise))
                        put("paid_amount", "0.00")
                        put("payment_status", "UNPAID")
                        put("status", status)
                        put("created_by", user.userId)
                        put("created_at", nowIso)
                    })
                    put("items", itemArr)
                })

                val out = JSONObject().apply {
                    put("purchaseId", purchaseId)
                    put("purchaseNumber", poNum)
                    put("status", status)
                    put("totalAmountPaise", totalPaise)
                }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "INVENTORY_PURCHASE", "EXECUTED", out.toString())
                out
            }
        }
    }

    suspend fun recordSupplierPayment(
        user: GatewayAuthUser,
        supplierId: String,
        purchaseId: String?,
        amountPaise: Long,
        paymentMethod: String = "CASH",
        paymentSource: String = "EXTERNAL",
        shiftId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        if (amountPaise <= 0) throw GatewaySecurityException("INVALID_AMOUNT", 400, "Positive payment amount required.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                var resolvedShiftId = shiftId
                if (paymentSource == "POS_CASH_DRAWER") {
                    val shRows = if (resolvedShiftId != null) {
                        driver.query("SELECT id FROM cashier_shifts WHERE id = ? AND company_id = ? AND status = 'OPEN'", arrayOf(resolvedShiftId, user.companyId))
                    } else {
                        driver.query("SELECT id FROM cashier_shifts WHERE company_id = ? AND cashier_id = ? AND status = 'OPEN' LIMIT 1", arrayOf(user.companyId, user.userId))
                    }
                    if (shRows.isEmpty()) throw GatewaySecurityException("SHIFT_REQUIRED", 409, "Open cashier shift required for drawer outflow.")
                    resolvedShiftId = shRows[0]["id"] as String
                }

                val payId = UUID.randomUUID().toString()
                driver.exec(
                    """
                    INSERT INTO supplier_payments (id, company_id, supplier_id, purchase_id, amount_paise, payment_method, payment_source, shift_id, recorded_by, created_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(payId, user.companyId, supplierId, purchaseId, amountPaise, paymentMethod, paymentSource, resolvedShiftId, user.userId, nowIso)
                )

                val drawerArr = JSONArray()
                if (paymentSource == "POS_CASH_DRAWER" && resolvedShiftId != null) {
                    val dmId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO cash_drawer_movements (id, company_id, shift_id, movement_type, amount_paise, source_type, source_id, notes, recorded_by, created_at)
                        VALUES (?, ?, ?, 'SUPPLIER_OUTFLOW', ?, 'SUPPLIER_PAYMENT', ?, 'Supplier payment', ?, ?)
                        """.trimIndent(),
                        arrayOf(dmId, user.companyId, resolvedShiftId, amountPaise, payId, user.userId, nowIso)
                    )
                    drawerArr.put(JSONObject().apply {
                        put("id", dmId)
                        put("shift_id", resolvedShiftId)
                        put("movement_type", "SUPPLIER_OUTFLOW")
                        put("amount", AndroidPosSupport.formatPaise(amountPaise))
                        put("source_type", "SUPPLIER_PAYMENT")
                        put("source_id", payId)
                        put("recorded_by", user.userId)
                    })
                }

                if (purchaseId != null) {
                    val pRows = driver.query("SELECT total_amount_paise, paid_amount_paise FROM stock_purchases WHERE id = ? AND company_id = ?", arrayOf(purchaseId, user.companyId))
                    if (pRows.isNotEmpty()) {
                        val total = (pRows[0]["total_amount_paise"] as Number).toLong()
                        val newPaid = (pRows[0]["paid_amount_paise"] as Number).toLong() + amountPaise
                        val pStat = if (newPaid >= total) "PAID" else "PARTIAL"
                        driver.exec("UPDATE stock_purchases SET paid_amount_paise = ?, payment_status = ? WHERE id = ?", arrayOf(newPaid, pStat, purchaseId))
                    }
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "SUPPLIER_PURCHASE", payId, "SUPPLIER_PURCHASE_SYNC", JSONObject().apply {
                    put("payments", JSONArray().put(JSONObject().apply {
                        put("id", payId)
                        put("supplier_id", supplierId)
                        put("purchase_id", purchaseId)
                        put("payment_date", nowIso.substring(0, 10))
                        put("amount", AndroidPosSupport.formatPaise(amountPaise))
                        put("payment_method", paymentMethod)
                        put("payment_source", paymentSource)
                        put("shift_id", resolvedShiftId)
                        put("recorded_by", user.userId)
                        put("created_at", nowIso)
                    }))
                    put("drawerMovements", drawerArr)
                })

                JSONObject().apply { put("supplierPaymentId", payId); put("amountPaise", amountPaise) }
            }
        }
    }

    suspend fun createExpense(
        user: GatewayAuthUser,
        categoryId: String,
        description: String,
        amountPaise: Long,
        paidAmountPaise: Long = 0L,
        paymentMethod: String = "CASH",
        paymentSource: String = "POS_CASH_DRAWER",
        requiresApproval: Boolean = false,
        adminCommandId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        if (amountPaise <= 0 || paidAmountPaise < 0 || paidAmountPaise > amountPaise) {
            throw GatewaySecurityException("INVALID_EXPENSE_AMOUNT", 400, "Invalid expense or paid amount.")
        }
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val cat = driver.query("SELECT name, expense_class FROM expense_categories WHERE id = ? AND company_id = ?", arrayOf(categoryId, user.companyId))
                    .firstOrNull() ?: throw GatewaySecurityException("CATEGORY_NOT_FOUND", 404, "Expense category not found.")

                val expId = UUID.randomUUID().toString()
                val expNum = "EXP-${ctx.gatewaySeries}-${System.currentTimeMillis()}"
                val nowIso = Instant.now().toString()
                val approvalStatus = if (requiresApproval && user.roleCode == "CASHIER") "PENDING_APPROVAL" else "APPROVED"
                val paymentStatus = when {
                    paidAmountPaise == 0L -> "UNPAID"
                    paidAmountPaise < amountPaise -> "PARTIALLY_PAID"
                    else -> "PAID"
                }

                driver.exec(
                    """
                    INSERT INTO expenses (
                        id, company_id, expense_number, category_id, description,
                        amount_paise, paid_amount_paise, approval_status, payment_status,
                        attachment_sync_status, recorded_by, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NONE', ?, ?)
                    """.trimIndent(),
                    arrayOf(expId, user.companyId, expNum, categoryId, description, amountPaise, paidAmountPaise, approvalStatus, paymentStatus, user.userId, nowIso)
                )

                val payArr = JSONArray()
                val drawerArr = JSONArray()
                if (paidAmountPaise > 0L) {
                    var shiftId: String? = null
                    if (paymentSource == "POS_CASH_DRAWER") {
                        val sh = driver.query("SELECT id FROM cashier_shifts WHERE company_id = ? AND cashier_id = ? AND status = 'OPEN' LIMIT 1", arrayOf(user.companyId, user.userId))
                        if (sh.isEmpty()) throw GatewaySecurityException("SHIFT_REQUIRED", 409, "Open cashier shift required for cash drawer expense.")
                        shiftId = sh[0]["id"] as String
                    }
                    val epId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO expense_payments (id, company_id, expense_id, amount_paise, payment_method, payment_source, shift_id, status, created_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?, 'POSTED', ?)
                        """.trimIndent(),
                        arrayOf(epId, user.companyId, expId, paidAmountPaise, paymentMethod, paymentSource, shiftId, nowIso)
                    )
                    payArr.put(JSONObject().apply {
                        put("id", epId)
                        put("payment_date", nowIso.substring(0, 10))
                        put("amount", AndroidPosSupport.formatPaise(paidAmountPaise))
                        put("payment_method", paymentMethod)
                        put("payment_source", paymentSource)
                        put("shift_id", shiftId)
                        put("status", "POSTED")
                        put("recorded_by", user.userId)
                    })
                    if (paymentSource == "POS_CASH_DRAWER" && shiftId != null) {
                        val dmId = UUID.randomUUID().toString()
                        driver.exec(
                            """
                            INSERT INTO cash_drawer_movements (id, company_id, shift_id, movement_type, amount_paise, source_type, source_id, notes, recorded_by, created_at)
                            VALUES (?, ?, ?, 'EXPENSE_OUTFLOW', ?, 'EXPENSE_PAYMENT', ?, ?, ?, ?)
                            """.trimIndent(),
                            arrayOf(dmId, user.companyId, shiftId, paidAmountPaise, epId, description, user.userId, nowIso)
                        )
                        drawerArr.put(JSONObject().apply {
                            put("id", dmId)
                            put("shift_id", shiftId)
                            put("movement_type", "EXPENSE_OUTFLOW")
                            put("amount", AndroidPosSupport.formatPaise(paidAmountPaise))
                            put("source_type", "EXPENSE_PAYMENT")
                            put("source_id", epId)
                            put("recorded_by", user.userId)
                        })
                    }
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "EXPENSE", expId, "EXPENSE_BUNDLE_SYNC", JSONObject().apply {
                    put("expense", JSONObject().apply {
                        put("id", expId)
                        put("expense_number", expNum)
                        put("category_id", categoryId)
                        put("category_name_snapshot", cat["name"])
                        put("expense_class_snapshot", cat["expense_class"])
                        put("description", description)
                        put("amount", AndroidPosSupport.formatPaise(amountPaise))
                        put("paid_amount", AndroidPosSupport.formatPaise(paidAmountPaise))
                        put("incurred_date", nowIso.substring(0, 10))
                        put("approval_status", approvalStatus)
                        put("payment_status", paymentStatus)
                        put("attachment_sync_status", "NONE")
                        put("recorded_by", user.userId)
                    })
                    put("payments", payArr)
                    put("drawerMovements", drawerArr)
                })

                val out = JSONObject().apply {
                    put("expenseId", expId)
                    put("expenseNumber", expNum)
                    put("approvalStatus", approvalStatus)
                    put("paymentStatus", paymentStatus)
                    put("outstandingPaise", amountPaise - paidAmountPaise)
                }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "CREATE_EXPENSE", "EXECUTED", out.toString())
                out
            }
        }
    }

    suspend fun reviewExpense(user: GatewayAuthUser, expenseId: String, decision: String, adminCommandId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER"))
        if (decision !in setOf("APPROVED", "REJECTED")) throw GatewaySecurityException("INVALID_DECISION", 400, "Decision must be APPROVED or REJECTED.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val rows = driver.query("SELECT * FROM expenses WHERE id = ? AND company_id = ?", arrayOf(expenseId, user.companyId))
                if (rows.isEmpty()) throw GatewaySecurityException("NOT_FOUND", 404, "Expense not found.")
                driver.exec("UPDATE expenses SET approval_status = ? WHERE id = ?", arrayOf(decision, expenseId))
                val e = rows[0]
                AndroidPosSupport.enqueueOutbox(driver, ctx, "EXPENSE", expenseId, "EXPENSE_BUNDLE_SYNC", JSONObject().apply {
                    put("expense", JSONObject().apply {
                        put("id", expenseId)
                        put("expense_number", e["expense_number"])
                        put("category_id", e["category_id"])
                        put("category_name_snapshot", "Operating")
                        put("description", e["description"])
                        put("amount", AndroidPosSupport.formatPaise((e["amount_paise"] as Number).toLong()))
                        put("paid_amount", AndroidPosSupport.formatPaise((e["paid_amount_paise"] as Number).toLong()))
                        put("incurred_date", (e["created_at"] as String).substring(0, 10))
                        put("approval_status", decision)
                        put("payment_status", e["payment_status"])
                        put("recorded_by", e["recorded_by"])
                    })
                })
                val out = JSONObject().apply { put("expenseId", expenseId); put("approvalStatus", decision) }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "REVIEW_EXPENSE", "EXECUTED", out.toString())
                out
            }
        }
    }

    fun queueExpenseAttachment(
        user: GatewayAuthUser,
        expenseId: String,
        attachmentFile: File,
        mimeType: String = "application/pdf"
    ): JSONObject {
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        val bytes = attachmentFile.readBytes()
        val sha = MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
        val qId = UUID.randomUUID().toString()
        val nowIso = Instant.now().toString()
        driver.inImmediateTransaction {
            driver.exec("UPDATE expenses SET attachment_sync_status = 'PENDING_UPLOAD' WHERE id = ? AND company_id = ?", arrayOf(expenseId, user.companyId))
            driver.exec(
                """
                INSERT INTO expense_attachment_sync_queue (
                    id, company_id, outlet_id, gateway_id, expense_id, local_file_path,
                    mime_type, file_size_bytes, file_sha256, upload_status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
                """.trimIndent(),
                arrayOf(qId, user.companyId, ctx.outletId, ctx.gatewayId, expenseId, attachmentFile.absolutePath, mimeType, bytes.size.toLong(), sha, nowIso)
            )
        }
        return JSONObject().apply { put("queueId", qId); put("sha256", sha); put("status", "PENDING_UPLOAD") }
    }

    suspend fun receivePurchaseOrder(user: GatewayAuthUser, purchaseId: String, adminCommandId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val pRows = driver.query(
                    "SELECT * FROM stock_purchases WHERE id = ? AND company_id = ?",
                    arrayOf(purchaseId, user.companyId)
                )
                if (pRows.isEmpty()) throw GatewaySecurityException("PURCHASE_NOT_FOUND", 404, "Purchase order not found.")
                val p = pRows[0]
                if ((p["status"] as? String) == "RECEIVED") {
                    throw GatewaySecurityException("ALREADY_RECEIVED", 409, "Purchase order has already been received.")
                }
                val locationId = p["location_id"] as String
                val lines = driver.query(
                    "SELECT * FROM stock_purchase_items WHERE purchase_id = ? AND company_id = ?",
                    arrayOf(purchaseId, user.companyId)
                )
                for (ln in lines) {
                    val ordered = ((ln["quantity_ordered_millis"] as? Number)?.toLong()) ?: 0L
                    val received = ((ln["quantity_received_millis"] as? Number)?.toLong()) ?: 0L
                    val remaining = ordered - received
                    if (remaining > 0L) {
                        val unitCostMicros = ((ln["unit_cost_micros"] as? Number)?.toLong()) ?: 0L
                        inventoryEngine.recordStockMovement(
                            user, ln["inventory_item_id"] as String, locationId, "PURCHASE_RECEIPT", remaining, unitCostMicros
                        )
                        driver.exec(
                            "UPDATE stock_purchase_items SET quantity_received_millis = ? WHERE id = ?",
                            arrayOf(ordered, ln["id"])
                        )
                    }
                }
                driver.exec("UPDATE stock_purchases SET status = 'RECEIVED' WHERE id = ? AND company_id = ?", arrayOf(purchaseId, user.companyId))
                AndroidPosSupport.enqueueOutbox(driver, ctx, "SUPPLIER_PURCHASE", purchaseId, "SUPPLIER_PURCHASE_SYNC", JSONObject().apply {
                    put("purchase", JSONObject().apply {
                        put("id", purchaseId)
                        put("status", "RECEIVED")
                        put("supplier_id", p["supplier_id"])
                        put("location_id", locationId)
                        put("purchase_number", p["purchase_number"])
                    })
                })
                val out = JSONObject().apply { put("purchaseId", purchaseId); put("status", "RECEIVED") }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "INVENTORY_RECEIVE_PURCHASE", "EXECUTED", out.toString())
                out
            }
        }
    }
}
