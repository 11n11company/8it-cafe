package com.eightitcafe.printagent.gateway

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant
import java.util.Base64

data class SyncCycleResult(
    val cloudReachable: Boolean,
    val pushedCount: Int = 0,
    val acknowledgedCount: Int = 0,
    val attachmentsUploaded: Int = 0,
    val replicaAppliedCount: Int = 0,
    val lastReplicaSeq: Long = 0L,
    val configVersion: Long = 0L,
    val authorityMode: String = "",
    val failoverLeaseActive: Boolean = false,
    val hadWork: Boolean = false,
    val conflictError: String? = null,
    val transientError: String? = null
)

/**
 * Persistent Android-to-Railway outbox uploader, attachment uploader, heartbeat,
 * and configuration pull coordinator. Never blocks local billing.
 */
class AndroidSyncWorker(
    private val driver: GatewaySqlDriver,
    private val cloudClient: AndroidCloudSyncClient,
    private val onConfigUpdated: (suspend (newVersion: Long) -> Unit)? = null
) {
    companion object {
        @Volatile var lastUncertainHeartbeatSentMs: Long = 0L
        @Volatile var lastKnownFailoverLeaseSeconds: Long = 180L
        @Volatile var lastKnownFailoverLeaseEnabled: Boolean = false
    }

    private val importer = CloudBootstrapImporter(driver)

    suspend fun syncOnce(creds: GatewayCloudCredentials): SyncCycleResult {
        val gwRow = driver.query("SELECT authority_mode, authority_generation, config_version, last_replica_seq, failover_lease_enabled, manual_local_mode FROM gateway_state WHERE id = 1").firstOrNull()
            ?: return SyncCycleResult(cloudReachable = true, transientError = "GATEWAY_NOT_PROVISIONED")

        var localAuthorityMode = (gwRow["authority_mode"] as? String) ?: "PROVISIONING"
        val manualLocalMode = ((gwRow["manual_local_mode"] as? Number)?.toInt() ?: 0) != 0
        val authorityGeneration = (gwRow["authority_generation"] as Number).toLong()
        var configVersion = (gwRow["config_version"] as Number).toLong()
        var lastReplicaSeq = (gwRow["last_replica_seq"] as? Number)?.toLong() ?: 0L
        var failoverLeaseActive = ((gwRow["failover_lease_enabled"] as? Number)?.toInt() ?: 0) != 0

        val hbStartedMs = System.currentTimeMillis()
        val heartbeatData = try {
            val hb = cloudClient.heartbeat(creds)
            lastUncertainHeartbeatSentMs = 0L
            hb
        } catch (e: CloudSyncHttpException) {
            lastUncertainHeartbeatSentMs = 0L
            if (e.statusCode in setOf(401, 403, 409)) {
                return SyncCycleResult(cloudReachable = true, conflictError = "${e.errorCode}: ${e.message}")
            }
            return SyncCycleResult(cloudReachable = e.statusCode < 500, transientError = e.message)
        } catch (e: Exception) {
            if (lastUncertainHeartbeatSentMs == 0L) {
                lastUncertainHeartbeatSentMs = hbStartedMs
            }
            return SyncCycleResult(cloudReachable = false, transientError = e.message)
        }

        // Persist clock offset & cloud writer lease metadata from heartbeat
        try {
            if (heartbeatData.has("failoverLeaseSeconds")) {
                lastKnownFailoverLeaseSeconds = heartbeatData.optLong("failoverLeaseSeconds", 180L).coerceIn(20L, 900L)
            }
            val serverTimeStr = heartbeatData.optString("serverTime", "").trim()
            val clockOffsetMs = if (serverTimeStr.isNotBlank()) {
                runCatching { Instant.parse(serverTimeStr).toEpochMilli() - System.currentTimeMillis() }.getOrDefault(0L)
            } else 0L
            val hasLeaseFlag = heartbeatData.has("failoverLeaseEnabled")
            val leaseFlagInt = if (heartbeatData.optBoolean("failoverLeaseEnabled", failoverLeaseActive)) 1 else 0
            if (hasLeaseFlag) failoverLeaseActive = leaseFlagInt == 1
            lastKnownFailoverLeaseEnabled = failoverLeaseActive
            val leaseUntil = if (heartbeatData.has("cloudWriterLeaseUntil") && !heartbeatData.isNull("cloudWriterLeaseUntil")) {
                heartbeatData.optString("cloudWriterLeaseUntil", "").ifBlank { null }
            } else null
            driver.exec(
                """
                UPDATE gateway_state SET
                    clock_offset_ms = ?,
                    failover_lease_enabled = CASE WHEN ? = 1 THEN ? ELSE failover_lease_enabled END,
                    cloud_writer_lease_until = COALESCE(?, cloud_writer_lease_until),
                    updated_at = ?
                WHERE id = 1
                """.trimIndent(),
                arrayOf(clockOffsetMs, if (hasLeaseFlag) 1 else 0, leaseFlagInt, leaseUntil, Instant.now().toString())
            )
        } catch (_: Exception) {}

        var pushedCount = 0
        var ackedCount = 0
        var attachmentsUploaded = 0

        repairMalformedInvoiceOutboxOps(creds.companyId)

        // 1. Upload pending outbox operations in strict operation_seq order
        while (true) {
            val pending = driver.query(
                """
                SELECT * FROM sync_outbox
                WHERE company_id = ? AND status IN ('PENDING','RETRY_REQUIRED')
                ORDER BY operation_seq ASC
                LIMIT 25
                """.trimIndent(),
                arrayOf(creds.companyId)
            )
            if (pending.isEmpty()) break

            val opsArray = JSONArray()
            for (row in pending) {
                val payloadObj = JSONObject(row["payload_json"] as String)
                opsArray.put(JSONObject().apply {
                    put("operationId", row["operation_id"])
                    put("operationSeq", (row["operation_seq"] as Number).toLong())
                    put("transactionGroupId", row["aggregate_id"])
                    put("aggregateType", row["aggregate_type"])
                    put("aggregateId", row["aggregate_id"])
                    put("operationType", row["operation_type"])
                    put("payloadSchemaVersion", 1)
                    put("payloadSha256", row["payload_sha256"])
                    put("payload", payloadObj)
                })
            }

            pushedCount += pending.size
            try {
                val pushResp = cloudClient.pushOutboxBatch(creds, authorityGeneration, opsArray)
                val results = pushResp.optJSONArray("results") ?: JSONArray()
                val ackSeq = pushResp.optLong("acknowledgedSeq", 0L)
                val nowIso = Instant.now().toString()

                driver.inImmediateTransaction {
                    for (i in 0 until results.length()) {
                        val r = results.getJSONObject(i)
                        val opId = r.getString("operationId")
                        val st = r.optString("status", "APPLIED")
                        if (st == "APPLIED" || st == "DUPLICATE_IGNORED") {
                            driver.exec(
                                "UPDATE sync_outbox SET status = 'ACKNOWLEDGED', last_error = NULL WHERE operation_id = ?",
                                arrayOf(opId)
                            )
                            ackedCount++
                        } else {
                            driver.exec(
                                "UPDATE sync_outbox SET status = 'CONFLICT', last_error = ? WHERE operation_id = ?",
                                arrayOf(st, opId)
                            )
                        }
                    }
                    if (ackSeq > 0L) {
                        driver.upsert(
                            table = "sync_checkpoints",
                            whereClause = "gateway_id = ?",
                            whereArgs = arrayOf(creds.gatewayId),
                            insertSql = "INSERT INTO sync_checkpoints (gateway_id, last_acknowledged_seq, updated_at) VALUES (?, ?, ?)",
                            insertArgs = arrayOf(creds.gatewayId, ackSeq, nowIso),
                            updateSql = "UPDATE sync_checkpoints SET last_acknowledged_seq = MAX(last_acknowledged_seq, ?), updated_at = ? WHERE gateway_id = ?",
                            updateArgs = arrayOf(ackSeq, nowIso, creds.gatewayId)
                        )
                    }
                    driver.exec("UPDATE gateway_state SET last_sync_at = ?, updated_at = ? WHERE id = 1", arrayOf(nowIso, nowIso))
                }
                if (pending.size < 25) break
            } catch (e: CloudSyncHttpException) {
                val isPermanentValidation = e.statusCode in setOf(400, 413, 422) ||
                    e.errorCode in setOf("INVALID_PAYLOAD", "UNSUPPORTED_OPERATION_TYPE", "UNSUPPORTED_PROTOCOL_VERSION")
                val isConflict = e.statusCode in setOf(401, 403, 409) ||
                    e.errorCode in setOf("STALE_AUTHORITY_GENERATION", "AUTHORITY_REVOKED", "GATEWAY_REVOKED", "PAYLOAD_CONFLICT")
                val nextStatus = when {
                    isConflict -> "CONFLICT"
                    isPermanentValidation -> "VALIDATION_FAILED"
                    else -> "RETRY_REQUIRED"
                }
                driver.inImmediateTransaction {
                    for (row in pending) {
                        driver.exec(
                            "UPDATE sync_outbox SET status = ?, attempt_count = attempt_count + 1, last_error = ? WHERE operation_id = ?",
                            arrayOf(nextStatus, "${e.errorCode}: ${e.message}", row["operation_id"])
                        )
                    }
                }
                val isFatal = isConflict || isPermanentValidation
                return SyncCycleResult(
                    cloudReachable = true,
                    pushedCount = pushedCount,
                    acknowledgedCount = ackedCount,
                    configVersion = configVersion,
                    conflictError = if (isFatal) "${e.errorCode}: ${e.message}" else null,
                    transientError = if (!isFatal) "${e.errorCode}: ${e.message}" else null
                )
            } catch (e: Exception) {
                driver.inImmediateTransaction {
                    for (row in pending) {
                        driver.exec(
                            "UPDATE sync_outbox SET status = 'RETRY_REQUIRED', attempt_count = attempt_count + 1, last_error = ? WHERE operation_id = ?",
                            arrayOf(e.message ?: "Network interruption", row["operation_id"])
                        )
                    }
                }
                return SyncCycleResult(
                    cloudReachable = false,
                    pushedCount = pushedCount,
                    acknowledgedCount = ackedCount,
                    configVersion = configVersion,
                    transientError = e.message
                )
            }
        }

        // 2. Upload pending private expense attachments
        val pendingAtts = driver.query(
            """
            SELECT * FROM expense_attachment_sync_queue
            WHERE company_id = ? AND upload_status IN ('PENDING','RETRY_REQUIRED')
            ORDER BY created_at ASC LIMIT 10
            """.trimIndent(),
            arrayOf(creds.companyId)
        )
        for (att in pendingAtts) {
            val attId = att["id"] as String
            val expId = att["expense_id"] as String
            val filePath = att["local_file_path"] as String
            val sha = att["file_sha256"] as String
            val mime = att["mime_type"] as String
            val sizeBytes = (att["file_size_bytes"] as Number).toLong()
            val file = File(filePath)
            if (!file.exists()) {
                driver.exec(
                    "UPDATE expense_attachment_sync_queue SET upload_status = 'FAILED', last_error = 'LOCAL_FILE_MISSING' WHERE id = ?",
                    arrayOf(attId)
                )
                continue
            }
            try {
                val b64 = Base64.getEncoder().encodeToString(file.readBytes())
                cloudClient.uploadAttachment(creds, expId, sha, mime, sizeBytes, "${attId}_${file.name}", file.name, b64)
                driver.exec(
                    "UPDATE expense_attachment_sync_queue SET upload_status = 'UPLOADED', last_error = NULL WHERE id = ?",
                    arrayOf(attId)
                )
                attachmentsUploaded++
            } catch (e: Exception) {
                driver.exec(
                    "UPDATE expense_attachment_sync_queue SET upload_status = 'RETRY_REQUIRED', attempt_count = attempt_count + 1, last_error = ? WHERE id = ?",
                    arrayOf(e.message ?: "Attachment upload error", attId)
                )
            }
        }

        // 3. Pull cloud configuration & authority updates only when heartbeat indicates version/authority change
        var configChanged = false
        val remoteConfigVersion = if (heartbeatData.has("latestConfigVersion")) heartbeatData.optLong("latestConfigVersion", -1L) else -1L
        val remoteAuthorityMode = heartbeatData.optString("authorityMode", "").ifBlank { null }
        val remoteAuthorityGen = if (heartbeatData.has("authorityGeneration")) heartbeatData.optLong("authorityGeneration", authorityGeneration) else authorityGeneration
        val shouldPullConfig = remoteConfigVersion < 0L ||
            remoteConfigVersion > configVersion ||
            (remoteAuthorityMode != null && remoteAuthorityMode != localAuthorityMode) ||
            remoteAuthorityGen != authorityGeneration
        if (shouldPullConfig) {
            try {
                val pullData = cloudClient.pullConfigUpdates(creds, configVersion)
                importer.applyAuthoritySync(creds.gatewayId, creds.companyId, creds.outletId, pullData)
                if (!pullData.optBoolean("upToDate", true)) {
                    val newVer = importer.applyConfigPull(creds.companyId, creds.outletId, pullData)
                    configVersion = newVer
                    configChanged = true
                    onConfigUpdated?.invoke(newVer)
                }
            } catch (_: Exception) {
                // Config pull failure never invalidates synced transactions
            }
        }

        // 4. Execute queued remote Cloud Admin commands only when pendingAdminCommandCount > 0 (or legacy server omits field)
        var executedCommandCount = 0
        val pendingCmdHint = if (heartbeatData.has("pendingAdminCommandCount")) heartbeatData.optInt("pendingAdminCommandCount", -1) else -1
        if (pendingCmdHint != 0) {
            try {
                val cmds = cloudClient.fetchPendingAdminCommands(creds)
                if (cmds.length() > 0) {
                    executedCommandCount = cmds.length()
                val seqAlloc = GatewaySequenceAllocator(driver)
                val billingEngine = AndroidBillingEngine(driver, seqAlloc)
                val inventoryEngine = AndroidInventoryEngine(driver)
                val supplierEngine = AndroidSupplierAndExpenseEngine(driver, inventoryEngine)
                val tableEngine = AndroidTableAndKotEngine(driver, billingEngine, inventoryEngine)
                val defaultLoc = driver.query("SELECT id FROM stock_locations WHERE company_id = ? AND is_active = 1 LIMIT 1", arrayOf(creds.companyId))
                    .firstOrNull()?.get("id")?.toString() ?: ""

                for (i in 0 until cmds.length()) {
                    val cmd = cmds.getJSONObject(i)
                    val cmdId = cmd.getString("id")
                    val cmdType = cmd.optString("command_type", "")
                    val aggId = cmd.optString("aggregate_id", "")
                    val reqBy = cmd.optString("requested_by", creds.gatewayId).ifBlank { creds.gatewayId }
                    val reqRole = cmd.optString("requested_role", "ADMIN").uppercase()
                    val payloadObj = cmd.optJSONObject("payload_json") ?: JSONObject()

                    // Deduplicate: if already executed/rejected locally (e.g. lost ack or crash), re-ack without re-executing
                    val prev = driver.query(
                        "SELECT status, result_json, error_message FROM executed_admin_commands WHERE command_id = ?",
                        arrayOf(cmdId)
                    )
                    if (prev.isNotEmpty()) {
                        val p = prev[0]
                        val prevRes = (p["result_json"] as? String)?.let { runCatching { JSONObject(it) }.getOrNull() }
                        cloudClient.ackAdminCommand(
                            creds, cmdId, p["status"].toString(), prevRes, p["error_message"] as? String
                        )
                        continue
                    }

                    // Validate role, expiration, and authority generation
                    val expiresAtStr = cmd.optString("expires_at", "")
                    val isExpired = expiresAtStr.isNotBlank() && runCatching {
                        Instant.parse(expiresAtStr).isBefore(Instant.now())
                    }.getOrDefault(false)
                    val cmdAuthGen = cmd.optLong("authority_generation", 1L)
                    val localAuthGen = ((driver.query("SELECT authority_generation FROM gateway_state WHERE id = 1").firstOrNull()?.get("authority_generation") as? Number)?.toLong()) ?: 1L
                    val staffRow = driver.query(
                        "SELECT is_revoked, username, full_name FROM staff_offline_auth WHERE user_id = ? AND company_id = ?",
                        arrayOf(reqBy, creds.companyId)
                    ).firstOrNull()
                    val isUserRevoked = staffRow != null && ((staffRow["is_revoked"] as? Number)?.toInt() ?: 0) != 0

                    val cmdUser = GatewayAuthUser(
                        userId = reqBy,
                        companyId = creds.companyId,
                        outletId = creds.outletId,
                        username = (staffRow?.get("username") as? String)?.ifBlank { null } ?: "cloud_staff",
                        fullName = (staffRow?.get("full_name") as? String)?.ifBlank { null } ?: "Cloud Staff",
                        roleCode = reqRole,
                        tokenVersion = 1,
                        permissions = if (reqRole in setOf("ADMIN", "STORE_MANAGER")) listOf("*") else listOf("table:order", "orders:cancel_dine_in", "orders:cancel_items")
                    )

                    val waiterCommands = setOf(
                        "WAITER_OPEN_TABLE",
                        "WAITER_UPDATE_ITEMS",
                        "WAITER_REMOVE_ITEM",
                        "WAITER_UPDATE_CUSTOMER_NAME",
                        "WAITER_SEND_KOT",
                        "WAITER_REQUEST_BILL",
                        "WAITER_RELEASE_SESSION",
                        "WAITER_CANCEL_SESSION",
                        "REOPEN_SESSION",
                        "WAITER_APPROVE_QR_ORDER",
                        "WAITER_REVISE_QR_ORDER",
                        "WAITER_REJECT_QR_ORDER",
                        "WAITER_ACK_SERVICE_CALL",
                        "WAITER_RESOLVE_SERVICE_CALL"
                    )
                    val isAllowedForRole = if (cmdType in waiterCommands) {
                        reqRole in setOf("WAITER", "CASHIER", "ADMIN", "STORE_MANAGER")
                    } else {
                        reqRole in setOf("ADMIN", "STORE_MANAGER")
                    }

                    var finalStatus = "EXECUTED"
                    var finalRes: JSONObject? = null
                    var finalErr: String? = null

                    if (!isAllowedForRole) {
                        finalStatus = "REJECTED"
                        finalErr = "Unauthorized role ($reqRole) for remote command $cmdType"
                    } else if (isUserRevoked) {
                        finalStatus = "REJECTED"
                        finalErr = "Requesting user has been revoked or deactivated"
                    } else if (isExpired) {
                        finalStatus = "REJECTED"
                        finalErr = "Command expired before gateway execution"
                    } else if (cmdAuthGen != localAuthGen) {
                        finalStatus = "REJECTED"
                        finalErr = "Authority generation mismatch (cmd=$cmdAuthGen, local=$localAuthGen)"
                    } else {
                        try {
                            finalRes = when (cmdType) {
                                    "DELETE_INVOICE" -> billingEngine.deleteEligibleInvoice(
                                        creds.companyId, reqBy, aggId, payloadObj.optString("reason", ""), adminCommandId = cmdId
                                    )
                                    "REFUND_INVOICE" -> billingEngine.refundInvoice(
                                        cmdUser,
                                        aggId,
                                        payloadObj.optLong("amountPaise", (payloadObj.optDouble("amount", 0.0) * 100.0).toLong()),
                                        payloadObj.optString("refundMethod", "CASH"),
                                        payloadObj.optString("reason", "Cloud Admin refund"),
                                        adminCommandId = cmdId
                                    )
                                    "INVENTORY_ADJUSTMENT" -> driver.inImmediateTransaction {
                                        val locId = payloadObj.optString("locationId", "").ifBlank { defaultLoc }
                                        val adjType = payloadObj.optString("adjustmentType", "ADJUSTMENT")
                                        val itemsArr = payloadObj.optJSONArray("items") ?: JSONArray()
                                        val arrRes = JSONArray()
                                        for (j in 0 until itemsArr.length()) {
                                            val it = itemsArr.getJSONObject(j)
                                            val rawQty = it.optDouble("quantity", 0.0)
                                            val signedQty = if (adjType == "WASTAGE" || adjType == "DECREASE") -kotlin.math.abs(rawQty) else rawQty
                                            arrRes.put(inventoryEngine.recordStockMovement(
                                                user = cmdUser,
                                                inventoryItemId = it.getString("inventoryItemId"),
                                                locationId = locId,
                                                movementType = adjType,
                                                deltaMillis = (signedQty * 1000.0).toLong(),
                                                unitCostMicros = (it.optDouble("unitCost", 0.0) * 1000000.0).toLong()
                                            ))
                                        }
                                        val out = JSONObject().put("items", arrRes)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "INVENTORY_OPENING_STOCK" -> driver.inImmediateTransaction {
                                        val locId = payloadObj.optString("locationId", "").ifBlank { defaultLoc }
                                        val itemsArr = payloadObj.optJSONArray("items") ?: JSONArray()
                                        val arrRes = JSONArray()
                                        for (j in 0 until itemsArr.length()) {
                                            val it = itemsArr.getJSONObject(j)
                                            val itemId = it.getString("inventoryItemId")
                                            val existingOpening = ((driver.query(
                                                "SELECT COUNT(*) AS c FROM stock_movements WHERE company_id = ? AND inventory_item_id = ? AND location_id = ? AND movement_type = 'OPENING_STOCK'",
                                                arrayOf(creds.companyId, itemId, locId)
                                            ).firstOrNull()?.get("c") as? Number)?.toLong()) ?: 0L
                                            if (existingOpening > 0L) {
                                                throw GatewaySecurityException("OPENING_STOCK_ALREADY_INITIALIZED", 409, "Opening stock has already been initialized for item $itemId.")
                                            }
                                            val qty = it.optDouble("quantity", 0.0)
                                            arrRes.put(inventoryEngine.recordStockMovement(
                                                user = cmdUser,
                                                inventoryItemId = itemId,
                                                locationId = locId,
                                                movementType = "OPENING_STOCK",
                                                deltaMillis = (qty * 1000.0).toLong(),
                                                unitCostMicros = (it.optDouble("unitCost", 0.0) * 1000000.0).toLong()
                                            ))
                                        }
                                        val out = JSONObject().put("items", arrRes)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "INVENTORY_PURCHASE" -> {
                                        val locId = payloadObj.optString("locationId", "").ifBlank { defaultLoc }
                                        val supId = payloadObj.optString("supplierId", "").ifBlank { "DIRECT" }
                                        val itemsArr = payloadObj.optJSONArray("items") ?: JSONArray()
                                        val lines = (0 until itemsArr.length()).map { j ->
                                            val o = itemsArr.getJSONObject(j)
                                            val qtyMillis = (o.optDouble("quantity", 0.0) * 1000.0).toLong()
                                            val costMicros = (o.optDouble("unitCost", 0.0) * 1000000.0).toLong()
                                            PurchaseLineInput(o.getString("inventoryItemId"), qtyMillis, qtyMillis, costMicros)
                                        }
                                        supplierEngine.createAndReceivePurchase(
                                            user = cmdUser,
                                            supplierId = supId,
                                            locationId = locId,
                                            lines = lines,
                                            receiveNow = payloadObj.optString("status", "RECEIVED") == "RECEIVED",
                                            adminCommandId = cmdId
                                        )
                                    }
                                    "INVENTORY_RECEIVE_PURCHASE" -> supplierEngine.receivePurchaseOrder(cmdUser, aggId, adminCommandId = cmdId)
                                    "REVIEW_STOCK_COUNT" -> driver.inImmediateTransaction {
                                        val decision = payloadObj.optString("decision", "APPROVED").uppercase()
                                        val locId = payloadObj.optString("locationId", "").ifBlank { defaultLoc }
                                        val adjArr = JSONArray()
                                        if (decision == "APPROVED") {
                                            val lines = payloadObj.optJSONArray("lines") ?: JSONArray()
                                            for (j in 0 until lines.length()) {
                                                val ln = lines.getJSONObject(j)
                                                val itemId = ln.getString("inventoryItemId")
                                                val actualMillis = (ln.getDouble("countedQuantity") * 1000.0).toLong()
                                                val curMillis = ((driver.query(
                                                    "SELECT COALESCE(quantity_on_hand_millis, 0) AS q FROM stock_balances WHERE company_id = ? AND inventory_item_id = ? AND location_id = ?",
                                                    arrayOf(creds.companyId, itemId, locId)
                                                ).firstOrNull()?.get("q") as? Number)?.toLong()) ?: 0L
                                                val diffMillis = actualMillis - curMillis
                                                if (diffMillis != 0L) {
                                                    adjArr.put(inventoryEngine.recordStockMovement(
                                                        user = cmdUser,
                                                        inventoryItemId = itemId,
                                                        locationId = locId,
                                                        movementType = "CYCLE_COUNT",
                                                        deltaMillis = diffMillis,
                                                        unitCostMicros = 0L
                                                    ))
                                                }
                                            }
                                        }
                                        val out = JSONObject().apply {
                                            put("sessionId", aggId)
                                            put("decision", decision)
                                            put("adjustments", adjArr)
                                        }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "CREATE_EXPENSE" -> supplierEngine.createExpense(
                                        user = cmdUser,
                                        categoryId = payloadObj.getString("categoryId"),
                                        description = payloadObj.optString("description", "Cloud Admin expense"),
                                        amountPaise = payloadObj.optLong("amountPaise", (payloadObj.optDouble("amount", 0.0) * 100.0).toLong()),
                                        paidAmountPaise = payloadObj.optLong("paidAmountPaise", (payloadObj.optDouble("paidAmount", 0.0) * 100.0).toLong()),
                                        paymentMethod = payloadObj.optString("paymentMethod", "CASH"),
                                        paymentSource = payloadObj.optString("paymentSource", "POS_CASH_DRAWER"),
                                        requiresApproval = payloadObj.optBoolean("requiresApproval", false),
                                        adminCommandId = cmdId
                                    )
                                    "REVIEW_EXPENSE" -> supplierEngine.reviewExpense(
                                        cmdUser, aggId, payloadObj.optString("decision", "APPROVED"), adminCommandId = cmdId
                                    )
                                    "REOPEN_SESSION" -> tableEngine.reopenSession(cmdUser, aggId, adminCommandId = cmdId)
                                    "CANCEL_EMPTY_SESSION" -> tableEngine.cancelSession(
                                        cmdUser, aggId, payloadObj.optString("reason", "Cloud Admin cancel"), adminCommandId = cmdId
                                    )
                                    "WAITER_OPEN_TABLE" -> {
                                        val bgId = if (payloadObj.has("billingGroupId") && !payloadObj.isNull("billingGroupId")) {
                                            payloadObj.optString("billingGroupId", "").takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }
                                        } else null
                                        val custName = if (payloadObj.has("customerName") && !payloadObj.isNull("customerName")) {
                                            payloadObj.optString("customerName", "").takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }
                                        } else null
                                        val out = tableEngine.openTableSession(cmdUser, aggId, bgId, custName)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_UPDATE_ITEMS" -> {
                                        val itemsArr = payloadObj.optJSONArray("items") ?: JSONArray()
                                        val parsedItems = mutableListOf<BillingLineItemInput>()
                                        val itemUpdates = mutableListOf<Pair<String?, Boolean>>()
                                        for (j in 0 until itemsArr.length()) {
                                            val o = itemsArr.getJSONObject(j)
                                            val pid = o.optString("productId", "").ifBlank { o.getString("product_id") }
                                            val notes = if (o.has("notes") && !o.isNull("notes")) o.optString("notes", "").takeIf { it.isNotBlank() } else null
                                            parsedItems.add(BillingLineItemInput(pid, o.getInt("quantity"), notes))
                                            val itemId = if (o.has("itemId") && !o.isNull("itemId")) o.optString("itemId", "").takeIf { it.isNotBlank() } else null
                                            itemUpdates.add(itemId to o.optBoolean("replaceQuantity", false))
                                        }
                                        val out = tableEngine.addSessionItems(cmdUser, aggId, parsedItems, itemUpdates)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_REMOVE_ITEM" -> {
                                        val itemId = payloadObj.getString("itemId")
                                        val out = tableEngine.cancelSessionItem(cmdUser, aggId, itemId)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_UPDATE_CUSTOMER_NAME" -> {
                                        val custName = if (payloadObj.has("customerName") && !payloadObj.isNull("customerName")) {
                                            payloadObj.optString("customerName", "").takeIf { it.isNotBlank() && !it.equals("null", ignoreCase = true) }
                                        } else null
                                        val out = tableEngine.updateSessionCustomerName(cmdUser, aggId, custName)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_SEND_KOT" -> {
                                        val printerId = if (payloadObj.has("kitchenPrinterId") && !payloadObj.isNull("kitchenPrinterId")) {
                                            payloadObj.optString("kitchenPrinterId", "").takeIf { it.isNotBlank() }
                                        } else null
                                        val out = tableEngine.sendPendingKotForSession(cmdUser, aggId, printerId)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_REQUEST_BILL" -> {
                                        val out = tableEngine.requestBill(cmdUser, aggId)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_RELEASE_SESSION" -> {
                                        val out = tableEngine.releaseSession(cmdUser, aggId)
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_CANCEL_SESSION" -> tableEngine.cancelSession(
                                        cmdUser, aggId, payloadObj.optString("reason", "Waiter cancelled order"), adminCommandId = cmdId
                                    )
                                    "WAITER_APPROVE_QR_ORDER" -> {
                                        val ordRows = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND company_id = ?", arrayOf(aggId, creds.companyId))
                                        if (ordRows.isEmpty()) throw GatewaySecurityException("ORDER_NOT_FOUND", 404, "Digital menu order not found.")
                                        val ord = ordRows[0]
                                        if (ord["status"] != "PENDING_APPROVAL" && ord["status"] != "REVISION_PENDING_CUSTOMER") {
                                            throw GatewaySecurityException("ALREADY_PROCESSED", 409, "Order already ${ord["status"]}.")
                                        }
                                        val tableId = ord["table_id"] as String
                                        val bgId = payloadObj.optString("billingGroupId", "").ifBlank { ord["billing_group_id"] as? String ?: "" }.ifBlank { null }
                                        val custName = ord["customer_name"] as? String
                                        val openRes = tableEngine.openTableSession(cmdUser, tableId, bgId, custName)
                                        val sessionId = openRes.getString("sessionId")
                                        val itemsArr = JSONArray(ord["items_json"] as String)
                                        val parsedItems = (0 until itemsArr.length()).map { j ->
                                            val o = itemsArr.getJSONObject(j)
                                            val pid = o.optString("productId", "").ifBlank { o.getString("product_id") }
                                            val notes = if (o.has("notes") && !o.isNull("notes")) o.optString("notes", "").takeIf { it.isNotBlank() } else null
                                            BillingLineItemInput(pid, o.getInt("quantity"), notes)
                                        }
                                        val kotRes = tableEngine.addOrderItemsAndSendKot(cmdUser, sessionId, parsedItems, null)
                                        driver.exec(
                                            "UPDATE digital_menu_orders SET status = 'APPROVED', billing_group_id = ?, table_session_id = ?, updated_at = ? WHERE id = ?",
                                            arrayOf(bgId, sessionId, Instant.now().toString(), aggId)
                                        )
                                        val out = JSONObject().apply {
                                            put("orderId", aggId)
                                            put("status", "APPROVED")
                                            put("sessionId", sessionId)
                                            put("kotNumber", kotRes.optString("kotNumber"))
                                        }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_REVISE_QR_ORDER" -> {
                                        val ordRows = driver.query("SELECT * FROM digital_menu_orders WHERE id = ? AND company_id = ?", arrayOf(aggId, creds.companyId))
                                        if (ordRows.isEmpty()) throw GatewaySecurityException("ORDER_NOT_FOUND", 404, "Digital menu order not found.")
                                        val itemsArr = payloadObj.optJSONArray("items") ?: JSONArray(ordRows[0]["items_json"] as? String ?: "[]")
                                        val waiterNotes = payloadObj.optString("waiterNotes", payloadObj.optString("notes", ""))
                                        driver.exec(
                                            "UPDATE digital_menu_orders SET items_json = ?, notes = ?, status = 'REVISION_PENDING_CUSTOMER', updated_at = ? WHERE id = ? AND company_id = ?",
                                            arrayOf(itemsArr.toString(), waiterNotes.ifBlank { null }, Instant.now().toString(), aggId, creds.companyId)
                                        )
                                        val out = JSONObject().apply { put("orderId", aggId); put("status", "REVISION_PENDING_CUSTOMER") }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_REJECT_QR_ORDER" -> {
                                        val reason = payloadObj.optString("reason", "").ifBlank { null }
                                        driver.exec(
                                            "UPDATE digital_menu_orders SET status = 'REJECTED', notes = COALESCE(?, notes), updated_at = ? WHERE id = ? AND company_id = ?",
                                            arrayOf(reason, Instant.now().toString(), aggId, creds.companyId)
                                        )
                                        val out = JSONObject().apply { put("orderId", aggId); put("status", "REJECTED") }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_ACK_SERVICE_CALL" -> {
                                        driver.exec(
                                            "UPDATE digital_menu_service_calls SET status = 'ACKNOWLEDGED' WHERE id = ? AND company_id = ? AND status = 'OPEN'",
                                            arrayOf(aggId, creds.companyId)
                                        )
                                        val out = JSONObject().apply { put("id", aggId); put("status", "ACKNOWLEDGED") }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    "WAITER_RESOLVE_SERVICE_CALL" -> {
                                        driver.exec(
                                            "UPDATE digital_menu_service_calls SET status = 'RESOLVED', resolved_at = ? WHERE id = ? AND company_id = ?",
                                            arrayOf(Instant.now().toString(), aggId, creds.companyId)
                                        )
                                        val out = JSONObject().apply { put("id", aggId); put("status", "RESOLVED") }
                                        AndroidPosSupport.recordExecutedAdminCommandInTx(driver, cmdId, cmdType, "EXECUTED", out.toString())
                                        out
                                    }
                                    else -> throw GatewaySecurityException("UNSUPPORTED_COMMAND", 400, "Unsupported command: $cmdType")
                                }
                        } catch (e: Exception) {
                            finalStatus = "REJECTED"
                            finalErr = e.message ?: "Command failed"
                        }
                    }

                    if (finalStatus == "REJECTED") {
                        driver.exec(
                            """
                            INSERT OR IGNORE INTO executed_admin_commands (
                                command_id, command_type, status, result_json, error_message, executed_at
                            ) VALUES (?, ?, 'REJECTED', NULL, ?, ?)
                            """.trimIndent(),
                            arrayOf(cmdId, cmdType, finalErr, Instant.now().toString())
                        )
                    }
                    cloudClient.ackAdminCommand(creds, cmdId, finalStatus, finalRes, finalErr)
                }
            }
        } catch (_: Exception) {
            // Admin command fetch errors are retried on next sync cycle
        }
        }

        // 3b. Pull & apply incremental operational replica deltas when outbox is empty
        var replicaAppliedCount = 0
        val pendingOutboxRemaining = (driver.query(
            "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE company_id = ? AND status IN ('PENDING','RETRY_REQUIRED')",
            arrayOf(creds.companyId)
        ).firstOrNull()?.get("cnt") as? Number)?.toInt() ?: 0
        val conflictOutboxRemaining = (driver.query(
            "SELECT COUNT(*) AS cnt FROM sync_outbox WHERE company_id = ? AND status = 'CONFLICT'",
            arrayOf(creds.companyId)
        ).firstOrNull()?.get("cnt") as? Number)?.toInt() ?: 0

        // Automatic online recovery: once all offline outbox items are pushed & acknowledged with zero conflicts,
        // automatically restore CLOUD_PRIMARY on Railway and local SQLite — UNLESS the operator explicitly
        // selected manual Local Mode (manual_local_mode = 1).
        if (localAuthorityMode == "LOCAL_FAILOVER" && !manualLocalMode && pendingOutboxRemaining == 0 && conflictOutboxRemaining == 0) {
            try {
                val restoreResp = cloudClient.restoreCloudPrimaryViaGateway(creds, 0)
                val restoredMode = restoreResp.optString("authority_mode", restoreResp.optString("authorityMode", "CLOUD_PRIMARY"))
                val restoredGen = restoreResp.optLong("active_authority_generation", restoreResp.optLong("authorityGeneration", authorityGeneration))
                if (restoredMode == "CLOUD_PRIMARY") {
                    driver.exec(
                        "UPDATE gateway_state SET authority_mode = 'CLOUD_PRIMARY', authority_generation = MAX(authority_generation, ?), manual_local_mode = 0, authority_transition_state = 'IDLE', last_authority_error = NULL, updated_at = ? WHERE id = 1",
                        arrayOf(restoredGen, Instant.now().toString())
                    )
                    localAuthorityMode = "CLOUD_PRIMARY"
                }
            } catch (_: Exception) {
                // Keep LOCAL_FAILOVER if cloud restore preconditions aren't yet met
            }
        }
        val remoteReplicaSeq = if (heartbeatData.has("latestReplicaSeq")) heartbeatData.optLong("latestReplicaSeq", -1L) else -1L
        val shouldPullReplica = pendingOutboxRemaining == 0 &&
            (remoteReplicaSeq < 0L || remoteReplicaSeq > lastReplicaSeq)
        var replicaError: String? = null
        if (shouldPullReplica) {
            try {
                while (true) {
                    val deltaResp = cloudClient.fetchReplicaDelta(creds, lastReplicaSeq, 100)
                    val changes = deltaResp.optJSONArray("changes") ?: JSONArray()
                    if (changes.length() == 0) break
                    val newSeq = importer.applyReplicaDeltas(creds.companyId, creds.outletId, changes)
                    replicaAppliedCount += changes.length()
                    if (newSeq > lastReplicaSeq) {
                        lastReplicaSeq = newSeq
                        runCatching { cloudClient.ackReplicaDelta(creds, lastReplicaSeq) }
                    } else {
                        break
                    }
                    if (!deltaResp.optBoolean("hasMore", false)) break
                }
            } catch (e: Exception) {
                if (e !is CloudSyncHttpException || e.statusCode != 404) {
                    replicaError = "Replica delta error: ${e.message}"
                }
            }
        }

        // Refresh latest authority_mode after sync
        localAuthorityMode = (driver.query("SELECT authority_mode FROM gateway_state WHERE id = 1")
            .firstOrNull()?.get("authority_mode") as? String) ?: localAuthorityMode

        // 5. Safe outbox retention cleanup (purge ACKNOWLEDGED rows older than 30 days)
        try {
            val cutoffIso = Instant.now().minusSeconds(30L * 24L * 3600L).toString()
            driver.exec(
                "DELETE FROM sync_outbox WHERE company_id = ? AND status = 'ACKNOWLEDGED' AND acknowledged_at IS NOT NULL AND acknowledged_at < ?",
                arrayOf(creds.companyId, cutoffIso)
            )
        } catch (_: Exception) {}

        return SyncCycleResult(
            cloudReachable = true,
            pushedCount = pushedCount,
            acknowledgedCount = ackedCount,
            attachmentsUploaded = attachmentsUploaded,
            replicaAppliedCount = replicaAppliedCount,
            lastReplicaSeq = lastReplicaSeq,
            configVersion = configVersion,
            authorityMode = localAuthorityMode,
            failoverLeaseActive = failoverLeaseActive,
            hadWork = pushedCount > 0 || attachmentsUploaded > 0 || configChanged || executedCommandCount > 0 || replicaAppliedCount > 0,
            transientError = replicaError
        )
    }

    /**
     * Repairs legacy/malformed INVOICE_BUNDLE_SYNC outbox entries (such as those created by
     * older APK checkoutExistingInvoice before items/payments were included) from verified
     * local SQLite records while preserving original operation_id and operation_seq.
     */
    internal fun repairMalformedInvoiceOutboxOps(companyId: String): Int {
        val candidates = driver.query(
            """
            SELECT operation_id, aggregate_id, payload_json
            FROM sync_outbox
            WHERE company_id = ? AND operation_type = 'INVOICE_BUNDLE_SYNC'
              AND status IN ('PENDING', 'RETRY_REQUIRED', 'VALIDATION_FAILED')
            ORDER BY operation_seq ASC
            """.trimIndent(),
            arrayOf(companyId)
        )
        var repaired = 0
        for (row in candidates) {
            val opId = row["operation_id"] as String
            val invoiceId = row["aggregate_id"] as String
            val payloadObj = try { JSONObject(row["payload_json"] as String) } catch (_: Exception) { continue }
            val invObj = payloadObj.optJSONObject("invoice")
            val hasItems = payloadObj.optJSONArray("items") != null
            val hasPayments = payloadObj.optJSONArray("payments") != null
            val hasInvoiceMeta = invObj != null && !invObj.optString("invoice_number").isNullOrBlank() && invObj.has("subtotal_gross")
            if (hasItems && hasPayments && hasInvoiceMeta) continue

            val rebuilt = AndroidBillingEngine.buildInvoiceBundlePayloadFromDb(driver, companyId, invoiceId) ?: continue
            val rebuiltJson = rebuilt.toString()
            val rebuiltSha = AndroidPosSupport.sha256Hex(rebuiltJson.toByteArray(Charsets.UTF_8))
            driver.exec(
                "UPDATE sync_outbox SET payload_json = ?, payload_sha256 = ?, status = 'PENDING', last_error = NULL WHERE operation_id = ?",
                arrayOf(rebuiltJson, rebuiltSha, opId)
            )
            repaired++
        }
        return repaired
    }
}
