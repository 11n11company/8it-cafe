package com.eightitcafe.printagent.gateway

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID

/**
 * Checkpoint C2: Complete Waiter Operations, Independent Billing Groups,
 * Advanced Table Management (Merge, Extend, Release, Transfer, Combined Bill),
 * and Kitchen Order Ticket (KOT) Engine.
 */
class AndroidTableAndKotEngine(
    private val driver: GatewaySqlDriver,
    private val billingEngine: AndroidBillingEngine,
    private val inventoryEngine: AndroidInventoryEngine? = null,
    private val sequenceAllocator: GatewaySequenceAllocator = GatewaySequenceAllocator(driver)
) {
    private val writeMutex = Mutex()
    private val istDateFmt = DateTimeFormatter.ofPattern("yyyyMMdd").withZone(ZoneId.of("Asia/Kolkata"))

    fun listTables(companyId: String): JSONArray {
        val tables = driver.query(
            "SELECT * FROM restaurant_tables WHERE company_id = ? AND is_active = 1 ORDER BY table_number ASC",
            arrayOf(companyId)
        )
        val arr = JSONArray()
        for (t in tables) {
            val tid = t["id"] as String
            val groups = driver.query(
                "SELECT * FROM table_billing_groups WHERE table_id = ? AND company_id = ? AND is_active = 1 ORDER BY group_index ASC",
                arrayOf(tid, companyId)
            )
            val activeSessions = driver.query(
                "SELECT * FROM table_sessions WHERE table_id = ? AND company_id = ? AND closed_at IS NULL AND status NOT IN ('CLOSED', 'COMPLETED', 'CANCELLED')",
                arrayOf(tid, companyId)
            )
            val sessionsByGroup = activeSessions.associateBy { (it["billing_group_id"] as? String).orEmpty() }
            fun sessionSummaryJson(gs: Map<String, Any?>, gid: String): JSONObject {
                val sid = gs["id"] as String
                val agg = driver.query(
                    "SELECT COALESCE(SUM(quantity - cancelled_quantity), 0) AS qty_sum, COALESCE(SUM((quantity - cancelled_quantity) * unit_price_paise), 0) AS total_paise FROM table_session_items WHERE session_id = ? AND (quantity - cancelled_quantity) > 0",
                    arrayOf(sid)
                ).firstOrNull()
                val itemsCount = (agg?.get("qty_sum") as? Number)?.toInt() ?: 0
                val totalPaise = (agg?.get("total_paise") as? Number)?.toLong() ?: 0L
                val totalStr = AndroidPosSupport.formatPaise(totalPaise)
                val waiterId = gs["waiter_id"] as? String
                val waiterName = if (!waiterId.isNullOrBlank()) {
                    (driver.query("SELECT full_name FROM staff_offline_auth WHERE user_id = ? LIMIT 1", arrayOf(waiterId))
                        .firstOrNull()?.get("full_name") as? String)?.trim()?.ifBlank { null }
                } else null
                return JSONObject().apply {
                    put("id", sid)
                    put("billingGroupId", gid)
                    put("billing_group_id", gid)
                    put("status", gs["status"])
                    put("customerName", gs["customer_name"])
                    put("customer_name", gs["customer_name"])
                    put("waiterName", waiterName ?: "Staff")
                    put("waiter_name", waiterName ?: "Staff")
                    put("orderedItemsCount", itemsCount)
                    put("ordered_items_count", itemsCount)
                    put("estimatedTotal", totalStr)
                    put("totalAmount", totalStr)
                    put("total_amount", totalStr)
                    put("openedAt", gs["started_at"] ?: gs["opened_at"])
                }
            }
            val billingGroupsArr = JSONArray()
            for (g in groups) {
                val gid = g["id"] as String
                val gs = sessionsByGroup[gid]
                billingGroupsArr.put(JSONObject().apply {
                    put("id", gid)
                    put("groupIndex", g["group_index"])
                    put("groupSuffix", g["group_suffix"])
                    put("displayLabel", g["display_label"])
                    if (gs != null) {
                        put("activeSession", sessionSummaryJson(gs, gid))
                    } else {
                        put("activeSession", JSONObject.NULL)
                    }
                })
            }
            val primarySession = activeSessions.firstOrNull()
            arr.put(JSONObject().apply {
                put("id", tid)
                put("tableNumber", t["table_number"])
                put("table_number", t["table_number"])
                put("name", t["name"])
                put("billingGroupCount", t["billing_group_count"])
                put("billing_group_count", t["billing_group_count"])
                put("activeSessionsCount", activeSessions.size)
                put("status", if (activeSessions.isEmpty()) "AVAILABLE" else (activeSessions[0]["status"] as String))
                put("billingGroupsCount", groups.size)
                put("billingGroups", billingGroupsArr)
                if (primarySession != null) {
                    put("activeSession", sessionSummaryJson(primarySession, (primarySession["billing_group_id"] as? String).orEmpty()))
                } else {
                    put("activeSession", JSONObject.NULL)
                }
            })
        }
        return arr
    }

    suspend fun openTableSession(
        user: GatewayAuthUser,
        tableId: String,
        billingGroupId: String? = null,
        customerName: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val bgRows = if (billingGroupId != null) {
                    driver.query("SELECT * FROM table_billing_groups WHERE id = ? AND table_id = ? AND company_id = ?", arrayOf(billingGroupId, tableId, user.companyId))
                } else {
                    driver.query("SELECT * FROM table_billing_groups WHERE table_id = ? AND company_id = ? ORDER BY group_index ASC LIMIT 1", arrayOf(tableId, user.companyId))
                }
                if (bgRows.isEmpty()) throw GatewaySecurityException("BILLING_GROUP_NOT_FOUND", 404, "Table billing group not found.")
                val bg = bgRows[0]
                val bgId = bg["id"] as String

                val existing = driver.query(
                    "SELECT id FROM table_sessions WHERE billing_group_id = ? AND company_id = ? AND closed_at IS NULL AND status NOT IN ('CLOSED', 'COMPLETED', 'CANCELLED')",
                    arrayOf(bgId, user.companyId)
                )
                if (existing.isNotEmpty()) throw GatewaySecurityException("GROUP_OCCUPIED", 409, "Billing group is already occupied.")

                val sessionId = UUID.randomUUID().toString()
                val nowIso = Instant.now().toString()
                val label = bg["display_label"] as String
                driver.exec(
                    """
                    INSERT INTO table_sessions (
                        id, company_id, table_id, billing_group_id, waiter_id, status,
                        customer_name, group_label_snapshot, started_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, 'OCCUPIED', ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(sessionId, user.companyId, tableId, bgId, user.userId, customerName, label, nowIso, nowIso)
                )

                AndroidPosSupport.enqueueOutbox(driver, ctx, "TABLE_SESSION", sessionId, "TABLE_SESSION_SYNC", JSONObject().apply {
                    put("session", JSONObject().apply {
                        put("id", sessionId)
                        put("table_id", tableId)
                        put("billing_group_id", bgId)
                        put("waiter_id", user.userId)
                        put("status", "OCCUPIED")
                        put("customer_name", customerName)
                        put("group_label_snapshot", label)
                        put("started_at", nowIso)
                    })
                    put("billingGroup", JSONObject().apply {
                        put("id", bgId)
                        put("table_id", tableId)
                        put("group_index", bg["group_index"])
                        put("group_suffix", bg["group_suffix"])
                        put("display_label", label)
                    })
                })

                JSONObject().apply {
                    put("sessionId", sessionId)
                    put("tableId", tableId)
                    put("billingGroupId", bgId)
                    put("groupLabel", label)
                    put("status", "OCCUPIED")
                }
            }
        }
    }

    suspend fun sendPendingKotForSession(
        user: GatewayAuthUser,
        sessionId: String,
        kitchenPrinterId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        val kotNumber = sequenceAllocator.allocateNextKotNumber(user.companyId, "DINE_IN", istDateFmt.format(Instant.now()))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val sessRows = driver.query("SELECT * FROM table_sessions WHERE id = ? AND company_id = ? AND closed_at IS NULL", arrayOf(sessionId, user.companyId))
                if (sessRows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Active table session not found.")
                val pendingRows = driver.query(
                    "SELECT id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, notes FROM table_session_items WHERE session_id = ? AND (quantity - sent_quantity - cancelled_quantity) > 0",
                    arrayOf(sessionId)
                )
                if (pendingRows.isEmpty()) throw GatewaySecurityException("EMPTY_ITEMS", 400, "No pending items to send to kitchen.")

                val nowIso = Instant.now().toString()
                val kotId = UUID.randomUUID().toString()
                driver.exec(
                    "INSERT INTO kots (id, company_id, kot_number, cashier_id, table_session_id, order_type, created_at) VALUES (?, ?, ?, ?, ?, 'DINE_IN', ?)",
                    arrayOf(kotId, user.companyId, kotNumber, user.userId, sessionId, nowIso)
                )
                val kotItemsArr = JSONArray()
                for (row in pendingRows) {
                    val itemId = row["id"] as String
                    val productId = row["product_id"] as String
                    val prodName = row["product_name"] as String
                    val qty = (row["quantity"] as Number).toInt()
                    val sent = (row["sent_quantity"] as Number).toInt()
                    val cancelled = (row["cancelled_quantity"] as Number).toInt()
                    val delta = qty - sent - cancelled
                    val notes = row["notes"] as? String
                    val brandId = (driver.query("SELECT brand_id FROM products WHERE id = ?", arrayOf(productId)).firstOrNull()?.get("brand_id") as? String) ?: "default-brand"
                    driver.exec(
                        "UPDATE table_session_items SET sent_quantity = ?, updated_at = ? WHERE id = ?",
                        arrayOf(qty - cancelled, nowIso, itemId)
                    )
                    val kiId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO kot_items (id, kot_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity, preparation_notes)
                        VALUES (?, ?, ?, '8it Cafe', ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(kiId, kotId, brandId, prodName, delta, notes)
                    )
                    kotItemsArr.put(JSONObject().apply {
                        put("id", kiId)
                        put("brand_id", brandId)
                        put("brand_name_snapshot", "8it Cafe")
                        put("item_name_snapshot", prodName)
                        put("quantity", delta)
                        put("preparation_notes", notes)
                    })
                }
                AndroidPosSupport.enqueueOutbox(driver, ctx, "KOT", kotId, "KOT_SYNC", JSONObject().apply {
                    put("kot", JSONObject().apply {
                        put("id", kotId)
                        put("kot_number", kotNumber)
                        put("cashier_id", user.userId)
                        put("table_session_id", sessionId)
                        put("created_at", nowIso)
                    })
                    put("items", kotItemsArr)
                })
                val resolvedPrinterId = kitchenPrinterId ?: (driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'KITCHEN_KOT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String)
                var printJobId: String? = null
                if (resolvedPrinterId != null) {
                    val sLabel = (driver.query(
                        """
                        SELECT COALESCE(ts.group_label_snapshot, rt.table_number) AS tbl
                        FROM table_sessions ts
                        LEFT JOIN restaurant_tables rt ON rt.id = ts.table_id
                        WHERE ts.id = ?
                        """.trimIndent(),
                        arrayOf(sessionId)
                    ).firstOrNull()?.get("tbl") as? String)?.trim()?.ifBlank { null }
                    printJobId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, kot_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(printJobId, user.companyId, kotId, resolvedPrinterId, JSONObject().apply {
                            put("type", "KOT")
                            put("title", "KOT")
                            put("header", "Seri's Hub & 8it Cafe")
                            put("orderType", "DINE_IN")
                            if (sLabel != null) put("tableNumber", sLabel)
                            if (user.roleCode == "WAITER") put("waiterName", user.fullName) else put("cashierName", user.fullName)
                            put("kotNumber", kotNumber)
                            put("createdAt", nowIso)
                            put("items", kotItemsArr)
                        }.toString(), nowIso, nowIso)
                    )
                }
                JSONObject().apply {
                    put("kotId", kotId)
                    put("kotNumber", kotNumber)
                    put("sessionId", sessionId)
                    if (printJobId != null) put("printJobId", printJobId)
                    put("items", kotItemsArr)
                }
            }
        }
    }

    suspend fun addOrderItemsAndSendKot(
        user: GatewayAuthUser,
        sessionId: String,
        items: List<BillingLineItemInput>,
        kitchenPrinterId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
        if (items.isEmpty()) throw GatewaySecurityException("EMPTY_ITEMS", 400, "Order items are required.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        val kotNumber = sequenceAllocator.allocateNextKotNumber(user.companyId, "DINE_IN", istDateFmt.format(Instant.now()))

        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val sessRows = driver.query("SELECT * FROM table_sessions WHERE id = ? AND company_id = ? AND closed_at IS NULL", arrayOf(sessionId, user.companyId))
                if (sessRows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Active table session not found.")

                val nowIso = Instant.now().toString()
                val kotId = UUID.randomUUID().toString()
                driver.exec(
                    "INSERT INTO kots (id, company_id, kot_number, cashier_id, table_session_id, order_type, created_at) VALUES (?, ?, ?, ?, ?, 'DINE_IN', ?)",
                    arrayOf(kotId, user.companyId, kotNumber, user.userId, sessionId, nowIso)
                )

                val kotItemsArr = JSONArray()
                for (it in items) {
                    val pRows = driver.query("SELECT id, brand_id, name, base_price_paise FROM products WHERE id = ? AND company_id = ?", arrayOf(it.productId, user.companyId))
                    if (pRows.isEmpty()) throw GatewaySecurityException("PRODUCT_NOT_FOUND", 404, "Product ${it.productId} not found.")
                    val p = pRows[0]
                    val prodName = p["name"] as String
                    val brandId = p["brand_id"] as String
                    val pricePaise = (p["base_price_paise"] as Number).toLong()

                    val sItemId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO table_session_items (id, session_id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, unit_price_paise, notes, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(sItemId, sessionId, it.productId, prodName, it.quantity, it.quantity, pricePaise, it.notes, nowIso)
                    )
                    inventoryEngine?.reserveStockForSessionTx(user.companyId, sessionId, it.productId, it.quantity)

                    val kiId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO kot_items (id, kot_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity, preparation_notes)
                        VALUES (?, ?, ?, '8it Cafe', ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(kiId, kotId, brandId, prodName, it.quantity, it.notes)
                    )
                    kotItemsArr.put(JSONObject().apply {
                        put("id", kiId)
                        put("brand_id", brandId)
                        put("brand_name_snapshot", "8it Cafe")
                        put("item_name_snapshot", prodName)
                        put("quantity", it.quantity)
                        put("preparation_notes", it.notes)
                    })
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "KOT", kotId, "KOT_SYNC", JSONObject().apply {
                    put("kot", JSONObject().apply {
                        put("id", kotId)
                        put("kot_number", kotNumber)
                        put("cashier_id", user.userId)
                        put("table_session_id", sessionId)
                        put("created_at", nowIso)
                    })
                    put("items", kotItemsArr)
                })

                val resolvedPrinterId = kitchenPrinterId ?: (driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'KITCHEN_KOT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String)
                if (resolvedPrinterId != null) {
                    val sLabel = (driver.query(
                        """
                        SELECT COALESCE(ts.group_label_snapshot, rt.table_number) AS tbl
                        FROM table_sessions ts
                        LEFT JOIN restaurant_tables rt ON rt.id = ts.table_id
                        WHERE ts.id = ?
                        """.trimIndent(),
                        arrayOf(sessionId)
                    ).firstOrNull()?.get("tbl") as? String)?.trim()?.ifBlank { null }
                    val pjId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, kot_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(pjId, user.companyId, kotId, resolvedPrinterId, JSONObject().apply {
                            put("type", "KOT")
                            put("title", "KOT")
                            put("header", "Seri's Hub & 8it Cafe")
                            put("orderType", "DINE_IN")
                            if (sLabel != null) put("tableNumber", sLabel)
                            if (user.roleCode == "WAITER") put("waiterName", user.fullName) else put("cashierName", user.fullName)
                            put("kotNumber", kotNumber)
                            put("createdAt", nowIso)
                            put("items", kotItemsArr)
                        }.toString(), nowIso, nowIso)
                    )
                }

                JSONObject().apply {
                    put("kotId", kotId)
                    put("kotNumber", kotNumber)
                    put("sessionId", sessionId)
                    put("itemsCount", items.size)
                }
            }
        }
    }

    suspend fun mergeTables(
        user: GatewayAuthUser,
        tableIds: List<String>,
        confirmMergeIfOccupied: Boolean = false
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
        if (tableIds.size < 2) throw GatewaySecurityException("MIN_TWO_TABLES", 400, "At least two tables are required to merge.")
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                val dgId = UUID.randomUUID().toString()
                val primaryTableId = tableIds[0]
                val primaryBg = driver.query(
                    "SELECT id, display_label FROM table_billing_groups WHERE table_id = ? AND company_id = ? ORDER BY group_index ASC LIMIT 1",
                    arrayOf(primaryTableId, user.companyId)
                ).firstOrNull() ?: throw GatewaySecurityException("NOT_FOUND", 404, "Primary table billing group not found.")

                val labels = mutableListOf<String>()
                for (tid in tableIds) {
                    val occ = driver.query("SELECT id FROM table_sessions WHERE table_id = ? AND company_id = ? AND closed_at IS NULL", arrayOf(tid, user.companyId))
                    if (occ.isNotEmpty() && !confirmMergeIfOccupied) {
                        throw GatewaySecurityException("OCCUPIED_MERGE_CONFIRMATION_REQUIRED", 409, "Explicit confirmation required to merge occupied tables.")
                    }
                    val tRow = driver.query("SELECT table_number FROM restaurant_tables WHERE id = ?", arrayOf(tid)).firstOrNull()
                    labels.add("T${tRow?.get("table_number") ?: "?"}")
                }
                val displayLabel = labels.joinToString(" + ")

                driver.exec(
                    """
                    INSERT INTO table_dining_groups (id, company_id, primary_table_id, primary_billing_group_id, display_label, status, created_at)
                    VALUES (?, ?, ?, ?, ?, 'ACTIVE', ?)
                    """.trimIndent(),
                    arrayOf(dgId, user.companyId, primaryTableId, primaryBg["id"], displayLabel, nowIso)
                )

                val membersArr = JSONArray()
                for ((idx, tid) in tableIds.withIndex()) {
                    val bg = driver.query("SELECT id FROM table_billing_groups WHERE table_id = ? AND company_id = ? ORDER BY group_index ASC LIMIT 1", arrayOf(tid, user.companyId))[0]
                    val mId = UUID.randomUUID().toString()
                    driver.exec(
                        """
                        INSERT INTO table_dining_group_members (id, company_id, dining_group_id, table_id, billing_group_id, is_primary, added_at)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """.trimIndent(),
                        arrayOf(mId, user.companyId, dgId, tid, bg["id"], if (idx == 0) 1 else 0, nowIso)
                    )
                    membersArr.put(JSONObject().apply {
                        put("id", mId)
                        put("dining_group_id", dgId)
                        put("table_id", tid)
                        put("billing_group_id", bg["id"])
                        put("is_primary", idx == 0)
                        put("added_at", nowIso)
                    })
                }

                val histId = UUID.randomUUID().toString()
                driver.exec(
                    """
                    INSERT INTO table_operation_history (id, company_id, operation_type, source_table_ids_json, dining_group_id, performed_by, created_at)
                    VALUES (?, ?, 'MERGE_TABLES', ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(histId, user.companyId, JSONArray(tableIds).toString(), dgId, user.userId, nowIso)
                )

                AndroidPosSupport.enqueueOutbox(driver, ctx, "TABLE_OP", histId, "TABLE_OP_SYNC", JSONObject().apply {
                    put("history", JSONObject().apply {
                        put("id", histId)
                        put("operation_type", "MERGE_TABLES")
                        put("source_table_ids", JSONArray(tableIds))
                        put("dining_group_id", dgId)
                        put("performed_by", user.userId)
                    })
                    put("diningGroup", JSONObject().apply {
                        put("id", dgId)
                        put("primary_table_id", primaryTableId)
                        put("primary_billing_group_id", primaryBg["id"])
                        put("display_label", displayLabel)
                        put("status", "ACTIVE")
                        put("created_at", nowIso)
                    })
                    put("members", membersArr)
                })

                JSONObject().apply {
                    put("diningGroupId", dgId)
                    put("displayLabel", displayLabel)
                    put("memberCount", tableIds.size)
                }
            }
        }
    }

    suspend fun transferTableSession(
        user: GatewayAuthUser,
        sessionId: String,
        targetTableId: String,
        kitchenPrinterId: String? = null
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "WAITER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val sRows = driver.query("SELECT * FROM table_sessions WHERE id = ? AND company_id = ? AND closed_at IS NULL", arrayOf(sessionId, user.companyId))
                if (sRows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Active session not found.")
                val sourceTableId = sRows[0]["table_id"] as String

                val targetBg = driver.query(
                    "SELECT id, display_label FROM table_billing_groups WHERE table_id = ? AND company_id = ? ORDER BY group_index ASC LIMIT 1",
                    arrayOf(targetTableId, user.companyId)
                ).firstOrNull() ?: throw GatewaySecurityException("TARGET_NOT_FOUND", 404, "Target table not found.")

                val occ = driver.query("SELECT id FROM table_sessions WHERE billing_group_id = ? AND closed_at IS NULL", arrayOf(targetBg["id"]))
                if (occ.isNotEmpty()) throw GatewaySecurityException("TARGET_OCCUPIED", 409, "Target table is already occupied.")

                val nowIso = Instant.now().toString()
                driver.exec(
                    "UPDATE table_sessions SET table_id = ?, billing_group_id = ?, group_label_snapshot = ?, updated_at = ? WHERE id = ?",
                    arrayOf(targetTableId, targetBg["id"], targetBg["display_label"], nowIso, sessionId)
                )

                val histId = UUID.randomUUID().toString()
                driver.exec(
                    """
                    INSERT INTO table_operation_history (id, company_id, operation_type, source_table_ids_json, destination_table_ids_json, affected_session_ids_json, performed_by, created_at)
                    VALUES (?, ?, 'TRANSFER_TABLE', ?, ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(histId, user.companyId, JSONArray(listOf(sourceTableId)).toString(), JSONArray(listOf(targetTableId)).toString(), JSONArray(listOf(sessionId)).toString(), user.userId, nowIso)
                )

                val resolvedPrinterId = kitchenPrinterId ?: (driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'KITCHEN_KOT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String)
                if (resolvedPrinterId != null) {
                    // Notice only — isTransferNotice=true, NO duplicate prep KOT!
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(UUID.randomUUID().toString(), user.companyId, resolvedPrinterId, JSONObject().apply {
                            put("type", "TRANSFER_NOTICE")
                            put("isTransferNotice", true)
                            put("noPrep", true)
                            put("targetLabel", targetBg["display_label"])
                        }.toString(), nowIso, nowIso)
                    )
                }

                AndroidPosSupport.enqueueOutbox(driver, ctx, "TABLE_OP", histId, "TABLE_OP_SYNC", JSONObject().apply {
                    put("history", JSONObject().apply {
                        put("id", histId)
                        put("operation_type", "TRANSFER_TABLE")
                        put("source_table_ids", JSONArray(listOf(sourceTableId)))
                        put("destination_table_ids", JSONArray(listOf(targetTableId)))
                        put("affected_session_ids", JSONArray(listOf(sessionId)))
                        put("performed_by", user.userId)
                    })
                })

                JSONObject().apply {
                    put("sessionId", sessionId)
                    put("targetTableId", targetTableId)
                    put("targetLabel", targetBg["display_label"])
                }
            }
        }
    }

    suspend fun checkoutCombinedSessions(
        user: GatewayAuthUser,
        sessionIds: List<String>,
        tenders: List<TenderInput>,
        consolidatedLabel: String? = null,
        idempotencyKey: String? = null,
        customerName: String? = null
    ): JSONObject {
        if (sessionIds.isEmpty()) throw GatewaySecurityException("EMPTY_SESSIONS", 400, "At least one session is required.")
        val items = mutableListOf<BillingLineItemInput>()
        val tableLabels = mutableListOf<String>()
        var sessionCustomerName: String? = null
        for (sid in sessionIds) {
            val sMeta = driver.query(
                """
                SELECT COALESCE(ts.group_label_snapshot, rt.table_number) AS tbl, ts.customer_name
                FROM table_sessions ts
                LEFT JOIN restaurant_tables rt ON rt.id = ts.table_id
                WHERE ts.id = ?
                """.trimIndent(),
                arrayOf(sid)
            ).firstOrNull()
            (sMeta?.get("tbl") as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }?.let {
                if (!tableLabels.contains(it)) tableLabels.add(it)
            }
            if (sessionCustomerName == null) {
                sessionCustomerName = (sMeta?.get("customer_name") as? String)?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            }
            val sItems = driver.query(
                "SELECT product_id, (quantity - cancelled_quantity) AS net_qty FROM table_session_items WHERE session_id = ? AND (quantity - cancelled_quantity) > 0",
                arrayOf(sid)
            )
            for (r in sItems) {
                items.add(BillingLineItemInput(r["product_id"] as String, (r["net_qty"] as Number).toInt()))
            }
        }
        val resolvedLabel = consolidatedLabel?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            ?: tableLabels.joinToString(", ").ifBlank { null }
        val resolvedCustomer = customerName?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            ?: sessionCustomerName
        return billingEngine.createAndCheckoutInvoice(
            user = user,
            items = items,
            tenders = tenders,
            orderType = "DINE_IN",
            tableSessionId = if (sessionIds.size == 1) sessionIds.first() else null,
            customerName = resolvedCustomer,
            consolidatedSessionIds = sessionIds,
            consolidatedLabel = resolvedLabel,
            idempotencyKey = idempotencyKey
        )
    }

    fun getTable(companyId: String, tableId: String, billingGroupId: String? = null): JSONObject {
        val rows = driver.query("SELECT * FROM restaurant_tables WHERE id = ? AND company_id = ?", arrayOf(tableId, companyId))
        if (rows.isEmpty()) throw GatewaySecurityException("TABLE_NOT_FOUND", 404, "Table not found.")
        val t = rows[0]
        val groups = driver.query("SELECT * FROM table_billing_groups WHERE table_id = ? AND is_active = 1 ORDER BY group_index ASC", arrayOf(tableId))
        val activeSessions = driver.query(
            "SELECT * FROM table_sessions WHERE table_id = ? AND company_id = ? AND closed_at IS NULL AND status NOT IN ('CLOSED', 'COMPLETED', 'CANCELLED')",
            arrayOf(tableId, companyId)
        )
        fun sessionToJson(s: Map<String, Any?>): JSONObject {
            val sItems = driver.query("SELECT * FROM table_session_items WHERE session_id = ? AND (quantity - cancelled_quantity) > 0", arrayOf(s["id"]))
            var totalQty = 0
            var totalPaise = 0L
            val itemsJson = JSONArray().apply {
                for (it in sItems) {
                    val rawQty = (it["quantity"] as Number).toInt()
                    val qty = rawQty - (it["cancelled_quantity"] as Number).toInt()
                    val sentQty = (it["sent_quantity"] as? Number)?.toInt() ?: 0
                    val kotStatus = if (sentQty >= rawQty) "SENT" else if (sentQty > 0) "PARTIAL" else "PENDING"
                    val unitPaise = (it["unit_price_paise"] as Number).toLong()
                    val linePaise = unitPaise * qty
                    totalQty += qty
                    totalPaise += linePaise
                    val unitPrice = AndroidPosSupport.formatPaise(unitPaise)
                    val lineTotal = AndroidPosSupport.formatPaise(linePaise)
                    put(JSONObject().apply {
                        put("id", it["id"])
                        put("productId", it["product_id"])
                        put("product_id", it["product_id"])
                        put("name", it["product_name"])
                        put("productName", it["product_name"])
                        put("product_name", it["product_name"])
                        put("quantity", qty)
                        put("sentQuantity", sentQty)
                        put("kotStatus", kotStatus)
                        put("kot_status", kotStatus)
                        put("unitPrice", unitPrice)
                        put("unit_price", unitPrice)
                        put("lineTotal", lineTotal)
                        put("line_total", lineTotal)
                        put("unitPricePaise", unitPaise)
                        put("notes", it["notes"])
                    })
                }
            }
            val waiterId = s["waiter_id"] as? String
            val waiterName = if (!waiterId.isNullOrBlank()) {
                (driver.query("SELECT full_name FROM staff_offline_auth WHERE user_id = ? LIMIT 1", arrayOf(waiterId))
                    .firstOrNull()?.get("full_name") as? String)?.trim()?.ifBlank { null }
            } else null
            val totalStr = AndroidPosSupport.formatPaise(totalPaise)
            return JSONObject().apply {
                put("id", s["id"])
                put("billingGroupId", s["billing_group_id"])
                put("billing_group_id", s["billing_group_id"])
                put("status", s["status"])
                put("customerName", s["customer_name"])
                put("customer_name", s["customer_name"])
                put("waiterName", waiterName ?: "Staff")
                put("waiter_name", waiterName ?: "Staff")
                put("orderedItemsCount", totalQty)
                put("ordered_items_count", totalQty)
                put("estimatedTotal", totalStr)
                put("totalAmount", totalStr)
                put("total_amount", totalStr)
                put("groupLabelSnapshot", s["group_label_snapshot"])
                put("group_label_snapshot", s["group_label_snapshot"])
                put("openedAt", s["started_at"] ?: s["opened_at"])
                put("items", itemsJson)
            }
        }
        val activeJsonList = activeSessions.map { sessionToJson(it) }
        val selectedSession = if (!billingGroupId.isNullOrBlank()) {
            activeJsonList.firstOrNull { it.optString("billingGroupId") == billingGroupId }
        } else {
            activeJsonList.firstOrNull()
        }
        val selectedGroup = if (!billingGroupId.isNullOrBlank()) {
            groups.firstOrNull { (it["id"] as? String) == billingGroupId }
        } else null
        return JSONObject().apply {
            put("id", t["id"])
            put("tableNumber", t["table_number"])
            put("table_number", t["table_number"])
            put("name", t["name"])
            put("billingGroupCount", t["billing_group_count"])
            put("billing_group_count", t["billing_group_count"])
            if (!billingGroupId.isNullOrBlank()) put("selectedBillingGroupId", billingGroupId)
            val selLabel = selectedGroup?.get("display_label") as? String
            if (!selLabel.isNullOrBlank()) put("selectedGroupLabel", selLabel)
            put("status", if (activeSessions.isEmpty()) "AVAILABLE" else (activeSessions[0]["status"] as String))
            put("billingGroups", JSONArray().apply {
                for (g in groups) {
                    val gid = g["id"] as String
                    val match = activeJsonList.firstOrNull { it.optString("billingGroupId") == gid }
                    put(JSONObject().apply {
                        put("id", gid)
                        put("groupIndex", g["group_index"])
                        put("group_index", g["group_index"])
                        put("groupSuffix", g["group_suffix"])
                        put("displayLabel", g["display_label"])
                        put("display_label", g["display_label"])
                        put("activeSession", match ?: JSONObject.NULL)
                    })
                }
            })
            put("activeSession", selectedSession ?: JSONObject.NULL)
            put("activeSessions", JSONArray().apply { activeJsonList.forEach { put(it) } })
        }
    }

    suspend fun updateSessionCustomerName(user: GatewayAuthUser, sessionId: String, customerName: String?): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                driver.exec(
                    "UPDATE table_sessions SET customer_name = ?, updated_at = ? WHERE id = ? AND company_id = ?",
                    arrayOf(customerName, nowIso, sessionId, user.companyId)
                )
                JSONObject().apply { put("sessionId", sessionId); put("customerName", customerName) }
            }
        }
    }

    suspend fun addSessionItems(
        user: GatewayAuthUser,
        sessionId: String,
        items: List<BillingLineItemInput>,
        itemUpdates: List<Pair<String?, Boolean>> = emptyList()
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        if (items.isEmpty()) throw GatewaySecurityException("EMPTY_ITEMS", 400, "At least one item is required.")
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val sRows = driver.query("SELECT * FROM table_sessions WHERE id = ? AND company_id = ?", arrayOf(sessionId, user.companyId))
                if (sRows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Table session not found.")
                val sessStatus = (sRows[0]["status"] as? String) ?: "OCCUPIED"
                val nowIso = Instant.now().toString()
                items.forEachIndexed { idx, it ->
                    val pRows = driver.query("SELECT id, name, base_price_paise FROM products WHERE id = ? AND company_id = ? AND is_active = 1", arrayOf(it.productId, user.companyId))
                    if (pRows.isEmpty()) throw GatewaySecurityException("PRODUCT_NOT_FOUND", 404, "Product ${it.productId} not found.")
                    val p = pRows[0]
                    val upd = itemUpdates.getOrNull(idx)
                    val targetItemId = upd?.first
                    val replaceQty = upd?.second == true
                    if (!targetItemId.isNullOrBlank() && replaceQty) {
                        driver.exec(
                            "UPDATE table_session_items SET quantity = ?, updated_at = ? WHERE id = ? AND session_id = ?",
                            arrayOf(it.quantity, nowIso, targetItemId, sessionId)
                        )
                    } else {
                        val existing = if (it.notes.isNullOrBlank()) {
                            driver.query(
                                "SELECT id, quantity FROM table_session_items WHERE session_id = ? AND product_id = ? AND sent_quantity = 0 AND cancelled_quantity = 0 AND (notes IS NULL OR notes = '') LIMIT 1",
                                arrayOf(sessionId, p["id"])
                            ).firstOrNull()
                        } else null
                        if (existing != null) {
                            val newQty = if (replaceQty) it.quantity else ((existing["quantity"] as Number).toInt() + it.quantity)
                            driver.exec(
                                "UPDATE table_session_items SET quantity = ?, updated_at = ? WHERE id = ?",
                                arrayOf(newQty, nowIso, existing["id"])
                            )
                        } else {
                            val itemId = UUID.randomUUID().toString()
                            driver.exec(
                                "INSERT INTO table_session_items (id, session_id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, unit_price_paise, notes, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)",
                                arrayOf(itemId, sessionId, p["id"], p["name"], it.quantity, p["base_price_paise"], it.notes, nowIso)
                            )
                        }
                    }
                }
                val sItems = driver.query("SELECT * FROM table_session_items WHERE session_id = ? AND (quantity - cancelled_quantity) > 0", arrayOf(sessionId))
                val fullItems = JSONArray().apply {
                    for (row in sItems) {
                        val rawQty = (row["quantity"] as Number).toInt()
                        val qty = rawQty - (row["cancelled_quantity"] as Number).toInt()
                        val sentQty = (row["sent_quantity"] as? Number)?.toInt() ?: 0
                        val kotStatus = if (sentQty >= rawQty) "SENT" else if (sentQty > 0) "PARTIAL" else "PENDING"
                        val unitPaise = (row["unit_price_paise"] as Number).toLong()
                        val linePaise = unitPaise * qty
                        val unitPrice = AndroidPosSupport.formatPaise(unitPaise)
                        val lineTotal = AndroidPosSupport.formatPaise(linePaise)
                        put(JSONObject().apply {
                            put("id", row["id"])
                            put("productId", row["product_id"])
                            put("product_id", row["product_id"])
                            put("name", row["product_name"])
                            put("productName", row["product_name"])
                            put("product_name", row["product_name"])
                            put("quantity", qty)
                            put("sentQuantity", sentQty)
                            put("kotStatus", kotStatus)
                            put("kot_status", kotStatus)
                            put("unitPrice", unitPrice)
                            put("unit_price", unitPrice)
                            put("lineTotal", lineTotal)
                            put("line_total", lineTotal)
                            put("unitPricePaise", unitPaise)
                            put("notes", row["notes"] ?: JSONObject.NULL)
                        })
                    }
                }
                JSONObject().apply {
                    put("sessionId", sessionId)
                    put("status", sessStatus)
                    put("items", fullItems)
                }
            }
        }
    }

    suspend fun cancelSessionItem(user: GatewayAuthUser, sessionId: String, itemId: String, reason: String? = null, printerId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
                val rows = driver.query("SELECT * FROM table_session_items WHERE id = ? AND session_id = ?", arrayOf(itemId, sessionId))
                if (rows.isEmpty()) throw GatewaySecurityException("ITEM_NOT_FOUND", 404, "Session item not found.")
                val row = rows[0]
                val qty = (row["quantity"] as Number).toInt()
                val sent = (row["sent_quantity"] as Number).toInt()
                val nowIso = Instant.now().toString()
                driver.exec("UPDATE table_session_items SET cancelled_quantity = ?, updated_at = ? WHERE id = ?", arrayOf(qty, nowIso, itemId))
                var cancelJobId: String? = null
                if (sent > 0) {
                    val sRows = driver.query("SELECT group_label_snapshot FROM table_sessions WHERE id = ?", arrayOf(sessionId))
                    val tableLabel = (sRows.firstOrNull()?.get("group_label_snapshot") as? String) ?: "Table"
                    val resolvedPrinter = printerId ?: (driver.query(
                        "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'KITCHEN_KOT' AND is_active = 1 LIMIT 1",
                        arrayOf(user.companyId)
                    ).firstOrNull()?.get("id") as? String)
                    cancelJobId = UUID.randomUUID().toString()
                    if (resolvedPrinter != null) {
                        driver.exec(
                            "INSERT INTO print_jobs (id, company_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at) VALUES (?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)",
                            arrayOf(cancelJobId, user.companyId, resolvedPrinter, JSONObject().apply {
                                put("type", "KOT_CANCELLATION")
                                put("tableLabel", tableLabel)
                                put("reason", reason ?: "Item cancelled")
                                put("items", JSONArray().put(JSONObject().apply {
                                    put("itemName", row["product_name"])
                                    put("quantity", sent)
                                }))
                            }.toString(), nowIso, nowIso)
                        )
                    }
                }
                JSONObject().apply { put("itemId", itemId); put("cancelled", true); put("cancellationJobId", cancelJobId ?: JSONObject.NULL) }
            }
        }
    }

    suspend fun requestBill(user: GatewayAuthUser, sessionId: String): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                driver.exec("UPDATE table_sessions SET status = 'BILL_REQUESTED', updated_at = ? WHERE id = ? AND company_id = ?", arrayOf(Instant.now().toString(), sessionId, user.companyId))
                JSONObject().apply { put("sessionId", sessionId); put("status", "BILL_REQUESTED") }
            }
        }
    }

    suspend fun releaseSession(user: GatewayAuthUser, sessionId: String): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                driver.exec("UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, updated_at = ? WHERE id = ? AND company_id = ?", arrayOf(nowIso, nowIso, sessionId, user.companyId))
                driver.exec("UPDATE digital_menu_service_calls SET status = 'RESOLVED', resolved_at = COALESCE(resolved_at, ?) WHERE table_session_id = ? AND company_id = ? AND status IN ('PENDING','OPEN','ACKNOWLEDGED')", arrayOf(nowIso, sessionId, user.companyId))
                driver.exec("UPDATE digital_menu_orders SET status = 'EXPIRED', updated_at = ? WHERE table_session_id = ? AND company_id = ? AND status IN ('PENDING_APPROVAL','REVISION_PENDING_CUSTOMER')", arrayOf(nowIso, sessionId, user.companyId))
                JSONObject().apply { put("sessionId", sessionId); put("status", "CLOSED") }
            }
        }
    }

    suspend fun cancelSession(user: GatewayAuthUser, sessionId: String, reason: String? = null, adminCommandId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
                val sRows = driver.query(
                    "SELECT * FROM table_sessions WHERE id = ? AND company_id = ? AND closed_at IS NULL",
                    arrayOf(sessionId, user.companyId)
                )
                if (sRows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Active table session not found.")

                val invCount = ((driver.query(
                    "SELECT COUNT(*) AS c FROM invoices WHERE company_id = ? AND table_session_id = ?",
                    arrayOf(user.companyId, sessionId)
                ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                if (invCount > 0L) {
                    throw GatewaySecurityException("INVOICE_EXISTS", 409, "Cannot cancel a session that already has an issued invoice.")
                }

                val kotCount = ((driver.query(
                    "SELECT COUNT(*) AS c FROM kots WHERE company_id = ? AND table_session_id = ?",
                    arrayOf(user.companyId, sessionId)
                ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                val activeItemCount = ((driver.query(
                    "SELECT COUNT(*) AS c FROM table_session_items WHERE session_id = ? AND (quantity - cancelled_quantity) > 0",
                    arrayOf(sessionId)
                ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L

                if (kotCount > 0L || activeItemCount > 0L) {
                    throw GatewaySecurityException(
                        "SESSION_NOT_EMPTY",
                        409,
                        "Cannot cancel session with active items or dispatched KOTs. Cancel individual items instead."
                    )
                }

                val nowIso = Instant.now().toString()
                val tableId = sRows[0]["table_id"] as String
                val histId = UUID.randomUUID().toString()
                driver.exec(
                    "UPDATE table_sessions SET status = 'CANCELLED', closed_at = ?, updated_at = ? WHERE id = ? AND company_id = ?",
                    arrayOf(nowIso, nowIso, sessionId, user.companyId)
                )
                AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "SESSION_CANCELLED_EMPTY", "TABLE_SESSION", sessionId, JSONObject().apply {
                    if (!reason.isNullOrBlank()) put("reason", reason)
                })
                AndroidPosSupport.enqueueOutbox(driver, ctx, "TABLE_OP", histId, "TABLE_OP_SYNC", JSONObject().apply {
                    put("history", JSONObject().apply {
                        put("id", histId)
                        put("operation_type", "CANCEL_EMPTY_SESSION")
                        put("source_table_ids", JSONArray(listOf(tableId)))
                        put("destination_table_ids", JSONArray())
                        put("affected_session_ids", JSONArray(listOf(sessionId)))
                        put("performed_by", user.userId)
                    })
                })
                val out = JSONObject().apply {
                    put("sessionId", sessionId)
                    put("status", "CANCELLED")
                    put("isFullCancel", true)
                    put("message", "Empty table session cancelled.")
                }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "CANCEL_EMPTY_SESSION", "EXECUTED", out.toString())
                out
            }
        }
    }

    suspend fun reopenSession(user: GatewayAuthUser, sessionId: String, adminCommandId: String? = null): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
                val rows = driver.query(
                    "SELECT table_id, status, closed_at FROM table_sessions WHERE id = ? AND company_id = ?",
                    arrayOf(sessionId, user.companyId)
                )
                if (rows.isEmpty()) throw GatewaySecurityException("SESSION_NOT_FOUND", 404, "Table session not found.")
                val curStatus = (rows[0]["status"] as? String) ?: ""
                if (curStatus in setOf("COMPLETED", "CANCELLED") || rows[0]["closed_at"] != null) {
                    throw GatewaySecurityException("SESSION_CLOSED", 409, "Completed or cancelled sessions cannot be reopened.")
                }
                val tableId = rows[0]["table_id"] as String
                val nowIso = Instant.now().toString()
                val histId = UUID.randomUUID().toString()
                driver.exec(
                    "UPDATE table_sessions SET status = 'OCCUPIED', closed_at = NULL, updated_at = ? WHERE id = ? AND company_id = ?",
                    arrayOf(nowIso, sessionId, user.companyId)
                )
                AndroidPosSupport.recordAudit(driver, user.companyId, user.userId, "SESSION_REOPENED", "TABLE_SESSION", sessionId)
                AndroidPosSupport.enqueueOutbox(driver, ctx, "TABLE_OP", histId, "TABLE_OP_SYNC", JSONObject().apply {
                    put("history", JSONObject().apply {
                        put("id", histId)
                        put("operation_type", "REOPEN_SESSION")
                        put("source_table_ids", JSONArray(listOf(tableId)))
                        put("destination_table_ids", JSONArray(listOf(tableId)))
                        put("affected_session_ids", JSONArray(listOf(sessionId)))
                        put("performed_by", user.userId)
                    })
                })
                val out = JSONObject().apply { put("sessionId", sessionId); put("status", "OCCUPIED") }
                AndroidPosSupport.recordExecutedAdminCommandInTx(driver, adminCommandId, "REOPEN_SESSION", "EXECUTED", out.toString())
                out
            }
        }
    }

    suspend fun unmergeGroup(user: GatewayAuthUser, diningGroupId: String): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER"))
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val nowIso = Instant.now().toString()
                driver.exec("UPDATE table_dining_groups SET status = 'DISSOLVED', dissolved_at = ? WHERE id = ? AND company_id = ?", arrayOf(nowIso, diningGroupId, user.companyId))
                driver.exec("UPDATE table_sessions SET dining_group_id = NULL, updated_at = ? WHERE dining_group_id = ? AND company_id = ?", arrayOf(nowIso, diningGroupId, user.companyId))
                JSONObject().apply { put("diningGroupId", diningGroupId); put("status", "DISSOLVED") }
            }
        }
    }

    suspend fun sendParcelKot(
        user: GatewayAuthUser,
        items: List<BillingLineItemInput>,
        customerName: String? = null,
        printerId: String? = null,
        idempotencyKey: String? = null,
        existingParcelOrderNumber: String? = null
    ): JSONObject {
        val dateKey = istDateFmt.format(Instant.now())
        val validExistingParcel = existingParcelOrderNumber?.trim()?.takeIf { it.matches(Regex("^PCL-\\d{8}-\\d{4,}$")) }
        val parcelOrderNumber = validExistingParcel
            ?: sequenceAllocator.allocateNextParcelNumber(user.companyId, dateKey)
        val existingOpenInv = if (validExistingParcel != null) {
            driver.query(
                "SELECT id, invoice_number FROM invoices WHERE company_id = ? AND parcel_order_number = ? AND payment_status != 'PAID' ORDER BY created_at DESC LIMIT 1",
                arrayOf(user.companyId, validExistingParcel)
            ).firstOrNull()
        } else null
        val invoiceRes = if (existingOpenInv != null) {
            JSONObject().apply {
                put("invoiceId", existingOpenInv["id"])
                put("invoiceNumber", existingOpenInv["invoice_number"])
                put("parcelOrderNumber", validExistingParcel)
                put("parcel_order_number", validExistingParcel)
            }
        } else {
            billingEngine.createAndCheckoutInvoice(
                user = user,
                items = items,
                tenders = emptyList(),
                orderType = "PARCEL",
                customerName = customerName,
                printerId = null,
                idempotencyKey = idempotencyKey,
                parcelOrderNumber = parcelOrderNumber
            )
        }
        val invoiceId = invoiceRes.getString("invoiceId")
        val invoiceNumber = invoiceRes.getString("invoiceNumber")
        val kotNumber = sequenceAllocator.allocateNextKotNumber(user.companyId, "PARCEL", dateKey)
        return writeMutex.withLock {
            driver.inImmediateTransaction {
                val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
                val nowIso = Instant.now().toString()
                val kotId = UUID.randomUUID().toString()
                driver.exec(
                    """
                    INSERT INTO kots (id, company_id, kot_number, cashier_id, invoice_id, table_session_id, order_type, parcel_order_number, is_reprint, created_at)
                    VALUES (?, ?, ?, ?, ?, NULL, 'PARCEL', ?, 0, ?)
                    """.trimIndent(),
                    arrayOf(kotId, user.companyId, kotNumber, user.userId, invoiceId, parcelOrderNumber, nowIso)
                )
                val invItems = driver.query("SELECT * FROM invoice_items WHERE invoice_id = ?", arrayOf(invoiceId))
                val pjItems = JSONArray()
                for (ii in invItems) {
                    val kiId = UUID.randomUUID().toString()
                    val brandId = ii["brand_id"] as String
                    val itemName = ii["item_name_snapshot"] as String
                    val qty = (ii["quantity"] as Number).toInt()
                    driver.exec(
                        """
                        INSERT INTO kot_items (id, kot_id, invoice_item_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity, preparation_notes)
                        VALUES (?, ?, ?, ?, '8it Cafe', ?, ?, NULL)
                        """.trimIndent(),
                        arrayOf(kiId, kotId, ii["id"], brandId, itemName, qty)
                    )
                    pjItems.put(JSONObject().apply {
                        put("itemName", itemName)
                        put("quantity", qty)
                    })
                }
                val resolvedPrinterId = printerId ?: (driver.query(
                    "SELECT id FROM printers WHERE company_id = ? AND printer_role = 'KITCHEN_KOT' AND is_active = 1 LIMIT 1",
                    arrayOf(user.companyId)
                ).firstOrNull()?.get("id") as? String)
                if (resolvedPrinterId != null) {
                    val pjId = UUID.randomUUID().toString()
                    val pjPayload = JSONObject().apply {
                        put("type", "KOT")
                        put("title", "KOT")
                        put("header", "Seri's Hub & 8it Cafe")
                        put("orderType", "PARCEL")
                        put("kotId", kotId)
                        put("kotNumber", kotNumber)
                        put("invoiceId", invoiceId)
                        put("invoiceNumber", invoiceNumber)
                        put("parcelOrderNumber", parcelOrderNumber)
                        put("cashierName", user.fullName)
                        put("createdAt", nowIso)
                        if (!customerName.isNullOrBlank()) put("customerName", customerName.trim())
                        put("items", pjItems)
                    }
                    driver.exec(
                        """
                        INSERT INTO print_jobs (id, company_id, kot_id, invoice_id, printer_id, payload_json, status, ownership_mode, local_status, created_at, updated_at)
                        VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 'LOCAL_GATEWAY', 'PENDING', ?, ?)
                        """.trimIndent(),
                        arrayOf(pjId, user.companyId, kotId, invoiceId, resolvedPrinterId, pjPayload.toString(), nowIso, nowIso)
                    )
                }
                invoiceRes.put("kotId", kotId)
                invoiceRes.put("kotNumber", kotNumber)
                invoiceRes.put("parcelOrderNumber", parcelOrderNumber)
                invoiceRes.put("parcel_order_number", parcelOrderNumber)
                invoiceRes.put("printEnqueued", resolvedPrinterId != null)
                invoiceRes
            }
        }
    }

    fun listKots(companyId: String, limit: Int = 50): JSONArray {
        val rows = driver.query("SELECT * FROM kots WHERE company_id = ? ORDER BY created_at DESC LIMIT ?", arrayOf(companyId, limit))
        return JSONArray().apply {
            for (r in rows) {
                put(JSONObject().apply {
                    put("id", r["id"])
                    put("kot_number", r["kot_number"])
                    put("session_id", r["session_id"])
                    put("table_label", r["table_label"])
                    put("status", r["status"])
                    put("created_at", r["created_at"])
                })
            }
        }
    }

    fun listParcelOrders(
        companyId: String,
        limit: Int = 50,
        status: String? = null,
        fromIso: String? = null,
        toIso: String? = null,
        search: String? = null
    ): JSONArray {
        val where = StringBuilder("WHERE i.company_id = ? AND i.order_type = 'PARCEL'")
        val args = mutableListOf<Any?>(companyId)
        if (!status.isNullOrBlank() && status.uppercase() != "ALL") {
            where.append(" AND i.payment_status = ?")
            args.add(status.uppercase())
        }
        if (!fromIso.isNullOrBlank()) {
            where.append(" AND i.created_at >= ?")
            args.add(fromIso)
        }
        if (!toIso.isNullOrBlank()) {
            where.append(" AND i.created_at <= ?")
            args.add(toIso)
        }
        if (!search.isNullOrBlank()) {
            val q = "%${search.trim().lowercase()}%"
            where.append(" AND (LOWER(COALESCE(i.parcel_order_number, '')) LIKE ? OR LOWER(COALESCE(i.invoice_number, '')) LIKE ? OR LOWER(COALESCE(i.customer_name, '')) LIKE ?)")
            args.add(q); args.add(q); args.add(q)
        }
        args.add(limit)
        val rows = driver.query(
            """
            SELECT i.*, u.full_name AS cashier_full_name, u.username AS cashier_username,
                   (SELECT k.parcel_order_number FROM kots k WHERE k.invoice_id = i.id AND k.parcel_order_number IS NOT NULL ORDER BY k.created_at DESC LIMIT 1) AS kot_parcel_ref,
                   (SELECT COUNT(*) FROM kots k WHERE k.invoice_id = i.id) AS kot_count
            FROM invoices i
            LEFT JOIN staff_offline_auth u ON u.user_id = i.cashier_id
            $where
            ORDER BY i.created_at DESC LIMIT ?
            """.trimIndent(),
            args.toTypedArray()
        )
        return JSONArray().apply {
            for (r in rows) {
                val invId = r["id"] as String
                val itemRows = driver.query(
                    "SELECT id, product_id, item_name_snapshot, quantity, unit_price_paise, total_paise FROM invoice_items WHERE invoice_id = ?",
                    arrayOf(invId)
                )
                val itemsArr = JSONArray()
                var totalQty = 0
                for (ir in itemRows) {
                    val qty = (ir["quantity"] as Number).toInt()
                    totalQty += qty
                    itemsArr.put(JSONObject().apply {
                        put("id", ir["id"])
                        put("product_id", ir["product_id"])
                        put("item_name_snapshot", ir["item_name_snapshot"])
                        put("quantity", qty)
                        put("unit_price", AndroidPosSupport.formatPaise((ir["unit_price_paise"] as Number).toLong()))
                        put("line_total", AndroidPosSupport.formatPaise((ir["total_paise"] as Number).toLong()))
                        put("kot_status", "SENT")
                    })
                }
                val totalStr = AndroidPosSupport.formatPaise((r["grand_total_paise"] as Number).toLong())
                val parcelRef = (r["parcel_order_number"] as? String)?.ifBlank { null }
                    ?: (r["kot_parcel_ref"] as? String)?.ifBlank { null }
                    ?: (r["invoice_number"] as? String)
                val cashierName = (r["cashier_full_name"] as? String)?.ifBlank { null }
                    ?: (r["cashier_username"] as? String)?.ifBlank { null }
                    ?: "Cashier"
                val kotCount = (r["kot_count"] as? Number)?.toInt() ?: 0
                val kotStatus = if (kotCount > 0) "SENT" else "PENDING"
                put(JSONObject().apply {
                    put("id", invId)
                    put("invoice_id", invId)
                    put("invoice_number", r["invoice_number"])
                    put("parcel_order_number", parcelRef)
                    put("parcel_reference", parcelRef)
                    put("grand_total", totalStr)
                    put("total_amount", totalStr)
                    put("payment_status", r["payment_status"])
                    put("status", r["payment_status"])
                    put("kot_status", kotStatus)
                    put("cashier_name_snapshot", cashierName)
                    put("cashier_name", cashierName)
                    put("customer_name", r["customer_name"] ?: JSONObject.NULL)
                    put("item_count", totalQty)
                    put("items", itemsArr)
                    put("created_at", r["created_at"])
                })
            }
        }
    }
}
