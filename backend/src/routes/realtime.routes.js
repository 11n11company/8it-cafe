const express = require('express');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { authorizeRoles, normalizeRole } = require('../middleware/authorize');
const { pool } = require('../config/database');
const {
  issueConnectionTicket,
  fetchEventsSince
} = require('../services/realtime-events.service');
const { isRealtimeEnabled } = require('../realtime/ws-hub');

function createRealtimeRouter({ dbPool = pool, getHubMetrics = null } = {}) {
  const router = express.Router();
  const authenticate = createAuthMiddleware({ dbPool });

  /**
   * POST /api/v1/realtime/ticket
   * Issues a short-lived (30s), single-use WebSocket connection ticket bound
   * to the authenticated staff user's company, role, tokenVersion, and origin.
   */
  router.post('/ticket', authenticate, async (req, res, next) => {
    try {
      if (!isRealtimeEnabled()) {
        return res.status(503).json({
          success: false,
          error: { code: 'REALTIME_DISABLED', message: 'Real-time WebSocket is disabled.' }
        });
      }

      const rawRole = (req.user.role && typeof req.user.role === 'object')
        ? (req.user.role.code || req.user.role.name)
        : req.user.role;
      const ticketData = await issueConnectionTicket(dbPool, {
        companyId: req.tenant.companyId,
        userId: req.user.id,
        principalType: 'STAFF',
        roleCode: normalizeRole(rawRole),
        tokenVersion: req.user.tokenVersion || 1,
        origin: req.headers.origin || null
      });

      return res.status(200).json({
        success: true,
        data: ticketData
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * GET /api/v1/realtime/events?sinceSeq=0&limit=200
   * Returns missed durable events strictly filtered by company and role.
   */
  router.get('/events', authenticate, async (req, res, next) => {
    try {
      const sinceSeq = req.query.sinceSeq || 0;
      const limit = req.query.limit || 200;
      const rawRole = (req.user.role && typeof req.user.role === 'object')
        ? (req.user.role.code || req.user.role.name)
        : req.user.role;
      const result = await fetchEventsSince(dbPool, {
        companyId: req.tenant.companyId,
        sinceSeq,
        limit,
        principalType: 'STAFF',
        roleCode: normalizeRole(rawRole)
      });

      return res.status(200).json({
        success: true,
        data: result
      });
    } catch (err) {
      return next(err);
    }
  });

  /**
   * GET /api/v1/realtime/metrics
   * Admin-only observability metrics for active WS connections & PG listener.
   */
  router.get('/metrics', authenticate, authorizeRoles('ADMIN'), (req, res) => {
    const metrics = getHubMetrics ? getHubMetrics() : { enabled: isRealtimeEnabled() };
    return res.status(200).json({
      success: true,
      data: metrics
    });
  });

  return router;
}

module.exports = {
  createRealtimeRouter
};
