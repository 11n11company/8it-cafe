/**
 * 8it Cafe Cloud POS — Phase 5 Expense Management Routes
 */

const express = require('express');
const expenseService = require('../services/expense.service');
const { publishEventBestEffort } = require('../services/realtime-events.service');
const { pool } = require('../config/database');
const { authenticate, createAuthMiddleware } = require('../middleware/authenticate');
const { authorizeRoles } = require('../middleware/authorize');

/**
 * Minimal zero-dependency multipart/form-data + raw binary file parser (5 MB max).
 * Avoids adding external multer dependency while supporting FormData and supertest .attach().
 */
function parseMultipartOrRawFile(req) {
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  const ct = String(req.headers['content-type'] || '');
  const boundaryMatch = ct.match(/boundary=([^;\s]+)/i);
  if (!boundaryMatch) {
    const rawName = String(req.headers['x-file-name'] || 'receipt.bin');
    return { buffer: buf, originalname: rawName };
  }
  const boundary = `--${boundaryMatch[1].replace(/^"|"$/g, '')}`;
  const rawStr = buf.toString('latin1');
  const parts = rawStr.split(boundary);
  for (const part of parts) {
    if (!part.includes('Content-Disposition:') || !part.includes('filename=')) continue;
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headerText = part.slice(0, headerEnd);
    const fnMatch = headerText.match(/filename="([^"]+)"/i);
    const originalname = fnMatch ? fnMatch[1] : 'receipt.bin';
    let bodyLatin1 = part.slice(headerEnd + 4);
    if (bodyLatin1.endsWith('\r\n')) bodyLatin1 = bodyLatin1.slice(0, -2);
    return { buffer: Buffer.from(bodyLatin1, 'latin1'), originalname };
  }
  return null;
}

function createExpenseRouter(options = {}) {
  const router = express.Router();
  const authMiddleware = options.dbPool ? createAuthMiddleware({ dbPool: options.dbPool }) : authenticate;

  const handleErr = (res, err, next, requestId) => {
    const timestamp = new Date().toISOString();
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        success: false,
        error: { code: err.code, message: err.message },
        meta: { timestamp, requestId }
      });
    }
    return next(err);
  };

  // Categories (Admin configures; Cashier reads all active categories and can create inline)
  router.get('/categories', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = typeof req.user.role === 'object' ? (req.user.role.code || req.user.role.name) : req.user.role;
      const filters = { ...req.query };
      if (String(roleCode).toUpperCase() === 'CASHIER') {
        filters.activeOnly = true;
      }
      const data = await expenseService.listExpenseCategories(req.tenant.companyId, filters);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/categories', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const payload = { ...req.body };
      if (!payload.code && payload.name) {
        payload.code = String(payload.name).trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || `CAT_${Date.now().toString(36).toUpperCase()}`;
      }
      const data = await expenseService.createExpenseCategory(req.tenant.companyId, req.user.id, payload);
      await publishEventBestEffort(pool, {
        companyId: req.tenant.companyId,
        eventType: 'expense.updated',
        aggregateType: 'expense_category',
        aggregateId: data.id,
        payload: { action: 'category_created', categoryId: data.id }
      });
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.patch('/categories/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.updateExpenseCategory(req.tenant.companyId, req.params.id, req.body);
      await publishEventBestEffort(pool, {
        companyId: req.tenant.companyId,
        eventType: 'expense.updated',
        aggregateType: 'expense_category',
        aggregateId: req.params.id,
        payload: { action: 'category_updated', categoryId: req.params.id }
      });
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/categories/seed-starter', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.seedStarterExpenseCategories(req.tenant.companyId, req.user.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Dashboard & Reports
  router.get('/dashboard', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const filters = { ...req.query };
      const data = await expenseService.getExpenseDashboardAndReport(req.tenant.companyId, filters);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Recurring Schedules
  router.get('/recurring', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.listRecurringSchedules(req.tenant.companyId);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/recurring', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.createRecurringSchedule(req.tenant.companyId, req.user.id, req.body);
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/recurring/generate-due', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.generateDueRecurringDrafts(req.tenant.companyId, req.user.id);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Expenses CRUD, Approval & Payments
  router.post('/', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = typeof req.user.role === 'object' ? (req.user.role.code || req.user.role.name) : req.user.role;
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null;
      const data = await expenseService.createExpense(req.tenant.companyId, req.user.id, roleCode, req.body, idempotencyKey);
      await publishEventBestEffort(pool, {
        companyId: req.tenant.companyId,
        eventType: 'expense.updated',
        aggregateType: 'expense',
        aggregateId: data.id,
        payload: { action: 'expense_created', expenseId: data.id }
      });
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/:id/review', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.reviewExpense(req.tenant.companyId, req.user.id, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.patch('/:id', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const roleCode = typeof req.user.role === 'object' ? (req.user.role.code || req.user.role.name) : req.user.role;
      const data = await expenseService.correctExpense(req.tenant.companyId, req.user.id, roleCode, req.params.id, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/:id/payments', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const idempotencyKey = req.headers['x-idempotency-key'] || req.body?.idempotencyKey || null;
      const data = await expenseService.recordExpensePayment(req.tenant.companyId, req.user.id, req.params.id, req.body, idempotencyKey);
      await publishEventBestEffort(pool, {
        companyId: req.tenant.companyId,
        eventType: 'expense.updated',
        aggregateType: 'expense',
        aggregateId: req.params.id,
        payload: { action: 'expense_payment_recorded', expenseId: req.params.id }
      });
      return res.status(201).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  router.post('/payments/:paymentId/reverse', authenticate, authorizeRoles('ADMIN', 'STORE_MANAGER'), async (req, res, next) => {
    try {
      const data = await expenseService.reverseExpensePayment(req.tenant.companyId, req.user.id, req.params.paymentId, req.body);
      return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  // Private Receipt Attachments (Authorization & Tenant-Scoped)
  router.post(
    '/:id/attachment',
    authenticate,
    authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'),
    express.raw({ type: '*/*', limit: '5mb' }),
    async (req, res, next) => {
      try {
        const parsedFile = parseMultipartOrRawFile(req);
        if (!parsedFile) {
          return res.status(400).json({ success: false, error: { code: 'FILE_REQUIRED', message: 'Attachment file is required.' } });
        }
        const data = await expenseService.saveExpenseAttachment(
          req.tenant.companyId,
          req.user.id,
          req.params.id,
          parsedFile.buffer,
          parsedFile.originalname
        );
        return res.status(200).json({ success: true, data, meta: { timestamp: new Date().toISOString(), requestId: req.id || null } });
      } catch (err) {
        return handleErr(res, err, next, req.id || null);
      }
    }
  );

  router.get('/:id/attachment', authMiddleware, authorizeRoles('ADMIN', 'STORE_MANAGER', 'CASHIER'), async (req, res, next) => {
    try {
      const { fullPath, fileName } = await expenseService.getExpenseAttachmentPath(req.tenant.companyId, req.params.id, options.dbPool);
      return res.download(fullPath, fileName);
    } catch (err) {
      return handleErr(res, err, next, req.id || null);
    }
  });

  return router;
}

module.exports = { createExpenseRouter };
