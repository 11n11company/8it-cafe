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
        if (!cloudClient.checkHealth(creds.cloudBaseUrl)) {
            return SyncCycleResult(cloudReachable = false)
        }

        val gwRow = driver.query("SELECT authority_generation, config_version FROM gateway_state WHERE id = 1").firstOrNull()
            ?: return SyncCycleResult(cloudReachable = true, transientError = "GATEWAY_NOT_PROVISIONED")

        val authorityGeneration = (gwRow["authority_generation"] as Number).toLong()
        var configVersion = (gwRow["config_version"] as Number).toLong()

        try {
            cloudClient.heartbeat(creds)
        } catch (e: CloudSyncHttpException) {
            if (e.statusCode in setOf(401, 403, 409)) {
                return SyncCycleResult(cloudReachable = true, conflictError = "${e.errorCode}: ${e.message}")
            }
            return SyncCycleResult(cloudReachable = true, transientError = e.message)
        } catch (e: Exception) {
            return SyncCycleResult(cloudReachable = false, transientError = e.message)
        }

        var pushedCount = 0
        var ackedCount = 0
        var attachmentsUploaded = 0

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
                val isConflict = e.statusCode in setOf(401, 403, 409) ||
                    e.errorCode in setOf("STALE_AUTHORITY_GENERATION", "AUTHORITY_REVOKED", "GATEWAY_REVOKED")
                val nextStatus = if (isConflict) "CONFLICT" else "RETRY_REQUIRED"
                driver.inImmediateTransaction {
                    for (row in pending) {
                        driver.exec(
                            "UPDATE sync_outbox SET status = ?, attempt_count = attempt_count + 1, last_error = ? WHERE operation_id = ?",
                            arrayOf(nextStatus, "${e.errorCode}: ${e.message}", row["operation_id"])
                        )
                    }
                }
                return SyncCycleResult(
                    cloudReachable = true,
                    pushedCount = pushedCount,
                    acknowledgedCount = ackedCount,
                    configVersion = configVersion,
                    conflictError = if (isConflict) "${e.errorCode}: ${e.message}" else null,
                    transientError = if (!isConflict) "${e.errorCode}: ${e.message}" else null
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

        // 3. Pull cloud configuration & authority updates safely
        try {
            val pullData = cloudClient.pullConfigUpdates(creds, configVersion)
            importer.applyAuthoritySync(creds.gatewayId, creds.companyId, creds.outletId, pullData)
            if (!pullData.optBoolean("upToDate", true)) {
                val newVer = importer.applyConfigPull(creds.companyId, creds.outletId, pullData)
                configVersion = newVer
                onConfigUpdated?.invoke(newVer)
            }
        } catch (_: Exception) {
            // Config pull failure never invalidates synced transactions
        }

        // 4. Execute queued remote Cloud Admin commands (e.g. eligible invoice delete)
        try {
            val cmds = cloudClient.fetchPendingAdminCommands(creds)
            if (cmds.length() > 0) {
                val billingEngine = AndroidBillingEngine(driver, GatewaySequenceAllocator(driver))
                for (i in 0 until cmds.length()) {
                    val cmd = cmds.getJSONObject(i)
                    val cmdId = cmd.getString("id")
                    val cmdType = cmd.optString("command_type", "")
                    val aggId = cmd.optString("aggregate_id", "")
                    val reqBy = cmd.optString("requested_by", creds.gatewayId).ifBlank { creds.gatewayId }
                    val payloadObj = cmd.optJSONObject("payload_json") ?: JSONObject()
                    try {
                        when (cmdType) {
                            "DELETE_INVOICE" -> {
                                val res = billingEngine.deleteEligibleInvoice(creds.companyId, reqBy, aggId, payloadObj.optString("reason", ""))
                                cloudClient.ackAdminCommand(creds, cmdId, "EXECUTED", res, null)
                            }
                            else -> {
                                cloudClient.ackAdminCommand(creds, cmdId, "REJECTED", null, "Unsupported command: $cmdType")
                            }
                        }
                    } catch (e: Exception) {
                        cloudClient.ackAdminCommand(creds, cmdId, "REJECTED", null, e.message ?: "Command failed")
                    }
                }
            }
        } catch (_: Exception) {
            // Admin command fetch errors are retried on next sync cycle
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
            configVersion = configVersion
        )
    }
}
