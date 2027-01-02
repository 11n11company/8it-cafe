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
 *
 * Uses SQLite 3.22-compatible (Android 10 / API 29) transactional `upsert` helper
 * rather than `ON CONFLICT ... DO UPDATE` (which requires SQLite 3.24.0+).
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
            "SELECT COUNT(*) AS c FROM sync_outbox WHERE status IN ('PENDING','RETRY_REQUIRED','CONFLICT','VALIDATION_FAILED')"
        ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
        if (pendingLocal > 0L) {
            throw GatewaySecurityException(
                "UNSYNCHRONIZED_LOCAL_DATA",
                409,
                "Cannot re-bootstrap while $pendingLocal local outbox operations are unsynchronized."
            )
        }

        val nowIso = Instant.now().toString()
        val outletName = outlet.optString("name", "Android POS Gateway")
        val rawSeries = if (!snapshot.isNull("invoiceSeriesPrefix")) snapshot.optString("invoiceSeriesPrefix", "") else ""
        val seriesPrefix = rawSeries.trim().takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            ?: gatewaySeries.trim().takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
            ?: "G1"
        val cleanCloudUrl = cloudBaseUrl.trimEnd('/')
        val compObj = snapshot.optJSONObject("company")
        val companyGstin = compObj?.takeIf { !it.isNull("gstin") }?.optString("gstin", "")?.trim()?.ifBlank { null }
        val companyAddress = compObj?.takeIf { !it.isNull("address_line1") }?.optString("address_line1", "")?.trim()?.ifBlank { null }

        driver.inImmediateTransaction {
            driver.upsert(
                table = "gateway_state",
                whereClause = "id = 1",
                whereArgs = emptyArray(),
                insertSql = """
                    INSERT INTO gateway_state (
                        id, gateway_id, company_id, outlet_id, gateway_name, gateway_series,
                        cloud_base_url, authority_generation, config_version, authority_mode,
                        company_gstin, company_address, updated_at
                    ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(
                    gatewayId, companyId, outletId, outletName, seriesPrefix,
                    cleanCloudUrl, authorityGeneration, configVersion, authorityMode,
                    companyGstin, companyAddress, nowIso
                ),
                updateSql = """
                    UPDATE gateway_state SET
                        gateway_id = ?, company_id = ?, outlet_id = ?, gateway_name = ?,
                        gateway_series = ?, cloud_base_url = ?, authority_generation = ?,
                        config_version = ?, authority_mode = ?,
                        company_gstin = COALESCE(?, company_gstin),
                        company_address = COALESCE(?, company_address),
                        updated_at = ?
                    WHERE id = 1
                """.trimIndent(),
                updateArgs = arrayOf(
                    gatewayId, companyId, outletId, outletName, seriesPrefix,
                    cleanCloudUrl, authorityGeneration, configVersion, authorityMode,
                    companyGstin, companyAddress, nowIso
                )
            )

            upsertMasterCatalog(companyId, snapshot, nowIso)
            upsertStaffAuthorizations(companyId, outletId, snapshot, nowIso)
            upsertCutoverTransactions(companyId, snapshot, nowIso)

            val cp = snapshot.optJSONObject("syncCheckpoint")
            val lastSeq = cp?.optLong("last_contiguous_seq", 0L) ?: 0L
            driver.upsert(
                table = "sync_checkpoints",
                whereClause = "gateway_id = ?",
                whereArgs = arrayOf(gatewayId),
                insertSql = "INSERT INTO sync_checkpoints (gateway_id, last_acknowledged_seq, updated_at) VALUES (?, ?, ?)",
                insertArgs = arrayOf(gatewayId, lastSeq, nowIso),
                updateSql = "UPDATE sync_checkpoints SET last_acknowledged_seq = MAX(last_acknowledged_seq, ?), updated_at = ? WHERE gateway_id = ?",
                updateArgs = arrayOf(lastSeq, nowIso, gatewayId)
            )
        }
    }

    fun applyAuthoritySync(
        gatewayId: String,
        companyId: String,
        outletId: String,
        pullData: JSONObject
    ): Boolean {
        val cloudMode = pullData.optString("authorityMode", "").trim()
        if (cloudMode.isBlank()) return false
        val validModes = setOf(
            "CLOUD_ONLY", "CLOUD_PRIMARY", "PROVISIONING",
            "LOCAL_FAILOVER", "HYBRID_ACTIVE", "RECOVERY_REQUIRED", "SUSPENDED"
        )
        if (cloudMode !in validModes) {
            return false
        }
        val activeGatewayId = pullData.optString("activeGatewayId", "").trim()
        val cloudGen = pullData.optLong("authorityGeneration", -1L)
        val nowIso = Instant.now().toString()

        val rows = driver.query(
            "SELECT gateway_id, company_id, outlet_id, authority_generation, authority_mode FROM gateway_state WHERE id = 1"
        )
        if (rows.isEmpty()) return false
        val row = rows[0]
        val localGwId = row["gateway_id"] as String
        val localCompId = row["company_id"] as String
        val localOutletId = row["outlet_id"] as String
        val localGen = (row["authority_generation"] as Number).toLong()

        if (localGwId != gatewayId || localCompId != companyId || localOutletId != outletId) {
            return false
        }
        // Reject stale authority generation
        if (cloudGen > 0 && cloudGen < localGen) {
            return false
        }
        // Fence local gateway if cloud transferred active authority to a different gateway
        if (activeGatewayId.isNotBlank() && activeGatewayId != localGwId) {
            driver.exec(
                "UPDATE gateway_state SET authority_mode = 'CLOUD_ONLY', updated_at = ? WHERE id = 1",
                arrayOf(nowIso)
            )
            return false
        }

        val localMode = (row["authority_mode"] as? String) ?: "CLOUD_PRIMARY"
        // Never overwrite an active LOCAL_FAILOVER back to CLOUD_PRIMARY at the same or older generation;
        // recovery must go through outbox sync + restoreCloudPrimaryViaGateway.
        val effectiveMode = if (localMode == "LOCAL_FAILOVER" && cloudMode == "CLOUD_PRIMARY" && cloudGen <= localGen) {
            localMode
        } else {
            cloudMode
        }
        val nextGen = if (cloudGen > localGen) cloudGen else localGen
        val hasLeaseFlag = pullData.has("failoverLeaseEnabled")
        val leaseEnabledInt = if (pullData.optBoolean("failoverLeaseEnabled", false)) 1 else 0
        val leaseUntil = optNullableString(pullData, "cloudWriterLeaseUntil")
        driver.exec(
            """
            UPDATE gateway_state SET
                authority_mode = ?,
                authority_generation = ?,
                failover_lease_enabled = CASE WHEN ? = 1 THEN ? ELSE failover_lease_enabled END,
                cloud_writer_lease_until = COALESCE(?, cloud_writer_lease_until),
                updated_at = ?
            WHERE id = 1
            """.trimIndent(),
            arrayOf(effectiveMode, nextGen, if (hasLeaseFlag) 1 else 0, leaseEnabledInt, leaseUntil, nowIso)
        )
        return true
    }

    fun applyConfigPull(companyId: String, outletId: String, pullData: JSONObject): Long {
        val newVersion = pullData.optLong("configVersion", 1L)
        val gwRow = driver.query("SELECT gateway_id FROM gateway_state WHERE id = 1").firstOrNull()
        val gwId = gwRow?.get("gateway_id") as? String
        if (!gwId.isNullOrBlank()) {
            applyAuthoritySync(gwId, companyId, outletId, pullData)
        }
        if (pullData.optBoolean("upToDate", false)) return newVersion
        val snapshot = pullData.optJSONObject("snapshot") ?: return newVersion
        val nowIso = Instant.now().toString()

        val compObj = snapshot.optJSONObject("company")
        val companyGstin = compObj?.takeIf { !it.isNull("gstin") }?.optString("gstin", "")?.trim()?.ifBlank { null }
        val companyAddress = compObj?.takeIf { !it.isNull("address_line1") }?.optString("address_line1", "")?.trim()?.ifBlank { null }

        driver.inImmediateTransaction {
            upsertMasterCatalog(companyId, snapshot, nowIso)
            upsertStaffAuthorizations(companyId, outletId, snapshot, nowIso)
            upsertCutoverTransactions(companyId, snapshot, nowIso)
            driver.exec(
                """
                UPDATE gateway_state SET
                    config_version = ?,
                    company_gstin = COALESCE(?, company_gstin),
                    company_address = COALESCE(?, company_address),
                    updated_at = ?
                WHERE id = 1
                """.trimIndent(),
                arrayOf(newVersion, companyGstin, companyAddress, nowIso)
            )
        }
        return newVersion
    }

    /**
     * Applies ordered incremental operational deltas from cloud PostgreSQL
     * into the local SQLite replica inside a single transaction, advancing
     * `gateway_state.last_replica_seq` and sequence high-water marks without
     * generating outbox events or local print jobs.
     */
    fun applyReplicaDeltas(companyId: String, outletId: String, deltas: JSONArray): Long {
        if (deltas.length() == 0) {
            val cur = driver.query("SELECT last_replica_seq FROM gateway_state WHERE id = 1").firstOrNull()
            return (cur?.get("last_replica_seq") as? Number)?.toLong() ?: 0L
        }
        val nowIso = Instant.now().toString()
        var maxSeq = 0L
        driver.inImmediateTransaction {
            val curRow = driver.query("SELECT last_replica_seq, gateway_series FROM gateway_state WHERE id = 1").firstOrNull()
            maxSeq = (curRow?.get("last_replica_seq") as? Number)?.toLong() ?: 0L
            val gatewaySeries = (curRow?.get("gateway_series") as? String)?.ifBlank { "G1" } ?: "G1"

            for (i in 0 until deltas.length()) {
                val delta = deltas.getJSONObject(i)
                val seq = delta.optLong("replica_seq", 0L)
                if (seq <= maxSeq) continue
                val entityType = delta.optString("entity_type", "")
                val payload = delta.optJSONObject("payload_json") ?: JSONObject()

                when (entityType) {
                    "TABLE_SESSION" -> {
                        val s = payload.optJSONObject("session")
                        if (s != null) {
                            val id = s.getString("id")
                            val tableId = s.getString("table_id")
                            val billingGroupId = optNullableString(s, "billing_group_id")
                            val diningGroupId = optNullableString(s, "dining_group_id")
                            val waiterId = optNullableString(s, "waiter_id") ?: "cloud-waiter"
                            val status = s.optString("status", "OCCUPIED")
                            val customerName = optNullableString(s, "customer_name")
                            val groupLabel = optNullableString(s, "group_label_snapshot")
                            val startedAt = optNullableString(s, "started_at") ?: optNullableString(s, "created_at") ?: nowIso
                            val closedAt = optNullableString(s, "closed_at")
                            val updatedAt = optNullableString(s, "updated_at") ?: nowIso
                            driver.upsert(
                                table = "table_sessions",
                                whereClause = "id = ?",
                                whereArgs = arrayOf(id),
                                insertSql = """
                                    INSERT INTO table_sessions (
                                        id, company_id, table_id, billing_group_id, dining_group_id, waiter_id,
                                        status, customer_name, group_label_snapshot, started_at, closed_at, updated_at
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                """.trimIndent(),
                                insertArgs = arrayOf(id, companyId, tableId, billingGroupId, diningGroupId, waiterId, status, customerName, groupLabel, startedAt, closedAt, updatedAt),
                                updateSql = "UPDATE table_sessions SET status = ?, customer_name = COALESCE(?, customer_name), closed_at = ?, updated_at = ? WHERE id = ?",
                                updateArgs = arrayOf(status, customerName, closedAt, updatedAt, id)
                            )
                        }
                        val items = payload.optJSONArray("items")
                        if (items != null) {
                            for (j in 0 until items.length()) {
                                val it = items.getJSONObject(j)
                                val id = it.getString("id")
                                val sessionId = it.getString("session_id")
                                val productId = it.getString("product_id")
                                val productName = it.optString("product_name", it.optString("product_name_snapshot", "Item"))
                                val qty = it.optInt("quantity", 1)
                                val sentQty = it.optInt("sent_quantity", 0)
                                val cancelledQty = it.optInt("cancelled_quantity", 0)
                                val unitPaise = rupeesToPaise(it, "unit_price_paise", "unit_price")
                                val notes = optNullableString(it, "notes")
                                val updatedAt = optNullableString(it, "updated_at") ?: nowIso
                                driver.upsert(
                                    table = "table_session_items",
                                    whereClause = "id = ?",
                                    whereArgs = arrayOf(id),
                                    insertSql = """
                                        INSERT INTO table_session_items (
                                            id, session_id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, unit_price_paise, notes, updated_at
                                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                                    """.trimIndent(),
                                    insertArgs = arrayOf(id, sessionId, productId, productName, qty, sentQty, cancelledQty, unitPaise, notes, updatedAt),
                                    updateSql = "UPDATE table_session_items SET quantity = ?, sent_quantity = ?, cancelled_quantity = ?, notes = ?, updated_at = ? WHERE id = ?",
                                    updateArgs = arrayOf(qty, sentQty, cancelledQty, notes, updatedAt, id)
                                )
                            }
                        }
                    }
                    "KOT" -> {
                        val k = payload.optJSONObject("kot")
                        if (k != null) {
                            val id = k.getString("id")
                            val sessionId = optNullableString(k, "table_session_id") ?: optNullableString(k, "session_id")
                            val invoiceId = optNullableString(k, "invoice_id")
                            val cashierId = optNullableString(k, "cashier_id") ?: "cloud-cashier"
                            val kotNum = k.optString("kot_number", "KOT-$id")
                            val parcelOrderNumber = optNullableString(k, "parcel_order_number")
                            val isReprint = if (k.optBoolean("is_reprint", false)) 1 else 0
                            val createdAt = optNullableString(k, "created_at") ?: nowIso
                            driver.upsert(
                                table = "kots",
                                whereClause = "id = ?",
                                whereArgs = arrayOf(id),
                                insertSql = """
                                    INSERT INTO kots (
                                        id, company_id, kot_number, cashier_id, invoice_id, table_session_id, is_reprint, parcel_order_number, created_at
                                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                                """.trimIndent(),
                                insertArgs = arrayOf(id, companyId, kotNum, cashierId, invoiceId, sessionId, isReprint, parcelOrderNumber, createdAt),
                                updateSql = null
                            )
                            advanceSequenceHwmFromRef(companyId, gatewaySeries, kotNum = kotNum, parcelRef = parcelOrderNumber)
                        }
                        val kItems = payload.optJSONArray("items")
                        if (kItems != null) {
                            for (j in 0 until kItems.length()) {
                                val ki = kItems.getJSONObject(j)
                                val id = ki.getString("id")
                                val kotId = ki.getString("kot_id")
                                val invItemId = optNullableString(ki, "invoice_item_id")
                                val brandId = ki.optString("brand_id", "unknown-brand")
                                val brandName = ki.optString("brand_name_snapshot", "Default")
                                val nameSnap = ki.optString("item_name_snapshot", ki.optString("product_name", "Item"))
                                val qty = ki.optInt("quantity", 1)
                                val notes = optNullableString(ki, "preparation_notes") ?: optNullableString(ki, "notes")
                                driver.upsert(
                                    table = "kot_items",
                                    whereClause = "id = ?",
                                    whereArgs = arrayOf(id),
                                    insertSql = "INSERT INTO kot_items (id, kot_id, invoice_item_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity, preparation_notes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                                    insertArgs = arrayOf(id, kotId, invItemId, brandId, brandName, nameSnap, qty, notes),
                                    updateSql = null
                                )
                            }
                        }
                    }
                    "INVOICE_BUNDLE" -> {
                        val invArr = JSONArray()
                        payload.optJSONObject("invoice")?.let { inv ->
                            invArr.put(inv)
                            val invNo = optNullableString(inv, "invoice_number")
                            val parcelRef = optNullableString(inv, "parcel_reference") ?: optNullableString(inv, "parcel_order_number")
                            advanceSequenceHwmFromRef(companyId, gatewaySeries, invoiceNumber = invNo, parcelRef = parcelRef)
                            val invId = inv.getString("id")
                            val payStatus = inv.optString("payment_status", "PAID")
                            driver.exec(
                                "UPDATE invoices SET payment_status = ? WHERE id = ?",
                                arrayOf(payStatus, invId)
                            )
                        }
                        val snap = JSONObject().apply {
                            put("invoices", invArr)
                            put("invoiceItems", payload.optJSONArray("items") ?: JSONArray())
                            put("payments", payload.optJSONArray("payments") ?: JSONArray())
                        }
                        upsertCutoverTransactions(companyId, snap, nowIso)
                        val closedIds = payload.optJSONArray("closedSessionIds")
                        if (closedIds != null) {
                            for (j in 0 until closedIds.length()) {
                                val sid = closedIds.optString(j, "").trim()
                                if (sid.isNotBlank()) {
                                    driver.exec(
                                        "UPDATE table_sessions SET status = 'CLOSED', closed_at = COALESCE(closed_at, ?), updated_at = ? WHERE id = ?",
                                        arrayOf(nowIso, nowIso, sid)
                                    )
                                }
                            }
                        }
                        val movs = payload.optJSONArray("stockMovements")
                        if (movs != null) {
                            for (j in 0 until movs.length()) {
                                val m = movs.getJSONObject(j)
                                val itemId = optNullableString(m, "inventory_item_id") ?: continue
                                val locId = optNullableString(m, "location_id") ?: continue
                                val qtyAfter = m.optString("balance_after", "")
                                if (qtyAfter.isNotBlank()) {
                                    val onHandMillis = runCatching { BigDecimal(qtyAfter).multiply(BigDecimal(1000)).toLong() }.getOrNull()
                                    if (onHandMillis != null) {
                                        driver.exec(
                                            "UPDATE stock_balances SET quantity_on_hand_millis = ?, updated_at = ? WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                                            arrayOf(onHandMillis, nowIso, companyId, itemId, locId)
                                        )
                                    }
                                }
                            }
                        }
                    }
                    "STOCK_MOVEMENT" -> {
                        val m = payload.optJSONObject("movement")
                        val balAfter = payload.optString("balanceAfter", "")
                        if (m != null) {
                            val itemId = optNullableString(m, "inventory_item_id")
                            val locId = optNullableString(m, "location_id")
                            val effectiveBal = balAfter.ifBlank { m.optString("balance_after", "") }
                            if (!itemId.isNullOrBlank() && !locId.isNullOrBlank() && effectiveBal.isNotBlank()) {
                                val onHandMillis = runCatching { BigDecimal(effectiveBal).multiply(BigDecimal(1000)).toLong() }.getOrNull()
                                if (onHandMillis != null) {
                                    driver.exec(
                                        "UPDATE stock_balances SET quantity_on_hand_millis = ?, updated_at = ? WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                                        arrayOf(onHandMillis, nowIso, companyId, itemId, locId)
                                    )
                                }
                            }
                        }
                    }
                }
                maxSeq = seq
            }

            driver.exec(
                "UPDATE gateway_state SET last_replica_seq = ?, last_replica_at = ?, updated_at = ? WHERE id = 1",
                arrayOf(maxSeq, nowIso, nowIso)
            )
        }
        return maxSeq
    }

    private fun advanceSequenceHwmFromRef(
        companyId: String,
        gatewaySeries: String,
        invoiceNumber: String? = null,
        parcelRef: String? = null,
        kotNum: String? = null
    ) {
        if (!invoiceNumber.isNullOrBlank() && invoiceNumber.startsWith("INV-")) {
            val parts = invoiceNumber.split("-")
            val dateKey = parts.firstOrNull { it.length == 8 && it.all { c -> c.isDigit() } }
            val seq = parts.lastOrNull()?.toLongOrNull()
            if (dateKey != null && seq != null && seq > 0) {
                driver.upsert(
                    table = "gateway_invoice_sequences",
                    whereClause = "company_id = ? AND gateway_series = ? AND date_key = ?",
                    whereArgs = arrayOf(companyId, gatewaySeries, dateKey),
                    insertSql = "INSERT INTO gateway_invoice_sequences (company_id, gateway_series, date_key, last_seq) VALUES (?, ?, ?, ?)",
                    insertArgs = arrayOf(companyId, gatewaySeries, dateKey, seq),
                    updateSql = "UPDATE gateway_invoice_sequences SET last_seq = MAX(last_seq, ?) WHERE company_id = ? AND gateway_series = ? AND date_key = ?",
                    updateArgs = arrayOf(seq, companyId, gatewaySeries, dateKey)
                )
            }
        }
        if (!parcelRef.isNullOrBlank() && parcelRef.startsWith("PCL-")) {
            val parts = parcelRef.split("-")
            val dateKey = parts.getOrNull(1)?.takeIf { it.length == 8 && it.all { c -> c.isDigit() } }
            val seq = parts.lastOrNull()?.toLongOrNull()
            if (dateKey != null && seq != null && seq > 0) {
                driver.upsert(
                    table = "gateway_daily_sequences",
                    whereClause = "company_id = ? AND seq_type = 'PARCEL' AND date_key = ?",
                    whereArgs = arrayOf(companyId, dateKey),
                    insertSql = "INSERT INTO gateway_daily_sequences (company_id, seq_type, date_key, last_seq) VALUES (?, 'PARCEL', ?, ?)",
                    insertArgs = arrayOf(companyId, dateKey, seq),
                    updateSql = "UPDATE gateway_daily_sequences SET last_seq = MAX(last_seq, ?) WHERE company_id = ? AND seq_type = 'PARCEL' AND date_key = ?",
                    updateArgs = arrayOf(seq, companyId, dateKey)
                )
            }
        }
        if (!kotNum.isNullOrBlank() && (kotNum.startsWith("KOT-P-") || kotNum.startsWith("KOT-D-"))) {
            val seqType = if (kotNum.startsWith("KOT-P-")) "KOT_PARCEL" else "KOT_DINE_IN"
            val parts = kotNum.split("-")
            val dateKey = parts.firstOrNull { it.length == 8 && it.all { c -> c.isDigit() } }
            val seq = parts.lastOrNull()?.toLongOrNull()
            if (dateKey != null && seq != null && seq > 0) {
                driver.upsert(
                    table = "gateway_daily_sequences",
                    whereClause = "company_id = ? AND seq_type = ? AND date_key = ?",
                    whereArgs = arrayOf(companyId, seqType, dateKey),
                    insertSql = "INSERT INTO gateway_daily_sequences (company_id, seq_type, date_key, last_seq) VALUES (?, ?, ?, ?)",
                    insertArgs = arrayOf(companyId, seqType, dateKey, seq),
                    updateSql = "UPDATE gateway_daily_sequences SET last_seq = MAX(last_seq, ?) WHERE company_id = ? AND seq_type = ? AND date_key = ?",
                    updateArgs = arrayOf(seq, companyId, seqType, dateKey)
                )
            }
        }
    }

    private fun upsertMasterCatalog(companyId: String, snapshot: JSONObject, nowIso: String) {
        val brands = snapshot.optJSONArray("brands") ?: JSONArray()
        for (i in 0 until brands.length()) {
            val b = brands.getJSONObject(i)
            val id = b.getString("id")
            val name = b.getString("name")
            val code = b.optString("code", "BR")
            val active = if (b.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "brands",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO brands (id, company_id, name, code, is_active) VALUES (?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, name, code, active),
                updateSql = "UPDATE brands SET name = ?, code = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, code, active, id)
            )
        }

        val cats = snapshot.optJSONArray("categories") ?: JSONArray()
        for (i in 0 until cats.length()) {
            val c = cats.getJSONObject(i)
            val id = c.getString("id")
            val brandId = c.optString("brand_id", if (brands.length() > 0) brands.getJSONObject(0).getString("id") else "default-brand")
            val name = c.getString("name")
            val active = if (c.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "categories",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES (?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, brandId, name, active),
                updateSql = "UPDATE categories SET name = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, active, id)
            )
        }

        val taxes = snapshot.optJSONArray("taxRates") ?: JSONArray()
        for (i in 0 until taxes.length()) {
            val t = taxes.getJSONObject(i)
            val id = t.getString("id")
            val name = t.getString("name")
            val rateBps = if (t.has("rate_bps")) t.getInt("rate_bps")
            else (BigDecimal(t.optString("rate_percentage", "0")).multiply(BigDecimal(100))).toInt()
            val inclusive = if (t.optBoolean("is_inclusive", false)) 1 else 0
            val active = if (t.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "tax_rates",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO tax_rates (id, company_id, name, rate_bps, is_inclusive, is_active) VALUES (?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, name, rateBps, inclusive, active),
                updateSql = "UPDATE tax_rates SET name = ?, rate_bps = ?, is_inclusive = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, rateBps, inclusive, active, id)
            )
        }

        val products = snapshot.optJSONArray("products") ?: JSONArray()
        for (i in 0 until products.length()) {
            val p = products.getJSONObject(i)
            val id = p.getString("id")
            val pricePaise = if (p.has("base_price_paise")) p.getLong("base_price_paise")
            else BigDecimal(p.optString("base_price", p.optString("selling_price", "0"))).multiply(BigDecimal(100)).toLong()
            val brandId = p.optString("brand_id", if (brands.length() > 0) brands.getJSONObject(0).getString("id") else "default-brand")
            val catId = p.optString("category_id", if (cats.length() > 0) cats.getJSONObject(0).getString("id") else "default-cat")
            val taxId = if (p.has("tax_rate_id") && !p.isNull("tax_rate_id")) p.getString("tax_rate_id") else null
            val sku = p.optString("sku", "")
            val name = p.getString("name")
            val kotEligible = if (p.optBoolean("is_kitchen_item", p.optBoolean("is_kot_eligible", true))) 1 else 0
            val active = if (p.optBoolean("is_active", true)) 1 else 0
            val isTaxInclusive: Any? = if (p.has("is_tax_inclusive") && !p.isNull("is_tax_inclusive")) {
                if (p.optBoolean("is_tax_inclusive")) 1 else 0
            } else null
            driver.upsert(
                table = "products",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price_paise, is_kot_eligible, is_tax_inclusive, is_active)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, brandId, catId, taxId, sku, name, pricePaise, kotEligible, isTaxInclusive, active),
                updateSql = """
                    UPDATE products SET
                        name = ?, base_price_paise = ?,
                        tax_rate_id = COALESCE(?, tax_rate_id),
                        is_tax_inclusive = ?,
                        is_active = ?
                    WHERE id = ?
                """.trimIndent(),
                updateArgs = arrayOf(name, pricePaise, taxId, isTaxInclusive, active, id)
            )
        }

        val tables = snapshot.optJSONArray("restaurantTables") ?: snapshot.optJSONArray("tables") ?: JSONArray()
        for (i in 0 until tables.length()) {
            val rt = tables.getJSONObject(i)
            val id = rt.getString("id")
            val tNum = rt.getInt("table_number")
            val name = rt.optString("name", "Table $tNum")
            val bgCount = rt.optInt("billing_group_count", 1)
            val active = if (rt.optBoolean("is_active", true)) 1 else 0
            val qrToken = if (!rt.isNull("qr_token")) rt.optString("qr_token", "").trim().ifBlank { null } else null
            driver.upsert(
                table = "restaurant_tables",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO restaurant_tables (id, company_id, table_number, name, billing_group_count, qr_token, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, tNum, name, bgCount, qrToken, active),
                updateSql = "UPDATE restaurant_tables SET name = ?, billing_group_count = ?, qr_token = COALESCE(?, qr_token), is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, bgCount, qrToken, active, id)
            )
        }

        val bgs = snapshot.optJSONArray("tableBillingGroups") ?: JSONArray()
        for (i in 0 until bgs.length()) {
            val bg = bgs.getJSONObject(i)
            val id = bg.getString("id")
            val tableId = bg.getString("table_id")
            val groupIdx = bg.getInt("group_index")
            val suffix = bg.optString("group_suffix", "")
            val label = bg.getString("display_label")
            val active = if (bg.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "table_billing_groups",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, tableId, groupIdx, suffix, label, active),
                updateSql = "UPDATE table_billing_groups SET display_label = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(label, active, id)
            )
        }

        val printers = snapshot.optJSONArray("printers") ?: JSONArray()
        for (i in 0 until printers.length()) {
            val pr = printers.getJSONObject(i)
            val id = pr.getString("id")
            val code = pr.getString("printer_code")
            val name = pr.getString("printer_name")
            val role = pr.getString("printer_role")
            val connType = pr.optString("connection_type", "TCP_IP")
            val ip = pr.getString("ip_address")
            val port = pr.optInt("port", 9100)
            val active = if (pr.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "printers",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, code, name, role, connType, ip, port, active),
                updateSql = "UPDATE printers SET printer_name = ?, ip_address = ?, port = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, ip, port, active, id)
            )
        }

        val expCats = snapshot.optJSONArray("expenseCategories") ?: JSONArray()
        for (i in 0 until expCats.length()) {
            val ec = expCats.getJSONObject(i)
            val id = ec.getString("id")
            val code = ec.optString("code", "EXP")
            val name = ec.getString("name")
            val expClass = ec.optString("expense_class", "OPERATING")
            val active = if (ec.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "expense_categories",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO expense_categories (id, company_id, code, name, expense_class, is_active) VALUES (?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, code, name, expClass, active),
                updateSql = "UPDATE expense_categories SET name = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, active, id)
            )
        }

        val sups = snapshot.optJSONArray("suppliers") ?: JSONArray()
        for (i in 0 until sups.length()) {
            val s = sups.getJSONObject(i)
            val id = s.getString("id")
            val code = s.optString("code", "SUP")
            val name = s.getString("name")
            val active = if (s.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "suppliers",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO suppliers (id, company_id, code, name, is_active) VALUES (?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, code, name, active),
                updateSql = "UPDATE suppliers SET code = ?, name = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(code, name, active, id)
            )
        }

        val locs = snapshot.optJSONArray("stockLocations") ?: JSONArray()
        for (i in 0 until locs.length()) {
            val loc = locs.getJSONObject(i)
            val id = loc.getString("id")
            val outletId = loc.optString("outlet_id", "")
            val code = loc.optString("code", "LOC")
            val name = loc.getString("name")
            val isDefault = if (loc.optBoolean("is_default", false)) 1 else 0
            val active = if (loc.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "stock_locations",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, outletId, code, name, isDefault, active),
                updateSql = "UPDATE stock_locations SET name = ?, is_default = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, isDefault, active, id)
            )
        }

        val invItems = snapshot.optJSONArray("inventoryItems") ?: JSONArray()
        for (i in 0 until invItems.length()) {
            val ii = invItems.getJSONObject(i)
            val id = ii.getString("id")
            val sku = ii.optString("sku", "INV")
            val name = ii.getString("name")
            val itemType = ii.optString("item_type", "RAW_INGREDIENT")
            val costMicros = if (ii.has("current_cost_micros")) ii.getLong("current_cost_micros")
            else BigDecimal(ii.optString("current_cost", "0")).multiply(BigDecimal(10000)).toLong()
            val minMillis = if (ii.has("minimum_stock_millis")) ii.getLong("minimum_stock_millis")
            else BigDecimal(ii.optString("minimum_stock_level", "0")).multiply(BigDecimal(1000)).toLong()
            val active = if (ii.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "inventory_items",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO inventory_items (id, company_id, sku, name, item_type, current_cost_micros, minimum_stock_millis, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, sku, name, itemType, costMicros, minMillis, active),
                updateSql = "UPDATE inventory_items SET name = ?, current_cost_micros = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(name, costMicros, active, id)
            )
        }

        val recs = snapshot.optJSONArray("productRecipes") ?: snapshot.optJSONArray("recipes") ?: JSONArray()
        for (i in 0 until recs.length()) {
            val r = recs.getJSONObject(i)
            val id = r.getString("id")
            val productId = r.getString("product_id")
            val ver = r.optInt("version", 1)
            val active = if (r.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "product_recipes",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO product_recipes (id, company_id, product_id, version, is_active) VALUES (?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, productId, ver, active),
                updateSql = "UPDATE product_recipes SET is_active = ? WHERE id = ?",
                updateArgs = arrayOf(active, id)
            )
        }

        val rComps = snapshot.optJSONArray("recipeComponents") ?: JSONArray()
        for (i in 0 until rComps.length()) {
            val rc = rComps.getJSONObject(i)
            val id = rc.getString("id")
            val recipeId = rc.getString("recipe_id")
            val invId = rc.getString("inventory_item_id")
            val qtyMillis = if (rc.has("quantity_millis")) rc.getLong("quantity_millis")
            else BigDecimal(rc.optString("quantity_base", "0")).multiply(BigDecimal(1000)).toLong()
            driver.upsert(
                table = "recipe_components",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO recipe_components (id, recipe_id, inventory_item_id, quantity_millis) VALUES (?, ?, ?, ?)",
                insertArgs = arrayOf(id, recipeId, invId, qtyMillis),
                updateSql = "UPDATE recipe_components SET quantity_millis = ? WHERE id = ?",
                updateArgs = arrayOf(qtyMillis, id)
            )
        }

        val uoms = snapshot.optJSONArray("unitsOfMeasurement") ?: JSONArray()
        for (i in 0 until uoms.length()) {
            val u = uoms.getJSONObject(i)
            val id = u.getString("id")
            val code = u.optString("code", "UNIT")
            val name = u.optString("name", code)
            val symbol = if (u.has("symbol") && !u.isNull("symbol")) u.optString("symbol", code) else code
            val category = if (u.has("category") && !u.isNull("category")) u.optString("category", "COUNT") else "COUNT"
            val active = if (u.optBoolean("is_active", true)) 1 else 0
            driver.upsert(
                table = "units_of_measurement",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = "INSERT INTO units_of_measurement (id, company_id, code, name, symbol, category, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, code, name, symbol, category, active),
                updateSql = "UPDATE units_of_measurement SET code = ?, name = ?, symbol = ?, category = ?, is_active = ? WHERE id = ?",
                updateArgs = arrayOf(code, name, symbol, category, active, id)
            )
        }

        val balances = snapshot.optJSONArray("stockBalances") ?: JSONArray()
        for (i in 0 until balances.length()) {
            val sb = balances.getJSONObject(i)
            val id = sb.getString("id")
            val invId = sb.getString("inventory_item_id")
            val locId = sb.getString("location_id")
            val onHandMillis = if (sb.has("quantity_on_hand_millis")) sb.getLong("quantity_on_hand_millis")
            else BigDecimal(sb.optString("quantity_on_hand", "0")).multiply(BigDecimal(1000)).toLong()
            val resMillis = if (sb.has("reserved_quantity_millis")) sb.getLong("reserved_quantity_millis")
            else BigDecimal(sb.optString("reserved_quantity", "0")).multiply(BigDecimal(1000)).toLong()
            val avgCost = if (sb.has("average_cost_micros")) sb.getLong("average_cost_micros")
            else BigDecimal(sb.optString("average_cost", "0")).multiply(BigDecimal(10000)).toLong()
            driver.upsert(
                table = "stock_balances",
                whereClause = "company_id = ? AND inventory_item_id = ? AND location_id = ?",
                whereArgs = arrayOf(companyId, invId, locId),
                insertSql = "INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand_millis, reserved_quantity_millis, average_cost_micros, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                insertArgs = arrayOf(id, companyId, invId, locId, onHandMillis, resMillis, avgCost, nowIso),
                updateSql = null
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
            driver.upsert(
                table = "staff_offline_auth",
                whereClause = "user_id = ?",
                whereArgs = arrayOf(userId),
                insertSql = """
                    INSERT INTO staff_offline_auth (
                        user_id, company_id, outlet_id, username, full_name, role_code,
                        token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(userId, companyId, outletId, username, fullName, roleCode, tokenVersion, pinHash, permsJson, maxOffline, isRevoked, nowIso),
                updateSql = """
                    UPDATE staff_offline_auth SET
                        username = ?, full_name = ?, role_code = ?, token_version = ?,
                        permissions_json = ?, max_offline_until = ?, is_revoked = ?,
                        pin_hash_scoped = CASE WHEN ? != '' THEN ? ELSE pin_hash_scoped END,
                        password_hash = NULL, updated_at = ?
                    WHERE user_id = ?
                """.trimIndent(),
                updateArgs = arrayOf(username, fullName, roleCode, tokenVersion, permsJson, maxOffline, isRevoked, pinHash, pinHash, nowIso, userId)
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
            driver.upsert(
                table = "staff_offline_auth",
                whereClause = "user_id = ?",
                whereArgs = arrayOf(userId),
                insertSql = """
                    INSERT INTO staff_offline_auth (
                        user_id, company_id, outlet_id, username, full_name, role_code,
                        token_version, pin_hash_scoped, password_hash, permissions_json, max_offline_until, is_revoked, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(userId, companyId, outletId, username, fullName, roleCode, tokenVersion, permsJson, defaultExpiry, isRevoked, nowIso),
                updateSql = """
                    UPDATE staff_offline_auth SET
                        username = ?, full_name = ?, role_code = ?, token_version = ?,
                        permissions_json = ?, password_hash = NULL,
                        max_offline_until = ?, is_revoked = ?, updated_at = ?
                    WHERE user_id = ?
                """.trimIndent(),
                updateArgs = arrayOf(username, fullName, roleCode, tokenVersion, permsJson, defaultExpiry, isRevoked, nowIso, userId)
            )
        }
    }

    private fun rupeesToPaise(obj: JSONObject, paiseKey: String, rupeeKey: String): Long {
        if (obj.has(paiseKey) && !obj.isNull(paiseKey)) return obj.getLong(paiseKey)
        val raw = obj.optString(rupeeKey, "0").takeIf { it.isNotBlank() && it != "null" } ?: "0"
        return BigDecimal(raw).multiply(BigDecimal(100)).setScale(0, java.math.RoundingMode.HALF_UP).toLong()
    }

    private fun optNullableString(obj: JSONObject, key: String): String? {
        if (!obj.has(key) || obj.isNull(key)) return null
        return obj.optString(key, "").takeIf { it.isNotBlank() }
    }

    private fun upsertCutoverTransactions(companyId: String, snapshot: JSONObject, nowIso: String) {
        // 1. Open table sessions & items (preserve IDs, statuses, customer names, timestamps)
        val openSessions = snapshot.optJSONArray("openTableSessions") ?: JSONArray()
        for (i in 0 until openSessions.length()) {
            val s = openSessions.getJSONObject(i)
            val id = s.getString("id")
            val tableId = s.getString("table_id")
            val billingGroupId = optNullableString(s, "billing_group_id")
            val diningGroupId = optNullableString(s, "dining_group_id")
            val waiterId = optNullableString(s, "waiter_id") ?: "cloud-waiter"
            val status = s.optString("status", "OCCUPIED")
            val customerName = optNullableString(s, "customer_name")
            val groupLabel = optNullableString(s, "group_label_snapshot")
            val startedAt = optNullableString(s, "started_at") ?: optNullableString(s, "created_at") ?: nowIso
            val closedAt = optNullableString(s, "closed_at")
            val updatedAt = optNullableString(s, "updated_at") ?: nowIso
            driver.upsert(
                table = "table_sessions",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO table_sessions (
                        id, company_id, table_id, billing_group_id, dining_group_id, waiter_id,
                        status, customer_name, group_label_snapshot, started_at, closed_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, tableId, billingGroupId, diningGroupId, waiterId, status, customerName, groupLabel, startedAt, closedAt, updatedAt),
                updateSql = null
            )
        }

        val sessionItems = snapshot.optJSONArray("openTableSessionItems") ?: JSONArray()
        for (i in 0 until sessionItems.length()) {
            val it = sessionItems.getJSONObject(i)
            val id = it.getString("id")
            val sessionId = it.getString("session_id")
            val productId = it.getString("product_id")
            val productName = it.optString("product_name", it.optString("product_name_snapshot", "Item"))
            val qty = it.optInt("quantity", 1)
            val sentQty = it.optInt("sent_quantity", 0)
            val cancelledQty = it.optInt("cancelled_quantity", 0)
            val unitPaise = rupeesToPaise(it, "unit_price_paise", "unit_price")
            val notes = optNullableString(it, "notes")
            val updatedAt = optNullableString(it, "updated_at") ?: nowIso
            driver.upsert(
                table = "table_session_items",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO table_session_items (
                        id, session_id, product_id, product_name, quantity, sent_quantity, cancelled_quantity, unit_price_paise, notes, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, sessionId, productId, productName, qty, sentQty, cancelledQty, unitPaise, notes, updatedAt),
                updateSql = null
            )
        }

        // 2. Historical & pending invoices
        val invoices = snapshot.optJSONArray("invoices") ?: JSONArray()
        for (i in 0 until invoices.length()) {
            val inv = invoices.getJSONObject(i)
            val id = inv.getString("id")
            val invNum = inv.getString("invoice_number")
            val fy = inv.optString("financial_year", "2026-27")
            val counterCode = inv.optString("counter_code", "COUNTER-01")
            val cashierId = optNullableString(inv, "cashier_id") ?: "cloud-cashier"
            val subGross = rupeesToPaise(inv, "subtotal_gross_paise", "subtotal_gross")
            val disc = rupeesToPaise(inv, "total_discount_paise", "total_discount_amount")
            val taxable = rupeesToPaise(inv, "total_taxable_paise", "total_taxable_amount")
            val cgst = rupeesToPaise(inv, "total_cgst_paise", "total_cgst_amount")
            val sgst = rupeesToPaise(inv, "total_sgst_paise", "total_sgst_amount")
            val igst = rupeesToPaise(inv, "total_igst_paise", "total_igst_amount")
            val roundAdj = rupeesToPaise(inv, "rounding_adjustment_paise", "rounding_adjustment")
            val grand = rupeesToPaise(inv, "grand_total_paise", "grand_total")
            val payStatus = inv.optString("payment_status", "PAID")
            val orderType = inv.optString("order_type", "DINE_IN")
            val tableSessionId = optNullableString(inv, "table_session_id")
            val customerName = optNullableString(inv, "customer_name")
            val isConsolidated = if (inv.optBoolean("is_consolidated", false)) 1 else 0
            val createdAt = optNullableString(inv, "created_at") ?: nowIso
            driver.upsert(
                table = "invoices",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO invoices (
                        id, company_id, invoice_number, financial_year, counter_code, cashier_id,
                        subtotal_gross_paise, total_discount_paise, total_taxable_paise, total_cgst_paise,
                        total_sgst_paise, total_igst_paise, rounding_adjustment_paise, grand_total_paise,
                        payment_status, order_type, table_session_id, customer_name, is_consolidated, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(
                    id, companyId, invNum, fy, counterCode, cashierId,
                    subGross, disc, taxable, cgst, sgst, igst, roundAdj, grand,
                    payStatus, orderType, tableSessionId, customerName, isConsolidated, createdAt
                ),
                updateSql = null
            )
        }

        // 3. Invoice items
        val invItems = snapshot.optJSONArray("invoiceItems") ?: JSONArray()
        for (i in 0 until invItems.length()) {
            val ii = invItems.getJSONObject(i)
            val id = ii.getString("id")
            val invoiceId = ii.getString("invoice_id")
            val productId = ii.optString("product_id", "unknown-product")
            val brandId = ii.optString("brand_id", "unknown-brand")
            val nameSnap = ii.optString("item_name_snapshot", "Item")
            val qty = ii.optInt("quantity", 1)
            val unitPaise = rupeesToPaise(ii, "unit_price_paise", "unit_price")
            val taxable = rupeesToPaise(ii, "taxable_paise", "taxable_value")
            val cgst = rupeesToPaise(ii, "cgst_paise", "cgst_amount")
            val sgst = rupeesToPaise(ii, "sgst_paise", "sgst_amount")
            val igst = rupeesToPaise(ii, "igst_paise", "igst_amount")
            val total = rupeesToPaise(ii, "total_paise", "line_total")
            driver.upsert(
                table = "invoice_items",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO invoice_items (
                        id, company_id, invoice_id, product_id, brand_id, item_name_snapshot,
                        quantity, unit_price_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, total_paise
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, invoiceId, productId, brandId, nameSnap, qty, unitPaise, taxable, cgst, sgst, igst, total),
                updateSql = null
            )
        }

        // 4. Payments (normalize PG COMPLETED -> SUCCESS, never generate outbox or duplicate payments)
        val payments = snapshot.optJSONArray("payments") ?: JSONArray()
        for (i in 0 until payments.length()) {
            val p = payments.getJSONObject(i)
            val id = p.getString("id")
            val invoiceId = p.getString("invoice_id")
            val method = p.optString("payment_method", "CASH")
            val amtPaise = rupeesToPaise(p, "amount_paise", "amount")
            val tenderedPaise = if (p.has("tendered_amount_paise") || (p.has("tendered_amount") && !p.isNull("tendered_amount"))) {
                rupeesToPaise(p, "tendered_amount_paise", "tendered_amount")
            } else amtPaise
            val changePaise = rupeesToPaise(p, "change_returned_paise", "change_returned")
            val rawStatus = p.optString("status", "SUCCESS").uppercase()
            val status = if (rawStatus == "COMPLETED") "SUCCESS" else rawStatus
            val createdAt = optNullableString(p, "created_at") ?: nowIso
            driver.upsert(
                table = "payments",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO payments (
                        id, company_id, invoice_id, payment_method, amount_paise, tendered_amount_paise, change_returned_paise, status, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, invoiceId, method, amtPaise, tenderedPaise, changePaise, status, createdAt),
                updateSql = null
            )
        }

        // 5. Refund vouchers
        val refunds = snapshot.optJSONArray("refundVouchers") ?: JSONArray()
        for (i in 0 until refunds.length()) {
            val rv = refunds.getJSONObject(i)
            val id = rv.getString("id")
            val invoiceId = rv.getString("invoice_id")
            val voucherNum = rv.optString("voucher_number", "RV-$id")
            val amtPaise = rupeesToPaise(rv, "refund_amount_paise", "amount")
            val method = rv.optString("refund_method", "CASH")
            val reason = rv.optString("reason", "Cloud refund")
            val refundedBy = optNullableString(rv, "refunded_by") ?: optNullableString(rv, "created_by") ?: "cloud-admin"
            val createdAt = optNullableString(rv, "created_at") ?: nowIso
            driver.upsert(
                table = "refund_vouchers",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO refund_vouchers (
                        id, company_id, invoice_id, voucher_number, refund_amount_paise, refund_method, reason, refunded_by, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, invoiceId, voucherNum, amtPaise, method, reason, refundedBy, createdAt),
                updateSql = null
            )
        }

        // 6. KOTs & KOT items (no print_jobs enqueued!)
        val kots = snapshot.optJSONArray("kots") ?: JSONArray()
        for (i in 0 until kots.length()) {
            val k = kots.getJSONObject(i)
            val id = k.getString("id")
            val kotNum = k.getString("kot_number")
            val cashierId = optNullableString(k, "cashier_id") ?: optNullableString(k, "waiter_id") ?: "cloud-staff"
            val invoiceId = optNullableString(k, "invoice_id")
            val tableSessionId = optNullableString(k, "table_session_id")
            val isReprint = if (k.optBoolean("is_reprint", false)) 1 else 0
            val reprintOf = optNullableString(k, "reprint_of_kot_id")
            val createdAt = optNullableString(k, "created_at") ?: nowIso
            driver.upsert(
                table = "kots",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO kots (
                        id, company_id, kot_number, cashier_id, invoice_id, table_session_id, is_reprint, reprint_of_kot_id, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, kotNum, cashierId, invoiceId, tableSessionId, isReprint, reprintOf, createdAt),
                updateSql = null
            )
        }

        val kotItems = snapshot.optJSONArray("kotItems") ?: JSONArray()
        for (i in 0 until kotItems.length()) {
            val ki = kotItems.getJSONObject(i)
            val id = ki.getString("id")
            val kotId = ki.getString("kot_id")
            val invItemId = optNullableString(ki, "invoice_item_id")
            val brandId = ki.optString("brand_id", "unknown-brand")
            val brandName = ki.optString("brand_name_snapshot", "8it Cafe")
            val nameSnap = ki.optString("item_name_snapshot", "Item")
            val qty = ki.optInt("quantity", 1)
            val notes = optNullableString(ki, "preparation_notes")
            driver.upsert(
                table = "kot_items",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO kot_items (id, kot_id, invoice_item_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity, preparation_notes)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, kotId, invItemId, brandId, brandName, nameSnap, qty, notes),
                updateSql = null
            )
        }

        // 7. Active cashier shifts
        val shifts = snapshot.optJSONArray("cashierShifts") ?: JSONArray()
        for (i in 0 until shifts.length()) {
            val sh = shifts.getJSONObject(i)
            val id = sh.getString("id")
            val cashierId = sh.getString("cashier_id")
            val openingFloat = rupeesToPaise(sh, "opening_float_paise", "opening_float")
            val expectedCash = rupeesToPaise(sh, "expected_cash_paise", "expected_cash")
            val actualCash = if (sh.has("actual_cash_paise") || (sh.has("actual_cash") && !sh.isNull("actual_cash"))) {
                rupeesToPaise(sh, "actual_cash_paise", "actual_cash")
            } else null
            val variance = if (sh.has("variance_paise") || (sh.has("variance") && !sh.isNull("variance"))) {
                rupeesToPaise(sh, "variance_paise", "variance")
            } else null
            val status = sh.optString("status", "OPEN")
            val openedAt = optNullableString(sh, "opened_at") ?: nowIso
            val closedAt = optNullableString(sh, "closed_at")
            driver.upsert(
                table = "cashier_shifts",
                whereClause = "id = ?",
                whereArgs = arrayOf(id),
                insertSql = """
                    INSERT INTO cashier_shifts (
                        id, company_id, cashier_id, opening_float_paise, expected_cash_paise, actual_cash_paise, variance_paise, status, opened_at, closed_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """.trimIndent(),
                insertArgs = arrayOf(id, companyId, cashierId, openingFloat, expectedCash, actualCash, variance, status, openedAt, closedAt),
                updateSql = null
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
