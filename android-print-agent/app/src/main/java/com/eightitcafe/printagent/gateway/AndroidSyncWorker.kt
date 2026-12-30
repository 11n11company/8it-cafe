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
    val configVersion: Long = 0L,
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
    private val importer = CloudBootstrapImporter(driver)

    suspend fun syncOnce(creds: GatewayCloudCredentials): SyncCycleResult {
        val gwRow = driver.query("SELECT authority_mode, authority_generation, config_version FROM gateway_state WHERE id = 1").firstOrNull()
            ?: return SyncCycleResult(cloudReachable = true, transientError = "GATEWAY_NOT_PROVISIONED")

        val localAuthorityMode = (gwRow["authority_mode"] as? String) ?: "PROVISIONING"
        val authorityGeneration = (gwRow["authority_generation"] as Number).toLong()
        var configVersion = (gwRow["config_version"] as Number).toLong()

        val heartbeatData = try {
            cloudClient.heartbeat(creds)
        } catch (e: CloudSyncHttpException) {
            if (e.statusCode in setOf(401, 403, 409)) {
                return SyncCycleResult(cloudReachable = true, conflictError = "${e.errorCode}: ${e.message}")
            }
            return SyncCycleResult(cloudReachable = e.statusCode < 500, transientError = e.message)
        } catch (e: Exception) {
            return SyncCycleResult(cloudReachable = false, transientError = e.message)
        }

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
                        "SELECT is_active FROM staff_offline_auth WHERE user_id = ? AND company_id = ?",
                        arrayOf(reqBy, creds.companyId)
                    ).firstOrNull()
                    val isUserRevoked = staffRow != null && ((staffRow["is_active"] as? Number)?.toInt() ?: 1) == 0

                    val cmdUser = GatewayAuthUser(
                        userId = reqBy,
                        companyId = creds.companyId,
                        outletId = creds.outletId,
                        username = "cloud_admin",
                        fullName = "Cloud Admin",
                        roleCode = reqRole,
                        tokenVersion = 1,
                        permissions = listOf("*")
                    )

                    var finalStatus = "EXECUTED"
                    var finalRes: JSONObject? = null
                    var finalErr: String? = null

                    if (reqRole !in setOf("ADMIN", "STORE_MANAGER")) {
                        finalStatus = "REJECTED"
                        finalErr = "Unauthorized role for remote admin command: $reqRole"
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
            configVersion = configVersion,
            hadWork = pushedCount > 0 || attachmentsUploaded > 0 || configChanged || executedCommandCount > 0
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
