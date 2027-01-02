/**
 * Cafe Cloud POS - Hybrid Gateway Admin & Synchronization Routes
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { pool } = require('../config/database');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { authorizeRoles } = require('../middleware/authorize');
const {
  HybridError,
  isHybridActivationGloballyEnabled,
  assertHybridActivationEnabled,
  getOutletHybridConfig,
  configureOutletHybridMode,
  activateOutletHybridMode,
  createEnrollmentToken,
  enrollGateway,
  authenticateGateway,
  rotateGatewayCredential,
  revokeGateway,
  recordGatewayLanUrl
} = require('../services/hybrid-gateway.service');
const { buildCloudProvisioningSnapshot } = require('../services/hybrid-provisioning.service');
const {
  processSyncPush,
  pullSyncConfiguration,
  getSyncReconciliation
} = require('../services/hybrid-sync.service');
const { issueConnectionTicket } = require('../services/realtime-events.service');
const { isRealtimeEnabled } = require('../realtime/ws-hub');

function handleHybridError(res, err, next) {
  if (err instanceof HybridError || err?.name === 'HybridError') {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'HYBRID_ERROR',
        message: err.message
      }
    });
  }
  return next(err);
}

function createHybridAdminRouter(options = {}) {
  const router = express.Router();
  const dbPool = options.dbPool || pool;

  router.use(createAuthMiddleware({ dbPool }));
  router.use(authorizeRoles('ADMIN', 'STORE_MANAGER'));

  router.get('/outlets', async (req, res, next) => {
    try {
      const r = await dbPool.query(
        `SELECT id, code, name, is_default, is_active FROM outlets WHERE company_id = $1 AND is_active = TRUE ORDER BY is_default DESC, name ASC`,
        [req.tenant.companyId]
      );
      res.json({
        success: true,
        data: r.rows,
        meta: { hybridActivationEnabled: isHybridActivationGloballyEnabled() }
      });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/outlets/:outletId/config', async (req, res, next) => {
    try {
      const cfg = await getOutletHybridConfig(req.tenant.companyId, req.params.outletId, dbPool);
      res.json({ success: true, data: cfg });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.put('/outlets/:outletId/config', async (req, res, next) => {
    try {
      const cfg = await configureOutletHybridMode(
        req.tenant.companyId,
        req.params.outletId,
        req.body || {},
        req.user.id,
        dbPool
      );
      res.json({ success: true, data: cfg });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/outlets/:outletId/activate', async (req, res, next) => {
    try {
      const cfg = await activateOutletHybridMode(
        req.tenant.companyId,
        req.params.outletId,
        req.user.id,
        dbPool
      );
      res.json({ success: true, data: cfg });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/outlets/:outletId/enrollments', async (req, res, next) => {
    try {
      const enrollment = await createEnrollmentToken(
        req.tenant.companyId,
        req.params.outletId,
        req.body || {},
        req.user.id,
        dbPool
      );
      res.status(201).json({ success: true, data: enrollment });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/outlets/:outletId/gateways/:gatewayId/rotate', async (req, res, next) => {
    try {
      const rotated = await rotateGatewayCredential(
        req.tenant.companyId,
        req.params.outletId,
        req.params.gatewayId,
        req.user.id,
        dbPool
      );
      res.json({ success: true, data: rotated });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/outlets/:outletId/gateways/:gatewayId/revoke', async (req, res, next) => {
    try {
      const revoked = await revokeGateway(
        req.tenant.companyId,
        req.params.outletId,
        req.params.gatewayId,
        req.body?.reason || 'Admin revoked',
        req.user.id,
        dbPool
      );
      res.json({ success: true, data: revoked });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/outlets/:outletId/reconciliation', async (req, res, next) => {
    try {
      const summary = await getSyncReconciliation(req.tenant.companyId, req.params.outletId, dbPool);
      res.json({
        success: true,
        data: {
          ...summary,
          hybridActivationEnabled: isHybridActivationGloballyEnabled()
        }
      });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  return router;
}

function createSyncRouter(options = {}) {
  const router = express.Router();
  const dbPool = options.dbPool || pool;

  const syncLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: process.env.NODE_ENV === 'test' ? 10000 : 120,
    standardHeaders: true,
    legacyHeaders: false,
    validate: { keyGeneratorIpFallback: false, xForwardedForHeader: false, default: true },
    handler: (req, res) => {
      res.status(429).json({
        success: false,
        error: { code: 'SYNC_RATE_LIMITED', message: 'Too many synchronization requests.' }
      });
    }
  });

  router.use(syncLimiter);
  router.use(express.json({ limit: '512kb' }));
  const authenticate = createAuthMiddleware({ dbPool });

  // Gateway enrollment using Admin-issued one-time enrollment token
  router.post('/enroll', async (req, res, next) => {
    try {
      assertHybridActivationEnabled();
      const result = await enrollGateway(req.body || {}, dbPool);
      res.status(201).json({ success: true, data: result });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Authenticate registered gateway for /push, /pull, /heartbeat
  async function requireGatewayAuth(req, res, next) {
    try {
      const gatewayId = req.headers['x-gateway-id'] || req.body?.gatewayId || req.query?.gatewayId;
      const authHeader = req.headers.authorization || '';
      const bearerCred = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
      const credential = bearerCred || req.headers['x-gateway-credential'];
      const companyId = req.headers['x-company-id'] || req.body?.companyId || req.query?.companyId || null;
      const outletId = req.headers['x-outlet-id'] || req.body?.outletId || req.query?.outletId || null;

      req.gateway = await authenticateGateway({ gatewayId, credential, companyId, outletId }, dbPool);
      next();
    } catch (err) {
      handleHybridError(res, err, next);
    }
  }

  router.post('/push', requireGatewayAuth, async (req, res, next) => {
    try {
      assertHybridActivationEnabled();
      const result = await processSyncPush(
        {
          gateway: req.gateway,
          authorityGeneration: req.body?.authorityGeneration,
          protocolVersion: req.body?.protocolVersion ?? 1,
          operations: req.body?.operations
        },
        dbPool
      );
      res.json({ success: true, data: result });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/pull', requireGatewayAuth, async (req, res, next) => {
    try {
      const sinceConfigVersion = Number(req.query?.since_version ?? req.query?.sinceConfigVersion ?? 0);
      const snapshot = await pullSyncConfiguration(
        {
          gateway: req.gateway,
          sinceConfigVersion
        },
        dbPool
      );
      res.json({ success: true, data: snapshot });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/provision', requireGatewayAuth, async (req, res, next) => {
    try {
      const envelope = await buildCloudProvisioningSnapshot({ gateway: req.gateway }, dbPool);
      res.json({ success: true, data: envelope });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/ws-ticket', requireGatewayAuth, async (req, res, next) => {
    try {
      if (!isRealtimeEnabled()) {
        return res.status(503).json({
          success: false,
          error: { code: 'REALTIME_DISABLED', message: 'Real-time WebSocket is disabled.' }
        });
      }
      const ticketData = await issueConnectionTicket(dbPool, {
        companyId: req.gateway.companyId,
        userId: null,
        agentId: req.gateway.id,
        principalType: 'GATEWAY',
        roleCode: 'ADMIN',
        tokenVersion: 1,
        origin: null
      });
      return res.status(200).json({ success: true, data: ticketData });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/heartbeat', requireGatewayAuth, async (req, res, next) => {
    try {
      if (req.body?.lanBaseUrl) {
        recordGatewayLanUrl(req.gateway.id, req.body.lanBaseUrl);
      }
      const [cfgRes, cmdRes, replicaRes] = await Promise.all([
        dbPool.query(
          `UPDATE outlet_hybrid_configs
           SET cloud_writer_lease_until = CASE
             WHEN authority_mode = 'CLOUD_PRIMARY' AND failover_lease_enabled = TRUE
             THEN clock_timestamp() + (failover_lease_seconds || ' seconds')::interval
             ELSE cloud_writer_lease_until
           END
           WHERE company_id = $1 AND outlet_id = $2
           RETURNING authority_mode, config_version, failover_lease_enabled, failover_lease_seconds, cloud_writer_lease_until`,
          [req.gateway.companyId, req.gateway.outletId]
        ),
        dbPool.query(
          `SELECT COUNT(*)::int AS pending_count
           FROM hybrid_admin_commands
           WHERE company_id = $1 AND outlet_id = $2
             AND status = 'PENDING_GATEWAY'
             AND expires_at > clock_timestamp()`,
          [req.gateway.companyId, req.gateway.outletId]
        ),
        dbPool.query(
          `SELECT COALESCE(MAX(replica_seq), 0)::bigint AS latest_replica_seq
           FROM hybrid_replica_changes
           WHERE company_id = $1`,
          [req.gateway.companyId]
        )
      ]);
      const cfg = cfgRes.rows[0] || {};
      res.json({
        success: true,
        data: {
          gatewayId: req.gateway.id,
          authorityGeneration: req.gateway.authorityGeneration,
          authorityMode: cfg.authority_mode || null,
          latestConfigVersion: Number(cfg.config_version || 0),
          failoverLeaseEnabled: Boolean(cfg.failover_lease_enabled),
          failoverLeaseSeconds: Number(cfg.failover_lease_seconds || 20),
          cloudWriterLeaseUntil: cfg.cloud_writer_lease_until || null,
          latestReplicaSeq: Number(replicaRes.rows[0]?.latest_replica_seq || 0),
          pendingAdminCommandCount: Number(cmdRes.rows[0]?.pending_count || 0),
          serverTime: new Date().toISOString()
        }
      });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/commands', requireGatewayAuth, async (req, res, next) => {
    try {
      await dbPool.query(
        `UPDATE hybrid_admin_commands
         SET status = 'EXPIRED', error_message = COALESCE(error_message, 'Command expired before gateway execution')
         WHERE company_id = $1 AND outlet_id = $2 AND status = 'PENDING_GATEWAY' AND expires_at <= clock_timestamp()`,
        [req.gateway.companyId, req.gateway.outletId]
      );
      const cmdRes = await dbPool.query(
        `SELECT id, command_type, aggregate_type, aggregate_id, payload_json, authority_generation,
                requested_by, requested_role, expires_at, created_at
         FROM hybrid_admin_commands
         WHERE company_id = $1
           AND outlet_id = $2
           AND status = 'PENDING_GATEWAY'
           AND (target_gateway_id IS NULL OR target_gateway_id = $3)
           AND authority_generation = $4
           AND expires_at > clock_timestamp()
         ORDER BY created_at ASC
         LIMIT 25`,
        [req.gateway.companyId, req.gateway.outletId, req.gateway.id, Number(req.gateway.authorityGeneration || 1)]
      );
      res.json({ success: true, data: { commands: cmdRes.rows } });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/commands/:id/ack', requireGatewayAuth, async (req, res, next) => {
    try {
      const status = String(req.body?.status || 'EXECUTED').toUpperCase();
      if (!['EXECUTED', 'REJECTED'].includes(status)) {
        return res.status(400).json({ success: false, error: { code: 'INVALID_STATUS', message: 'Status must be EXECUTED or REJECTED.' } });
      }
      const upd = await dbPool.query(
        `UPDATE hybrid_admin_commands
         SET status = $1,
             result_json = $2,
             error_message = $3,
             executed_at = clock_timestamp()
         WHERE id = $4 AND company_id = $5 AND outlet_id = $6 AND status = 'PENDING_GATEWAY'
         RETURNING id, command_type, status`,
        [
          status,
          req.body?.result ? JSON.stringify(req.body.result) : null,
          req.body?.errorMessage || null,
          req.params.id,
          req.gateway.companyId,
          req.gateway.outletId
        ]
      );
      try {
        const realtimeEvents = require('../services/realtime-events.service');
        await realtimeEvents.publishEventTx(dbPool, {
          companyId: req.gateway.companyId,
          eventType: 'admin.command.updated',
          aggregateType: 'ADMIN_COMMAND',
          aggregateId: req.params.id,
          minRole: 'STAFF',
          payload: {
            id: req.params.id,
            status,
            commandType: upd.rows[0]?.command_type || null,
            result: req.body?.result || null,
            errorMessage: req.body?.errorMessage || null
          }
        });
      } catch {}
      res.json({ success: true, data: { id: req.params.id, status } });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/commands/admin-list', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit || 25), 1), 100);
      const listRes = await dbPool.query(
        `SELECT id, command_type, aggregate_type, aggregate_id, status, error_message, result_json,
                authority_generation, requested_by, requested_role, expires_at, created_at, executed_at
         FROM hybrid_admin_commands
         WHERE company_id = $1
         ORDER BY created_at DESC
         LIMIT $2`,
        [req.tenant.companyId, limit]
      );
      res.json({ success: true, data: listRes.rows });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.get('/commands/:id/status', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER'), async (req, res, next) => {
    try {
      const rowRes = await dbPool.query(
        `SELECT id, command_type, aggregate_type, aggregate_id, status, error_message, result_json,
                authority_generation, expires_at, created_at, executed_at
         FROM hybrid_admin_commands
         WHERE id = $1 AND company_id = $2`,
        [req.params.id, req.tenant.companyId]
      );
      if (rowRes.rowCount === 0) {
        return res.status(404).json({ success: false, error: { code: 'COMMAND_NOT_FOUND', message: 'Command not found.' } });
      }
      res.json({ success: true, data: rowRes.rows[0] });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Idempotent private expense attachment registration & verified upload
  router.post('/attachments', requireGatewayAuth, async (req, res, next) => {
    try {
      const fs = require('fs');
      const path = require('path');
      const crypto = require('crypto');
      const { expenseId, fileSha256, mimeType, fileSizeBytes, objectKey, originalName, contentBase64 } = req.body || {};
      if (!expenseId || !fileSha256 || !objectKey) {
        return res.status(400).json({
          success: false,
          error: { code: 'INVALID_PAYLOAD', message: 'expenseId, fileSha256, and objectKey are required.' }
        });
      }

      const expRes = await dbPool.query(
        `SELECT id, attachment_key, attachment_sync_status FROM expenses WHERE id = $1 AND company_id = $2`,
        [expenseId, req.gateway.companyId]
      );
      if (expRes.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: { code: 'EXPENSE_NOT_FOUND', message: 'Synced expense record not found for attachment registration.' }
        });
      }

      if (expRes.rows[0].attachment_sync_status === 'UPLOADED' && expRes.rows[0].attachment_key) {
        return res.json({
          success: true,
          data: {
            expenseId,
            attachmentSyncStatus: 'UPLOADED',
            objectKey: expRes.rows[0].attachment_key,
            fileSha256,
            idempotent: true
          }
        });
      }

      const safeKey = path.basename(String(objectKey));
      if (contentBase64) {
        const buf = Buffer.from(String(contentBase64), 'base64');
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        if (actualSha !== String(fileSha256).toLowerCase()) {
          return res.status(400).json({
            success: false,
            error: { code: 'CHECKSUM_MISMATCH', message: 'Uploaded attachment SHA-256 checksum mismatch.' }
          });
        }
        const dir = path.resolve(__dirname, '../../uploads/expense-attachments', req.gateway.companyId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, safeKey), buf);
      }

      await dbPool.query(
        `UPDATE expenses
         SET attachment_key = $1,
             attachment_name = COALESCE($2, attachment_name),
             attachment_sync_status = 'UPLOADED',
             updated_at = clock_timestamp()
         WHERE id = $3 AND company_id = $4`,
        [safeKey, originalName ? path.basename(String(originalName)) : null, expenseId, req.gateway.companyId]
      );
      res.json({
        success: true,
        data: {
          expenseId,
          attachmentSyncStatus: 'UPLOADED',
          objectKey: safeKey,
          fileSha256,
          mimeType,
          fileSizeBytes
        }
      });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Incremental Operational Replica Delta Feed (CLOUD_PRIMARY -> Local SQLite Backup)
  router.get('/replica-delta', requireGatewayAuth, async (req, res, next) => {
    try {
      const { fetchReplicaDelta } = require('../services/replica-delta.service');
      const data = await fetchReplicaDelta(
        {
          gateway: req.gateway,
          sinceSeq: Number(req.query.sinceSeq ?? req.query.since_seq ?? 0),
          limit: Number(req.query.limit || 100)
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/replica-ack', requireGatewayAuth, async (req, res, next) => {
    try {
      const { ackReplicaDelta } = require('../services/replica-delta.service');
      const data = await ackReplicaDelta(
        { gateway: req.gateway, lastReplicaSeq: Number(req.body?.lastReplicaSeq ?? req.body?.lastAppliedSeq ?? 0) },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Gateway-authenticated immediate acknowledged handover to LOCAL_FAILOVER
  router.post('/failover-local', requireGatewayAuth, async (req, res, next) => {
    try {
      const { transitionToLocalFailover } = require('../services/hybrid-gateway.service');
      const data = await transitionToLocalFailover(
        {
          companyId: req.gateway.companyId,
          outletId: req.gateway.outletId,
          actorUserId: null,
          reason: req.body?.reason || 'Acknowledged gateway local handover'
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Gateway-authenticated automatic recovery back to CLOUD_PRIMARY once outbox is empty
  router.post('/restore-cloud', requireGatewayAuth, async (req, res, next) => {
    try {
      const { transitionToCloudPrimary } = require('../services/hybrid-gateway.service');
      const data = await transitionToCloudPrimary(
        {
          companyId: req.gateway.companyId,
          outletId: req.gateway.outletId,
          actorUserId: null,
          gatewayReportedPendingOutbox: req.body?.pendingOutboxCount ?? 0
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  // Controlled Authority Handover Endpoints (Admin / Store Manager)
  router.post('/outlets/:outletId/failover-local', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const { transitionToLocalFailover } = require('../services/hybrid-gateway.service');
      const data = await transitionToLocalFailover(
        {
          companyId: req.tenant.companyId,
          outletId: req.params.outletId,
          actorUserId: req.user.id,
          reason: req.body?.reason || 'Controlled failover to local backup'
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.post('/outlets/:outletId/restore-cloud', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const { transitionToCloudPrimary } = require('../services/hybrid-gateway.service');
      const data = await transitionToCloudPrimary(
        {
          companyId: req.tenant.companyId,
          outletId: req.params.outletId,
          actorUserId: req.user.id,
          gatewayReportedPendingOutbox: req.body?.pendingOutboxCount ?? null
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  router.patch('/outlets/:outletId/failover-lease', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const { configureFailoverLease } = require('../services/hybrid-gateway.service');
      const data = await configureFailoverLease(
        {
          companyId: req.tenant.companyId,
          outletId: req.params.outletId,
          enabled: Boolean(req.body?.enabled),
          leaseSeconds: Number(req.body?.leaseSeconds || 180),
          actorUserId: req.user.id
        },
        dbPool
      );
      res.json({ success: true, data });
    } catch (err) {
      handleHybridError(res, err, next);
    }
  });

  return router;
}

module.exports = {
  createHybridAdminRouter,
  createSyncRouter
};
