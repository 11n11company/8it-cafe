package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject
import java.math.BigDecimal
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.time.Instant
import java.time.temporal.ChronoUnit

/**
 * Validates and atomically imports cloud provisioning snapshots (/api/v1/sync/provision)
 * and incremental config pulls (/api/v1/sync/pull) into SQLite without ever overwriting
 * unsynchronized local transactions or issued historical invoices.
 */
class CloudBootstrapImporter(private val driver: GatewaySqlDriver) {

    fun importCloudProvisionEnvelope(
        envelope: JSONObject,
        cloudBaseUrl: String,
        gatewayId: String,
        gatewaySeries: String = "G1",
        authorityGeneration: Long = 1L,
        authorityMode: String = "HYBRID_ACTIVE"
    ) {
        val expectedSha = envelope.getString("snapshotSha256").lowercase()
        val snapshot = envelope.getJSONObject("snapshot")
        val actualSha = sha256Hex(stableStringify(snapshot).toByteArray(StandardCharsets.UTF_8))
        if (actualSha != expectedSha) {
            throw GatewaySecurityException(
                "SNAPSHOT_CHECKSUM_MISMATCH",
                400,
                "Provisioning snapshot SHA-256 verification failed."
            )
        }

        val company = snapshot.getJSONObject("company")
        val outlet = snapshot.getJSONObject("outlet")
        val companyId = company.getString("id")
        val outletId = outlet.getString("id")
        val configVersion = envelope.optLong("configVersion", 1L)

        // Verify recordCounts if present
        envelope.optJSONObject("recordCounts")?.let { counts ->
            val checks = mapOf(
                "brands" to "brands",
                "categories" to "categories",
                "taxRates" to "tax_rates",
                "products" to "products",
                "restaurantTables" to "restaurant_tables",
                "tableBillingGroups" to "table_billing_groups",
                "printers" to "printers",
                "inventoryItems" to "inventory_items",
                "productRecipes" to "product_recipes",
                "suppliers" to "suppliers",
                "expenseCategories" to "expense_categories"
            )
            for ((snapKey, _) in checks) {
                if (counts.has(snapKey) && snapshot.has(snapKey)) {
                    val expectedCount = counts.getInt(snapKey)
                    val actualCount = snapshot.getJSONArray(snapKey).length()
                    if (expectedCount != actualCount) {
                        throw GatewaySecurityException(
                            "SNAPSHOT_COUNT_MISMATCH",
                            400,
                            "Record count mismatch for $snapKey: expected $expectedCount, got $actualCount"
                        )
                    }
                }
            }
        }

        // Never overwrite unsynchronized genuine local transactions
        val pendingLocal = ((driver.query(
            "SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED')"
        ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
        if (pendingLocal > 0L) {
            throw GatewaySecurityException(
                "UNSYNCHRONIZED_LOCAL_DATA",
                409,
                "Cannot re-bootstrap while $pendingLocal local outbox operations are unsynchronized."
            )
        }

        val nowIso = Instant.now().toString()
        driver.inImmediateTransaction {
            driver.exec(
                """
                INSERT INTO gateway_state (
                    id, gateway_id, company_id, outlet_id, gateway_name, gateway_series,
                    cloud_base_url, authority_generation, config_version, authority_mode, updated_at
                ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    gateway_id = excluded.gateway_id,
                    company_id = excluded.company_id,
                    outlet_id = excluded.outlet_id,
                    gateway_name = excluded.gateway_name,
                    gateway_series = excluded.gateway_series,
                    cloud_base_url = excluded.cloud_base_url,
                    authority_generation = excluded.authority_generation,
                    config_version = excluded.config_version,
                    authority_mode = excluded.authority_mode,
                    updated_at = excluded.updated_at
                """.trimIndent(),
                arrayOf(
                    gatewayId, companyId, outletId,
                    outlet.optString("name", "Android POS Gateway"),
                    snapshot.optString("invoiceSeriesPrefix", gatewaySeries).ifBlank { gatewaySeries },
                    cloudBaseUrl.trimEnd('/'),
                    authorityGeneration, configVersion, authorityMode, nowIso
                )
            )

            upsertMasterCatalog(companyId, snapshot, nowIso)
            upsertStaffAuthorizations(companyId, outletId, snapshot, nowIso)

            val cp = snapshot.optJSONObject("syncCheckpoint")
            val lastSeq = cp?.optLong("last_contiguous_seq", 0L) ?: 0L
            driver.exec(
                """
                INSERT INTO sync_checkpoints (gateway_id, last_acknowledged_seq, updated_at)
                VALUES (?, ?, ?)
                ON CONFLICT(gateway_id) DO UPDATE SET
                    last_acknowledged_seq = MAX(sync_checkpoints.last_acknowledged_seq, excluded.last_acknowledged_seq),
                    updated_at = excluded.updated_at
                """.trimIndent(),
                arrayOf(gatewayId, lastSeq, nowIso)
            )
        }
    }

    fun applyConfigPull(companyId: String, outletId: String, pullData: JSONObject): Long {
        val newVersion = pullData.optLong("configVersion", 1L)
        if (pullData.optBoolean("upToDate", false)) return newVersion
        val snapshot = pullData.optJSONObject("snapshot") ?: return newVersion
        val nowIso = Instant.now().toString()

        driver.inImmediateTransaction {
            upsertMasterCatalog(companyId, snapshot, nowIso)
            upsertStaffAuthorizations(companyId, outletId, snapshot, nowIso)
            driver.exec(
                "UPDATE gateway_state SET config_version = ?, updated_at = ? WHERE id = 1",
                arrayOf(newVersion, nowIso)
            )
        }
        return newVersion
    }

    private fun upsertMasterCatalog(companyId: String, snapshot: JSONObject, nowIso: String) {
        val brands = snapshot.optJSONArray("brands") ?: JSONArray()
        for (i in 0 until brands.length()) {
            val b = brands.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO brands (id, company_id, name, code, is_active) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, code = excluded.code, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(b.getString("id"), companyId, b.getString("name"), b.optString("code", "BR"), if (b.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val cats = snapshot.optJSONArray("categories") ?: JSONArray()
        for (i in 0 until cats.length()) {
            val c = cats.getJSONObject(i)
            val brandId = c.optString("brand_id", if (brands.length() > 0) brands.getJSONObject(0).getString("id") else "default-brand")
            driver.exec(
                """
                INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(c.getString("id"), companyId, brandId, c.getString("name"), if (c.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val taxes = snapshot.optJSONArray("taxRates") ?: JSONArray()
        for (i in 0 until taxes.length()) {
            val t = taxes.getJSONObject(i)
            val rateBps = if (t.has("rate_bps")) t.getInt("rate_bps")
            else (BigDecimal(t.optString("rate_percentage", "0")).multiply(BigDecimal(100))).toInt()
            driver.exec(
                """
                INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive, is_active) VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, rate_bps = excluded.rate_bps, is_inclusive = excluded.is_inclusive, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(t.getString("id"), companyId, t.getString("name"), rateBps, if (t.optBoolean("is_inclusive", false)) 1 else 0, if (t.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val products = snapshot.optJSONArray("products") ?: JSONArray()
        for (i in 0 until products.length()) {
            val p = products.getJSONObject(i)
            val pricePaise = if (p.has("base_price_paise")) p.getLong("base_price_paise")
            else BigDecimal(p.optString("base_price", p.optString("selling_price", "0"))).multiply(BigDecimal(100)).toLong()
            val brandId = p.optString("brand_id", if (brands.length() > 0) brands.getJSONObject(0).getString("id") else "default-brand")
            val catId = p.optString("category_id", if (cats.length() > 0) cats.getJSONObject(0).getString("id") else "default-cat")
            val taxId = if (p.has("tax_rate_id") && !p.isNull("tax_rate_id")) p.getString("tax_rate_id") else null
            driver.exec(
                """
                INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price_paise, is_kot_eligible, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    name = excluded.name,
                    base_price_paise = excluded.base_price_paise,
                    tax_rate_id = COALESCE(excluded.tax_rate_id, products.tax_rate_id),
                    is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(
                    p.getString("id"), companyId, brandId, catId, taxId,
                    p.optString("sku", ""), p.getString("name"), pricePaise,
                    if (p.optBoolean("is_kitchen_item", p.optBoolean("is_kot_eligible", true))) 1 else 0,
                    if (p.optBoolean("is_active", true)) 1 else 0
                )
            )
        }

        val tables = snapshot.optJSONArray("restaurantTables") ?: snapshot.optJSONArray("tables") ?: JSONArray()
        for (i in 0 until tables.length()) {
            val rt = tables.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, is_active)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, billing_group_count = excluded.billing_group_count, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(rt.getString("id"), companyId, rt.getInt("table_number"), rt.optString("name", "Table ${rt.getInt("table_number")}"), rt.optInt("billing_group_count", 1), if (rt.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val bgs = snapshot.optJSONArray("tableBillingGroups") ?: JSONArray()
        for (i in 0 until bgs.length()) {
            val bg = bgs.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET display_label = excluded.display_label, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(bg.getString("id"), companyId, bg.getString("table_id"), bg.getInt("group_index"), bg.optString("group_suffix", ""), bg.getString("display_label"), if (bg.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val printers = snapshot.optJSONArray("printers") ?: JSONArray()
        for (i in 0 until printers.length()) {
            val pr = printers.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET printer_name = excluded.printer_name, ip_address = excluded.ip_address, port = excluded.port, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(pr.getString("id"), companyId, pr.getString("printer_code"), pr.getString("printer_name"), pr.getString("printer_role"), pr.optString("connection_type", "TCP_IP"), pr.getString("ip_address"), pr.optInt("port", 9100), if (pr.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val expCats = snapshot.optJSONArray("expenseCategories") ?: JSONArray()
        for (i in 0 until expCats.length()) {
            val ec = expCats.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO expense_categories (id, company_id, code, name, expense_class, is_active)
                VALUES (?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(ec.getString("id"), companyId, ec.optString("code", "EXP"), ec.getString("name"), ec.optString("expense_class", "OPERATING"), if (ec.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val sups = snapshot.optJSONArray("suppliers") ?: JSONArray()
        for (i in 0 until sups.length()) {
            val s = sups.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO suppliers (id, company_id, code, name, is_active)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET code = excluded.code, name = excluded.name, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(
                    s.getString("id"),
                    companyId,
                    s.optString("code", "SUP"),
                    s.getString("name"),
                    if (s.optBoolean("is_active", true)) 1 else 0
                )
            )
        }

        val locs = snapshot.optJSONArray("stockLocations") ?: JSONArray()
        for (i in 0 until locs.length()) {
            val loc = locs.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, is_default = excluded.is_default, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(loc.getString("id"), companyId, loc.optString("outlet_id", ""), loc.optString("code", "LOC"), loc.getString("name"), if (loc.optBoolean("is_default", false)) 1 else 0, if (loc.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val invItems = snapshot.optJSONArray("inventoryItems") ?: JSONArray()
        for (i in 0 until invItems.length()) {
            val ii = invItems.getJSONObject(i)
            val costMicros = if (ii.has("current_cost_micros")) ii.getLong("current_cost_micros")
            else BigDecimal(ii.optString("current_cost", "0")).multiply(BigDecimal(10000)).toLong()
            val minMillis = if (ii.has("minimum_stock_millis")) ii.getLong("minimum_stock_millis")
            else BigDecimal(ii.optString("minimum_stock_level", "0")).multiply(BigDecimal(1000)).toLong()
            driver.exec(
                """
                INSERT INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis, is_active)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name = excluded.name, current_cost_micros = excluded.current_cost_micros, is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(ii.getString("id"), companyId, ii.optString("sku", "INV"), ii.getString("name"), ii.optString("item_type", "RAW_INGREDIENT"), costMicros, minMillis, if (ii.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val recs = snapshot.optJSONArray("productRecipes") ?: snapshot.optJSONArray("recipes") ?: JSONArray()
        for (i in 0 until recs.length()) {
            val r = recs.getJSONObject(i)
            driver.exec(
                """
                INSERT INTO product_recipes (id, company_id, product_id, version, is_active)
                VALUES (?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET is_active = excluded.is_active
                """.trimIndent(),
                arrayOf(r.getString("id"), companyId, r.getString("product_id"), r.optInt("version", 1), if (r.optBoolean("is_active", true)) 1 else 0)
            )
        }

        val rComps = snapshot.optJSONArray("recipeComponents") ?: JSONArray()
        for (i in 0 until rComps.length()) {
            val rc = rComps.getJSONObject(i)
            val qtyMillis = if (rc.has("quantity_millis")) rc.getLong("quantity_millis")
            else BigDecimal(rc.optString("quantity_base", "0")).multiply(BigDecimal(1000)).toLong()
            driver.exec(
                """
                INSERT INTO recipe_components (id, recipe_id, inventory_item_id, quantity_millis)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET quantity_millis = excluded.quantity_millis
                """.trimIndent(),
                arrayOf(rc.getString("id"), rc.getString("recipe_id"), rc.getString("inventory_item_id"), qtyMillis)
            )
        }

        val balances = snapshot.optJSONArray("stockBalances") ?: JSONArray()
        for (i in 0 until balances.length()) {
            val sb = balances.getJSONObject(i)
            val onHandMillis = if (sb.has("quantity_on_hand_millis")) sb.getLong("quantity_on_hand_millis")
            else BigDecimal(sb.optString("quantity_on_hand", "0")).multiply(BigDecimal(1000)).toLong()
            val resMillis = if (sb.has("reserved_quantity_millis")) sb.getLong("reserved_quantity_millis")
            else BigDecimal(sb.optString("reserved_quantity", "0")).multiply(BigDecimal(1000)).toLong()
            val avgCost = if (sb.has("average_cost_micros")) sb.getLong("average_cost_micros")
            else BigDecimal(sb.optString("average_cost", "0")).multiply(BigDecimal(10000)).toLong()
            driver.exec(
                """
                INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(company_id, inventory_item_id, location_id) DO NOTHING
                """.trimIndent(),
                arrayOf(sb.getString("id"), companyId, sb.getString("inventory_item_id"), sb.getString("location_id"), onHandMillis, resMillis, avgCost, nowIso)
            )
        }
    }

    private fun upsertStaffAuthorizations(companyId: String, outletId: String, snapshot: JSONObject, nowIso: String) {
        val usersById = mutableMapOf<String, JSONObject>()
        val users = snapshot.optJSONArray("users") ?: JSONArray()
        for (i in 0 until users.length()) {
            val u = users.getJSONObject(i)
            usersById[u.getString("id")] = u
        }
        val auths = snapshot.optJSONArray("staffAuthorizations") ?: JSONArray()
        val defaultExpiry = Instant.now().plus(7, ChronoUnit.DAYS).toString()
        val processedUserIds = mutableSetOf<String>()

        for (i in 0 until auths.length()) {
            val a = auths.getJSONObject(i)
            val userId = a.getString("user_id")
            processedUserIds.add(userId)
            val u = usersById[userId]
            val username = a.optString("username", u?.optString("username", userId) ?: userId)
            val fullName = a.optString("full_name", u?.optString("full_name", username) ?: username)
            val roleCode = u?.optString("role_code", a.optString("role_code", "CASHIER")) ?: a.optString("role_code", "CASHIER")
            val tokenVersion = u?.optInt("token_version", a.optInt("token_version", 1)) ?: a.optInt("token_version", 1)
            val maxOffline = a.optString("max_offline_until", defaultExpiry)
            val userInactive = u != null && !u.optBoolean("is_active", true)
            val isRevoked = if (userInactive || a.optBoolean("is_revoked", false) || !a.isNull("revoked_at")) 1 else 0
            val pinHash = a.optString("pin_hash_scoped", "")
            val permsJson = (u?.optJSONArray("permissions") ?: a.optJSONArray("permissions") ?: JSONArray()).toString()
            driver.exec(
                """
                INSERT INTO staff_offline_auth (
                    user_id, company_id, outlet_id, username, full_name, role_code,
                    token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    username = excluded.username,
                    full_name = excluded.full_name,
                    role_code = excluded.role_code,
                    token_version = excluded.token_version,
                    permissions_json = excluded.permissions_json,
                    max_offline_until = excluded.max_offline_until,
                    is_revoked = excluded.is_revoked,
                    pin_hash_scoped = CASE WHEN excluded.pin_hash_scoped != '' THEN excluded.pin_hash_scoped ELSE staff_offline_auth.pin_hash_scoped END,
                    password_hash = NULL,
                    updated_at = excluded.updated_at
                """.trimIndent(),
                arrayOf(userId, companyId, outletId, username, fullName, roleCode, tokenVersion, pinHash, permsJson, maxOffline, isRevoked, nowIso)
            )
        }

        // Dynamically sync all active and deactivated staff identities & RBAC permissions
        for (i in 0 until users.length()) {
            val u = users.getJSONObject(i)
            val userId = u.getString("id")
            if (userId in processedUserIds) continue
            val username = u.optString("username", "")
            if (username.isBlank()) continue
            val fullName = u.optString("full_name", username)
            val roleCode = u.optString("role_code", "CASHIER")
            val tokenVersion = u.optInt("token_version", 1)
            val isRevoked = if (u.optBoolean("is_active", true)) 0 else 1
            val permsJson = (u.optJSONArray("permissions") ?: JSONArray()).toString()
            driver.exec(
                """
                INSERT INTO staff_offline_auth (
                    user_id, company_id, outlet_id, username, full_name, role_code,
                    token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?)
                ON CONFLICT(user_id) DO UPDATE SET
                    username = excluded.username,
                    full_name = excluded.full_name,
                    role_code = excluded.role_code,
                    token_version = excluded.token_version,
                    permissions_json = excluded.permissions_json,
                    password_hash = NULL,
                    max_offline_until = excluded.max_offline_until,
                    is_revoked = excluded.is_revoked,
                    updated_at = excluded.updated_at
                """.trimIndent(),
                arrayOf(userId, companyId, outletId, username, fullName, roleCode, tokenVersion, permsJson, defaultExpiry, isRevoked, nowIso)
            )
        }
    }

    companion object {
        fun stableStringify(value: Any?): String {
            return when (value) {
                null, JSONObject.NULL -> "null"
                is JSONObject -> {
                    val keys = value.keys().asSequence().toList().sorted()
                    keys.joinToString(",", "{", "}") { k ->
                        "${JSONObject.quote(k)}:${stableStringify(value.get(k))}"
                    }
                }
                is JSONArray -> {
                    (0 until value.length()).joinToString(",", "[", "]") { i ->
                        stableStringify(value.get(i))
                    }
                }
                is String -> JSONObject.quote(value)
                is Number, is Boolean -> value.toString()
                else -> JSONObject.quote(value.toString())
            }
        }

        fun sha256Hex(bytes: ByteArray): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
