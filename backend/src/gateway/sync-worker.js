/**
 * Cafe Cloud POS - Local Gateway Synchronization Worker
 * Handles connectivity detection, heartbeats, ordered outbox delivery with backoff,
 * cloud acknowledgement, restart recovery, and periodic config pulls.
 */

const { pool } = require('../config/database');
const {
  claimPendingOutboxBatch,
  acknowledgeOutboxUpToSeq
} = require('../services/hybrid-sync.service');
const logger = require('../utils/logger');

class GatewaySyncWorker {
  constructor({
    dbPool = pool,
    cloudBaseUrl = process.env.CLOUD_BASE_URL || '',
    gatewayId = process.env.GATEWAY_ID || '',
    gatewayCredential = process.env.GATEWAY_CREDENTIAL || '',
    pollIntervalMs = 5000,
    fetchImpl = typeof fetch !== 'undefined' ? fetch : null
  } = {}) {
    this.dbPool = dbPool;
    this.cloudBaseUrl = String(cloudBaseUrl || '').replace(/\/+$/, '');
    this.gatewayId = gatewayId;
    this.gatewayCredential = gatewayCredential;
    this.pollIntervalMs = pollIntervalMs;
    this.fetchImpl = fetchImpl;

    this.timer = null;
    this.inFlight = false;
    this.consecutiveFailures = 0;
    this.status = {
      cloudOnline: false,
      lastHeartbeatAt: null,
      lastSyncAt: null,
      lastPullAt: null,
      lastError: null,
      lastAcknowledgedSeq: 0
    };
  }

  getStatus() {
    return { ...this.status, consecutiveFailures: this.consecutiveFailures };
  }

  async loadGatewayState() {
    if (this.gatewayId && this.cloudBaseUrl && this.gatewayCredential) {
      return {
        gatewayId: this.gatewayId,
        cloudBaseUrl: this.cloudBaseUrl,
        authorityGeneration: Number(process.env.AUTHORITY_GENERATION || 1),
        lastConfigVersion: 1
      };
    }
    const res = await this.dbPool.query(`SELECT * FROM local_gateway_state WHERE id = 1`);
    if (res.rows.length === 0) return null;
    const row = res.rows[0];
    this.gatewayId = row.gateway_id;
    this.cloudBaseUrl = this.cloudBaseUrl || String(row.cloud_base_url || '').replace(/\/+$/, '');
    return {
      gatewayId: row.gateway_id,
      cloudBaseUrl: this.cloudBaseUrl,
      authorityGeneration: Number(row.authority_generation || 1),
      lastConfigVersion: Number(row.last_config_version || 0)
    };
  }

  async runOnce() {
    if (this.inFlight || !this.fetchImpl) return this.getStatus();
    this.inFlight = true;
    try {
      const state = await this.loadGatewayState();
      if (!state || !state.cloudBaseUrl || !this.gatewayCredential) {
        return this.getStatus();
      }

      const headers = {
        'Content-Type': 'application/json',
        'x-gateway-id': state.gatewayId,
        Authorization: `Bearer ${this.gatewayCredential}`
      };

      // 1. Heartbeat / connectivity check
      const hbRes = await this.fetchImpl(`${state.cloudBaseUrl}/api/v1/sync/heartbeat`, {
        method: 'POST',
        headers
      });
      if (!hbRes.ok) {
        throw new Error(`Heartbeat failed with HTTP ${hbRes.status}`);
      }
      this.status.cloudOnline = true;
      this.status.lastHeartbeatAt = new Date().toISOString();

      // 2. Push pending outbox batch in strict order
      const batch = await claimPendingOutboxBatch(state.gatewayId, { limit: 50 }, this.dbPool);
      if (batch.length > 0) {
        const pushRes = await this.fetchImpl(`${state.cloudBaseUrl}/api/v1/sync/push`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            authorityGeneration: state.authorityGeneration,
            protocolVersion: 1,
            operations: batch.map((op) => ({
              operationId: op.operation_id,
              operationSeq: Number(op.operation_seq),
              transactionGroupId: op.transaction_group_id || null,
              aggregateType: op.aggregate_type,
              aggregateId: op.aggregate_id,
              operationType: op.operation_type,
              payloadSchemaVersion: Number(op.payload_schema_version || 1),
              payload: op.payload,
              dependencyOperationIds: op.dependency_operation_ids || []
            }))
          })
        });
        const pushJson = await pushRes.json().catch(() => ({}));
        if (!pushRes.ok || !pushJson.success) {
          const errMsg = pushJson?.error?.message || `Push failed with HTTP ${pushRes.status}`;
          for (const op of batch) {
            await this.dbPool.query(
              `UPDATE sync_outbox
               SET attempt_count = attempt_count + 1,
                   last_error = $2,
                   status = CASE WHEN $3 = 409 THEN 'CONFLICT' ELSE 'RETRY_REQUIRED' END,
                   next_retry_at = clock_timestamp() + interval '5 seconds',
                   updated_at = clock_timestamp()
               WHERE operation_id = $1`,
              [op.operation_id, errMsg, pushRes.status]
            );
          }
          throw new Error(errMsg);
        }

        const ackSeq = Number(pushJson.data?.acknowledgedSeq || 0);
        if (ackSeq > 0) {
          await acknowledgeOutboxUpToSeq(state.gatewayId, ackSeq, this.dbPool);
          this.status.lastAcknowledgedSeq = ackSeq;
        }
        this.status.lastSyncAt = new Date().toISOString();
      }

      // 2b. Upload pending private expense attachments after outbox sync
      const attRes = await this.dbPool.query(
        `SELECT q.*, e.attachment_name
         FROM expense_attachment_sync_queue q
         LEFT JOIN expenses e ON e.id = q.expense_id AND e.company_id = q.company_id
         WHERE q.gateway_id = $1 AND q.upload_status IN ('PENDING', 'FAILED')
         ORDER BY q.created_at ASC
         LIMIT 20`,
        [state.gatewayId]
      );
      for (const att of attRes.rows) {
        const fs = require('fs');
        const crypto = require('crypto');
        if (!fs.existsSync(att.local_file_path)) {
          await this.dbPool.query(
            `UPDATE expense_attachment_sync_queue
             SET upload_status = 'FAILED', attempt_count = attempt_count + 1,
                 last_error = 'Local attachment file missing on gateway disk.', updated_at = clock_timestamp()
             WHERE id = $1`,
            [att.id]
          );
          await this.dbPool.query(
            `UPDATE expenses SET attachment_sync_status = 'FAILED', updated_at = clock_timestamp() WHERE id = $1 AND company_id = $2`,
            [att.expense_id, att.company_id]
          );
          continue;
        }
        const buf = fs.readFileSync(att.local_file_path);
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        if (actualSha !== att.file_sha256) {
          await this.dbPool.query(
            `UPDATE expense_attachment_sync_queue
             SET upload_status = 'FAILED', attempt_count = attempt_count + 1,
                 last_error = 'Local attachment SHA-256 mismatch.', updated_at = clock_timestamp()
             WHERE id = $1`,
            [att.id]
          );
          continue;
        }
        const upRes = await this.fetchImpl(`${state.cloudBaseUrl}/api/v1/sync/attachments`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            expenseId: att.expense_id,
            fileSha256: att.file_sha256,
            mimeType: att.mime_type,
            fileSizeBytes: Number(att.file_size_bytes),
            objectKey: att.cloud_object_key,
            originalName: att.attachment_name || null,
            contentBase64: buf.toString('base64')
          })
        });
        const upJson = await upRes.json().catch(() => ({}));
        if (upRes.ok && upJson.success) {
          await this.dbPool.query(
            `UPDATE expense_attachment_sync_queue
             SET upload_status = 'UPLOADED', uploaded_at = clock_timestamp(), last_error = NULL, updated_at = clock_timestamp()
             WHERE id = $1`,
            [att.id]
          );
          await this.dbPool.query(
            `UPDATE expenses SET attachment_sync_status = 'UPLOADED', updated_at = clock_timestamp() WHERE id = $1 AND company_id = $2`,
            [att.expense_id, att.company_id]
          );
        } else {
          const errMsg = upJson?.error?.message || `Attachment upload failed with HTTP ${upRes.status}`;
          await this.dbPool.query(
            `UPDATE expense_attachment_sync_queue
             SET upload_status = 'FAILED', attempt_count = attempt_count + 1,
                 last_error = $2, updated_at = clock_timestamp()
             WHERE id = $1`,
            [att.id, errMsg]
          );
        }
      }

      // 3. Periodic config pull
      const pullRes = await this.fetchImpl(
        `${state.cloudBaseUrl}/api/v1/sync/pull?since_version=${state.lastConfigVersion}`,
        { method: 'GET', headers }
      );
      if (pullRes.ok) {
        const pullJson = await pullRes.json().catch(() => ({}));
        if (pullJson?.data?.configVersion) {
          await this.dbPool.query(
            `UPDATE local_gateway_state
             SET last_config_version = $1,
                 last_sync_at = COALESCE($2::timestamptz, last_sync_at),
                 updated_at = clock_timestamp()
             WHERE id = 1`,
            [Number(pullJson.data.configVersion), this.status.lastSyncAt]
          );
        }
        this.status.lastPullAt = new Date().toISOString();
      }

      this.consecutiveFailures = 0;
      this.status.lastError = null;
    } catch (err) {
      this.status.cloudOnline = false;
      this.consecutiveFailures += 1;
      this.status.lastError = err.message;
      logger.warn('Gateway sync cycle failed (will retry)', {
        error: err.message,
        consecutiveFailures: this.consecutiveFailures
      });
    } finally {
      this.inFlight = false;
    }
    return this.getStatus();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.runOnce().catch(() => {});
    }, this.pollIntervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = {
  GatewaySyncWorker
};
