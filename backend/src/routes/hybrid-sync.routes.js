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
  getOutletHybridConfig,
  configureOutletHybridMode,
  activateOutletHybridMode,
  createEnrollmentToken,
  enrollGateway,
  authenticateGateway,
  rotateGatewayCredential,
  revokeGateway
} = require('../services/hybrid-gateway.service');
const { buildCloudProvisioningSnapshot } = require('../services/hybrid-provisioning.service');
const {
  processSyncPush,
  pullSyncConfiguration,
  getSyncReconciliation
} = require('../services/hybrid-sync.service');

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
      res.json({ success: true, data: summary });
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

  // Gateway enrollment using Admin-issued one-time enrollment token
  router.post('/enroll', async (req, res, next) => {
    try {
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

  router.post('/heartbeat', requireGatewayAuth, async (req, res) => {
    res.json({
      success: true,
      data: {
        gatewayId: req.gateway.id,
        authorityGeneration: req.gateway.authorityGeneration,
        serverTime: new Date().toISOString()
      }
    });
  });

  return router;
}

module.exports = {
  createHybridAdminRouter,
  createSyncRouter
};
