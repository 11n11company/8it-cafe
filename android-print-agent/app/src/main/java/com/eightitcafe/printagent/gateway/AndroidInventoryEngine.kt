package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant
import java.util.UUID

/**
 * Checkpoint C3: Android Local Inventory, Recipe Binding, Reservations,
 * Automatic Stock Deduction, Historical COGS Snapshots & Low-Stock Alerts.
 */
class AndroidInventoryEngine(
    private val driver: GatewaySqlDriver,
    private val shortagePolicy: String = "WARNING_ONLY"
) {
    fun getDefaultLocationId(companyId: String): String? {
        val rows = driver.query(
            "SELECT id FROM stock_locations WHERE company_id = ? AND is_active = 1 ORDER BY is_default DESC LIMIT 1",
            arrayOf(companyId)
        )
        return rows.firstOrNull()?.get("id") as? String
    }

    fun reserveStockForSessionTx(
        companyId: String,
        tableSessionId: String,
        productId: String,
        quantity: Int
    ) {
        val locationId = getDefaultLocationId(companyId) ?: return
        val recRows = driver.query(
            "SELECT id FROM product_recipes WHERE company_id = ? AND product_id = ? AND is_active = 1 ORDER BY version DESC LIMIT 1",
            arrayOf(companyId, productId)
        )
        if (recRows.isEmpty()) return
        val recipeId = recRows[0]["id"] as String
        val comps = driver.query(
            "SELECT inventory_item_id, quantity_millis FROM recipe_components WHERE recipe_id = ?",
            arrayOf(recipeId)
        )
        val nowIso = Instant.now().toString()
        for (c in comps) {
            val itemId = c["inventory_item_id"] as String
            val reqMillis = ((c["quantity_millis"] as Number).toLong()) * quantity
            val balRows = driver.query(
                "SELECT quantity_on_hand_millis, reserved_quantity_millis FROM stock_balances WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                arrayOf(companyId, itemId, locationId)
            )
            val onHand = (balRows.firstOrNull()?.get("quantity_on_hand_millis") as? Number)?.toLong() ?: 0L
            val reserved = (balRows.firstOrNull()?.get("reserved_quantity_millis") as? Number)?.toLong() ?: 0L
            if (shortagePolicy == "STRICT" && (onHand - reserved) < reqMillis) {
                throw GatewaySecurityException("INSUFFICIENT_STOCK", 409, "Insufficient available stock for ingredient $itemId.")
            }
            driver.exec(
                """
                INSERT INTO stock_reservations (id, company_id, table_session_id, inventory_item_id, location_id, quantity_millis, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'ACTIVE', ?)
                """.trimIndent(),
                arrayOf(UUID.randomUUID().toString(), companyId, tableSessionId, itemId, locationId, reqMillis, nowIso)
            )
            driver.exec(
                """
                UPDATE stock_balances SET reserved_quantity_millis = reserved_quantity_millis + ?, updated_at = ?
                WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?
                """.trimIndent(),
                arrayOf(reqMillis, nowIso, companyId, itemId, locationId)
            )
        }
    }

    fun releaseReservationsForSessionTx(companyId: String, tableSessionId: String) {
        val active = driver.query(
            "SELECT id, inventory_item_id, location_id, quantity_millis FROM stock_reservations WHERE company_id = ? AND table_session_id = ? AND status = 'ACTIVE'",
            arrayOf(companyId, tableSessionId)
        )
        val nowIso = Instant.now().toString()
        for (r in active) {
            val qty = (r["quantity_millis"] as Number).toLong()
            driver.exec(
                "UPDATE stock_balances SET reserved_quantity_millis = MAX(0, reserved_quantity_millis - ?), updated_at = ? WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                arrayOf(qty, nowIso, companyId, r["inventory_item_id"], r["location_id"])
            )
            driver.exec("UPDATE stock_reservations SET status = 'RELEASED' WHERE id = ?", arrayOf(r["id"]))
        }
    }

    /**
     * Called inside AndroidBillingEngine transaction.
     * Binds active recipe version, consumes stock, records historical COGS snapshot,
     * and returns (cogsSnapshotsJsonArray, stockMovementsJsonArray) for INVOICE_BUNDLE_SYNC.
     */
    fun consumeStockForInvoiceTx(
        companyId: String,
        invoiceId: String,
        invoiceItems: List<JSONObject>,
        sessionIds: List<String>
    ): Pair<JSONArray, JSONArray> {
        for (sid in sessionIds) {
            releaseReservationsForSessionTx(companyId, sid)
        }

        val locationId = getDefaultLocationId(companyId) ?: return Pair(JSONArray(), JSONArray())
        val cogsArr = JSONArray()
        val movArr = JSONArray()
        val nowIso = Instant.now().toString()

        for (item in invoiceItems) {
            val productId = item.getString("product_id")
            val qtySold = item.getInt("quantity")
            val invItemId = item.getString("id")

            val recRows = driver.query(
                "SELECT id, version FROM product_recipes WHERE company_id = ? AND product_id = ? AND is_active = 1 ORDER BY version DESC LIMIT 1",
                arrayOf(companyId, productId)
            )
            if (recRows.isEmpty()) continue
            val recipeId = recRows[0]["id"] as String
            val recipeVersion = (recRows[0]["version"] as Number).toInt()
            val comps = driver.query(
                """
                SELECT rc.inventory_item_id, rc.quantity_millis, ii.current_cost_micros
                FROM recipe_components rc
                JOIN inventory_items ii ON ii.id = rc.inventory_item_id
                WHERE rc.recipe_id = ?
                """.trimIndent(),
                arrayOf(recipeId)
            )

            var totalItemCogsPaise = 0L
            for (c in comps) {
                val ingId = c["inventory_item_id"] as String
                val perUnitMillis = (c["quantity_millis"] as Number).toLong()
                val deductMillis = perUnitMillis * qtySold

                val balRows = driver.query(
                    "SELECT quantity_on_hand_millis, average_cost_micros FROM stock_balances WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                    arrayOf(companyId, ingId, locationId)
                )
                val currentOnHand = (balRows.firstOrNull()?.get("quantity_on_hand_millis") as? Number)?.toLong() ?: 0L
                val avgCostMicros = (balRows.firstOrNull()?.get("average_cost_micros") as? Number)?.toLong()
                    ?: ((c["current_cost_micros"] as Number).toLong())

                val newBalance = currentOnHand - deductMillis
                if (balRows.isEmpty()) {
                    driver.exec(
                        """
                        INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at)
                        VALUES (?, ?, ?, ?, ?, 0, ?, ?)
                        """.trimIndent(),
                        arrayOf(UUID.randomUUID().toString(), companyId, ingId, locationId, newBalance, avgCostMicros, nowIso)
                    )
                } else {
                    driver.exec(
                        "UPDATE stock_balances SET quantity_on_hand_millis = ?, updated_at = ? WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                        arrayOf(newBalance, nowIso, companyId, ingId, locationId)
                    )
                }

                // 1000 millis * 10000 micros => paise = (deductMillis * avgCostMicros) / 100000
                val lineCostPaise = (deductMillis * avgCostMicros) / 100_000L
                totalItemCogsPaise += lineCostPaise
                val mvId = UUID.randomUUID().toString()
                driver.exec(
                    """
                    INSERT INTO stock_movement_ledger (
                        id, company_id, inventory_item_id, location_id, movement_type,
                        quantity_millis, balance_after_millis, unit_cost_micros, total_cost_paise,
                        source_type, source_id, recipe_id, recipe_version, created_at
                    ) VALUES (?, ?, ?, ?, 'SALE', ?, ?, ?, ?, 'INVOICE', ?, ?, ?, ?)
                    """.trimIndent(),
                    arrayOf(
                        mvId, companyId, ingId, locationId, -deductMillis, newBalance,
                        avgCostMicros, lineCostPaise, invoiceId, recipeId, recipeVersion, nowIso
                    )
                )

                movArr.put(JSONObject().apply {
                    put("id", mvId)
                    put("inventory_item_id", ingId)
                    put("location_id", locationId)
                    put("movement_type", "SALE")
                    put("quantity", -(deductMillis / 1000.0))
                    put("balance_after", newBalance / 1000.0)
                    put("unit_cost", avgCostMicros / 10_000.0)
                    put("total_cost", AndroidPosSupport.formatPaise(lineCostPaise))
                    put("source_type", "INVOICE")
                    put("source_id", invoiceId)
                    put("recipe_id", recipeId)
                    put("recipe_version", recipeVersion)
                    put("created_at", nowIso)
                })
            }

            val cogsId = UUID.randomUUID().toString()
            driver.exec(
                """
                INSERT INTO invoice_item_cogs_snapshots (
                    id, company_id, invoice_id, invoice_item_id, product_id, location_id,
                    recipe_id, recipe_version, quantity_sold, total_cogs_paise, cost_incomplete, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                """.trimIndent(),
                arrayOf(cogsId, companyId, invoiceId, invItemId, productId, locationId, recipeId, recipeVersion, qtySold, totalItemCogsPaise, nowIso)
            )
            cogsArr.put(JSONObject().apply {
                put("id", cogsId)
                put("invoice_item_id", invItemId)
                put("product_id", productId)
                put("location_id", locationId)
                put("recipe_id", recipeId)
                put("recipe_version", recipeVersion)
                put("quantity_sold", qtySold)
                put("ingredient_cost", AndroidPosSupport.formatPaise(totalItemCogsPaise))
                put("packaging_cost", "0.00")
                put("total_cogs", AndroidPosSupport.formatPaise(totalItemCogsPaise))
                put("cost_incomplete", false)
                put("created_at", nowIso)
            })
        }
        return Pair(cogsArr, movArr)
    }

    fun recordStockMovement(
        user: GatewayAuthUser,
        inventoryItemId: String,
        locationId: String,
        movementType: String,
        deltaMillis: Long,
        unitCostMicros: Long = 0L
    ): JSONObject {
        AndroidPosSupport.requireRole(user, setOf("ADMIN", "STORE_MANAGER", "CASHIER"))
        val ctx = AndroidPosSupport.requireGatewayAuthority(driver, user.companyId)
        val nowIso = Instant.now().toString()
        return driver.inImmediateTransaction {
            val balRows = driver.query(
                "SELECT quantity_on_hand_millis, average_cost_micros FROM stock_balances WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                arrayOf(user.companyId, inventoryItemId, locationId)
            )
            val current = (balRows.firstOrNull()?.get("quantity_on_hand_millis") as? Number)?.toLong() ?: 0L
            val newBal = current + deltaMillis
            val effCost = if (unitCostMicros > 0) unitCostMicros else ((balRows.firstOrNull()?.get("average_cost_micros") as? Number)?.toLong() ?: 0L)
            if (balRows.isEmpty()) {
                driver.exec(
                    """
                    INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at)
                    VALUES (?, ?, ?, ?, ?, 0, ?, ?)
                    """.trimIndent(),
                    arrayOf(UUID.randomUUID().toString(), user.companyId, inventoryItemId, locationId, newBal, effCost, nowIso)
                )
            } else {
                driver.exec(
                    "UPDATE stock_balances SET quantity_on_hand_millis = ?, average_cost_micros = ?, updated_at = ? WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                    arrayOf(newBal, effCost, nowIso, user.companyId, inventoryItemId, locationId)
                )
            }
            val mvId = UUID.randomUUID().toString()
            val totalCostPaise = (kotlin.math.abs(deltaMillis) * effCost) / 100_000L
            driver.exec(
                """
                INSERT INTO stock_movement_ledger (
                    id, company_id, inventory_item_id, location_id, movement_type,
                    quantity_millis, balance_after_millis, unit_cost_micros, total_cost_paise, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                arrayOf(mvId, user.companyId, inventoryItemId, locationId, movementType, deltaMillis, newBal, effCost, totalCostPaise, nowIso)
            )
            AndroidPosSupport.enqueueOutbox(driver, ctx, "STOCK_MOVEMENT", mvId, "STOCK_MOVEMENT_SYNC", JSONObject().apply {
                put("movement", JSONObject().apply {
                    put("id", mvId)
                    put("inventory_item_id", inventoryItemId)
                    put("location_id", locationId)
                    put("movement_type", movementType)
                    put("quantity", deltaMillis / 1000.0)
                    put("balance_after", newBal / 1000.0)
                    put("unit_cost", effCost / 10_000.0)
                    put("total_cost", AndroidPosSupport.formatPaise(totalCostPaise))
                    put("created_at", nowIso)
                })
            })
            JSONObject().apply {
                put("movementId", mvId)
                put("balanceAfterMillis", newBal)
            }
        }
    }

    fun getLowStockAlerts(companyId: String): JSONArray {
        val rows = driver.query(
            """
            SELECT ii.id, ii.sku, ii.name, ii.minimum_stock_millis,
                   COALESCE(sb.quantity_on_hand_millis, 0) AS on_hand_millis,
                   COALESCE(sb.reserved_quantity_millis, 0) AS reserved_millis
            FROM inventory_items ii
            LEFT JOIN stock_balances sb ON sb.inventory_item_id = ii.id AND sb.company_id = ii.company_id
            WHERE ii.company_id = ? AND ii.is_active = 1
              AND COALESCE(sb.quantity_on_hand_millis, 0) - COALESCE(sb.reserved_quantity_millis, 0) <= ii.minimum_stock_millis
            """.trimIndent(),
            arrayOf(companyId)
        )
        return JSONArray().apply {
            for (r in rows) {
                put(JSONObject().apply {
                    put("inventoryItemId", r["id"])
                    put("sku", r["sku"])
                    put("name", r["name"])
                    put("onHandMillis", (r["on_hand_millis"] as Number).toLong())
                    put("minimumStockMillis", (r["minimum_stock_millis"] as Number).toLong())
                })
            }
        }
    }
}
