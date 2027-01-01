/**
 * Cafe Cloud POS — Digital Menu, Table QR & Waiter-Approved Ordering Routes
 *
 * - Authenticated staff routes: mounted at /api/v1/digital-menu
 * - Public customer QR routes:  mounted at /api/v1/public/menu
 */

const express = require('express');
const rateLimit = require('express-rate-limit');
const { createAuthMiddleware } = require('../middleware/authenticate');
const { authorizeRoles, normalizeRole } = require('../middleware/authorize');
const {
  DigitalMenuError,
  getDigitalMenuSettings,
  updateDigitalMenuSettings,
  listDigitalMenuAdminCatalog,
  updateDigitalMenuItem,
  updateDigitalMenuCategory,
  listTableQrCodes,
  toggleTableQr,
  regenerateTableQr,
  renderQrCode,
  resolveTableRowByToken,
  validateGuestSession,
  resolveTableByQrToken,
  confirmCustomerTable,
  getPublicMenuCatalog,
  submitCustomerOrderRequest,
  requestJoinOccupiedGroup,
  getCustomerSessionDetails,
  listCustomerOrders,
  confirmRevisedCustomerOrder,
  cancelCustomerOrderRequest,
  listWaiterIncomingOrders,
  approveQrOrderRequest,
  reviseQrOrderRequest,
  rejectQrOrderRequest,
  requestWaiterServiceCall,
  getCustomerServiceCallStatus,
  listWaiterServiceCalls,
  acknowledgeServiceCall,
  resolveServiceCall
} = require('../services/digital-menu.service');
const {
  issueConnectionTicket,
  fetchEventsSince
} = require('../services/realtime-events.service');
const { isRealtimeEnabled } = require('../realtime/ws-hub');

function handleDigitalMenuError(err, req, res, next) {
  const timestamp = new Date().toISOString();
  const requestId = req.id || null;
  if (err instanceof DigitalMenuError || err.statusCode) {
    return res.status(err.statusCode || 400).json({
      success: false,
      error: {
        code: err.code || 'DIGITAL_MENU_ERROR',
        message: err.message
      },
      meta: { timestamp, requestId }
    });
  }
  return next(err);
}

function getRoleCode(req) {
  const rawRole = (req.user?.role && typeof req.user.role === 'object')
    ? (req.user.role.code || req.user.role.name)
    : req.user?.role;
  return normalizeRole(rawRole || '');
}

function requireWaiterOnly(req, res, next) {
  const role = getRoleCode(req);
  if (role === 'WAITER') {
    return next();
  }
  return res.status(403).json({
    success: false,
    error: {
      code: 'FORBIDDEN',
      message: 'Only authorized waiters may review or approve digital menu orders.'
    },
    meta: { timestamp: new Date().toISOString(), requestId: req.id || null }
  });
}

function createDigitalMenuStaffRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;
  const authenticate = createAuthMiddleware({ dbPool });

  // Settings (Admin / Store Manager)
  router.get('/settings', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await getDigitalMenuSettings(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.patch('/settings', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await updateDigitalMenuSettings(req.tenant.companyId, req.user.id, req.body || {}, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  // Catalog Management (Admin / Store Manager)
  router.get('/catalog', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await listDigitalMenuAdminCatalog(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.patch('/items/:productId', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await updateDigitalMenuItem(req.tenant.companyId, req.user.id, req.params.productId, req.body || {}, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.patch('/categories/:categoryId', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await updateDigitalMenuCategory(req.tenant.companyId, req.user.id, req.params.categoryId, req.body || {}, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  // Table QR Management (Admin / Store Manager)
  router.get('/qr-codes', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await listTableQrCodes(req.tenant.companyId, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.patch('/qr-codes/:tableId/toggle', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await toggleTableQr(req.tenant.companyId, req.user.id, req.params.tableId, req.body?.enabled, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/qr-codes/:tableId/regenerate', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await regenerateTableQr(req.tenant.companyId, req.user.id, req.params.tableId, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/qr-codes/:tableId/image', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const tables = await listTableQrCodes(req.tenant.companyId, dbPool);
      const t = tables.find((x) => x.id === req.params.tableId);
      if (!t) throw new DigitalMenuError('Table not found.', 'TABLE_NOT_FOUND', 404);
      const defaultProdOrigin = process.env.FRONTEND_PUBLIC_URL || 'https://8it-cafe-frontend.vercel.app';
      const origin = (req.query.origin && String(req.query.origin).startsWith('http'))
        ? String(req.query.origin).replace(/\/+$/, '')
        : (process.env.NODE_ENV === 'production' ? defaultProdOrigin : `${req.protocol}://${req.get('host')}`);
      const targetUrl = `${origin}/menu/${t.qrToken}`;
      const format = req.query.format === 'svg' ? 'svg' : 'png';
      const out = await renderQrCode(targetUrl, format);
      if (format === 'svg') {
        res.setHeader('Content-Type', 'image/svg+xml');
        return res.status(200).send(out);
      }
      res.setHeader('Content-Type', 'image/png');
      return res.status(200).send(out);
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  // Waiter Incoming Digital Orders (WAITER ONLY — Cashiers and unapproved managers blocked)
  router.get('/orders', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await listWaiterIncomingOrders(
        req.tenant.companyId,
        {
          status: req.query.status || null,
          includeHistory: req.query.includeHistory === 'true'
        },
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/orders/:requestId/approve', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await approveQrOrderRequest(
        req.tenant.companyId,
        req.user.id,
        getRoleCode(req),
        req.params.requestId,
        req.body || {},
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/orders/:requestId/revise', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await reviseQrOrderRequest(
        req.tenant.companyId,
        req.user.id,
        getRoleCode(req),
        req.params.requestId,
        req.body || {},
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/orders/:requestId/reject', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await rejectQrOrderRequest(
        req.tenant.companyId,
        req.user.id,
        getRoleCode(req),
        req.params.requestId,
        req.body || {},
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  // Waiter Service Calls (WAITER ONLY)
  router.get('/service-calls', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await listWaiterServiceCalls(req.tenant.companyId, { status: req.query.status || null }, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/service-calls/:callId/acknowledge', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await acknowledgeServiceCall(
        req.tenant.companyId,
        req.user.id,
        getRoleCode(req),
        req.params.callId,
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/service-calls/:callId/resolve', authenticate, requireWaiterOnly, async (req, res, next) => {
    try {
      const data = await resolveServiceCall(
        req.tenant.companyId,
        req.user.id,
        getRoleCode(req),
        req.params.callId,
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  return router;
}

function createPublicDigitalMenuRouter(dependencies = {}) {
  const router = express.Router();
  const dbPool = dependencies.dbPool;

  const publicReadLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 120,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test'
  });

  const publicOrderLimiter = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test'
  });

  function extractGuestToken(req) {
    return req.headers['x-guest-token'] || req.body?.guestToken || req.query?.guestToken || null;
  }

  router.get('/:tableToken', publicReadLimiter, async (req, res, next) => {
    try {
      const data = await resolveTableByQrToken(req.params.tableToken, extractGuestToken(req), dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/confirm-table', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await confirmCustomerTable(req.params.tableToken, {
        customerName: req.body?.customerName || null,
        requestedBillingGroupId: req.body?.requestedBillingGroupId || null,
        existingGuestToken: extractGuestToken(req)
      }, dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/service-calls', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await requestWaiterServiceCall(
        req.params.tableToken,
        extractGuestToken(req),
        { idempotencyKey: req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null },
        dbPool
      );
      return res.status(data.alreadyActive ? 200 : 201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/:tableToken/service-calls/active', publicReadLimiter, async (req, res, next) => {
    try {
      const data = await getCustomerServiceCallStatus(
        req.params.tableToken,
        extractGuestToken(req),
        req.query?.callId || null,
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/:tableToken/catalog', publicReadLimiter, async (req, res, next) => {
    try {
      const data = await getPublicMenuCatalog(req.params.tableToken, dbPool);
      res.set('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/orders', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await submitCustomerOrderRequest(
        req.params.tableToken,
        extractGuestToken(req),
        {
          requestedBillingGroupId: req.body?.requestedBillingGroupId || null,
          items: req.body?.items || [],
          specialInstructions: req.body?.specialInstructions || '',
          idempotencyKey: req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null
        },
        dbPool
      );
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/:tableToken/session', publicReadLimiter, async (req, res, next) => {
    try {
      const data = await getCustomerSessionDetails(req.params.tableToken, extractGuestToken(req), dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/join-request', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await requestJoinOccupiedGroup(
        req.params.tableToken,
        extractGuestToken(req),
        { billingGroupId: req.body?.billingGroupId || null, note: req.body?.note || '' },
        dbPool
      );
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/:tableToken/orders', publicReadLimiter, async (req, res, next) => {
    try {
      const data = await listCustomerOrders(req.params.tableToken, extractGuestToken(req), dbPool);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/orders/:requestId/confirm-revision', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await confirmRevisedCustomerOrder(
        req.params.tableToken,
        extractGuestToken(req),
        req.params.requestId,
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/orders/:requestId/cancel', publicOrderLimiter, async (req, res, next) => {
    try {
      const data = await cancelCustomerOrderRequest(
        req.params.tableToken,
        extractGuestToken(req),
        req.params.requestId,
        dbPool
      );
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.post('/:tableToken/realtime/ticket', publicReadLimiter, async (req, res, next) => {
    try {
      if (!isRealtimeEnabled()) {
        return res.status(503).json({
          success: false,
          error: { code: 'REALTIME_DISABLED', message: 'Real-time WebSocket is disabled.' }
        });
      }
      const row = await resolveTableRowByToken(req.params.tableToken, dbPool);
      const gs = await validateGuestSession(row, extractGuestToken(req), dbPool);
      const ticketData = await issueConnectionTicket(dbPool, {
        companyId: row.company_id,
        guestSessionId: gs.id,
        principalType: 'CUSTOMER',
        roleCode: 'CUSTOMER',
        tableSessionId: gs.authorized_table_session_id || null,
        origin: req.headers.origin || null
      });
      return res.status(200).json({ success: true, data: ticketData, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  router.get('/:tableToken/realtime/events', publicReadLimiter, async (req, res, next) => {
    try {
      const row = await resolveTableRowByToken(req.params.tableToken, dbPool);
      const gs = await validateGuestSession(row, extractGuestToken(req), dbPool);
      const result = await fetchEventsSince(dbPool, {
        companyId: row.company_id,
        sinceSeq: req.query.sinceSeq || 0,
        limit: req.query.limit || 200,
        principalType: 'CUSTOMER',
        roleCode: 'CUSTOMER',
        tableSessionId: gs.authorized_table_session_id || null,
        guestSessionId: gs.id
      });
      return res.status(200).json({ success: true, data: result, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) { return handleDigitalMenuError(err, req, res, next); }
  });

  return router;
}

module.exports = {
  createDigitalMenuStaffRouter,
  createPublicDigitalMenuRouter
};
