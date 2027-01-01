/**
 * 8it Cafe Cloud POS — Phase 5 Expense Management & Cash Drawer Integration Service
 * Manages admin-configured expense categories/subcategories, daily & monthly expenses,
 * independent approval & payment lifecycles, partial/delayed payments, recurring schedules,
 * secure private receipt attachments, and immutable cashier shift cash-drawer movements.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { pool } = require('../config/database');
const { recordAuditEventTx } = require('./inventory.service');
const { publishEventTx } = require('./realtime-events.service');
const { maybeEnqueueLocalOutboxTx } = require('./hybrid-sync.service');
const { recordReplicaDeltaTx } = require('./replica-delta.service');

async function enqueueExpenseBundleOutboxTx(client, companyId, expenseId) {
  const eRow = (await client.query(`SELECT * FROM expenses WHERE id = $1`, [expenseId])).rows[0];
  if (!eRow) return;
  const payRows = (await client.query(`SELECT * FROM expense_payments WHERE expense_id = $1`, [expenseId])).rows;
  const payIds = payRows.map((p) => p.id);
  const dmRows = payIds.length > 0
    ? (await client.query(`SELECT * FROM cash_drawer_movements WHERE company_id = $1 AND source_id = ANY($2::uuid[])`, [companyId, payIds])).rows
    : [];
  await maybeEnqueueLocalOutboxTx(client, {
    companyId,
    transactionGroupId: expenseId,
    aggregateType: 'EXPENSE',
    aggregateId: expenseId,
    operationType: 'EXPENSE_BUNDLE_SYNC',
    payload: { expense: eRow, payments: payRows, drawerMovements: dmRows }
  });
  await recordReplicaDeltaTx(client, {
    companyId,
    entityType: 'EXPENSE_BUNDLE',
    entityId: expenseId,
    payload: { expense: eRow, payments: payRows, drawerMovements: dmRows }
  });
}

class ExpenseError extends Error {
  constructor(message, code = 'EXPENSE_ERROR', statusCode = 400) {
    super(message);
    this.name = 'ExpenseError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function toMoney(n) {
  return round2(n || 0).toFixed(2);
}

const VALID_EXPENSE_CLASSES = ['OPERATING', 'UTILITY', 'PAYROLL', 'RENT', 'MAINTENANCE', 'MARKETING', 'CAPITAL', 'OTHER'];
const VALID_PAYMENT_METHODS = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'OTHER'];
const VALID_PAYMENT_SOURCES = ['POS_CASH_DRAWER', 'OWNER_CASH', 'BUSINESS_BANK', 'PETTY_CASH', 'OTHER'];

// ============================================================================
// 1. EXPENSE CATEGORIES & SUBCATEGORIES
// ============================================================================

async function listExpenseCategories(companyId, filters = {}) {
  const { activeOnly, cashierAllowed, locationId, search } = filters || {};
  const conditions = ['ec.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (activeOnly === true || activeOnly === 'true') {
    conditions.push('ec.is_active = TRUE');
  }
  if (cashierAllowed === true || cashierAllowed === 'true') {
    conditions.push('ec.cashier_allowed = TRUE');
  }
  if (locationId) {
    conditions.push(`(ec.location_id IS NULL OR ec.location_id = $${idx++})`);
    params.push(locationId);
  }
  if (search) {
    conditions.push(`(ec.name ILIKE $${idx} OR ec.code ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const res = await pool.query(
    `SELECT ec.*, p.name AS parent_name, sl.name AS location_name
     FROM expense_categories ec
     LEFT JOIN expense_categories p ON ec.parent_id = p.id
     LEFT JOIN stock_locations sl ON ec.location_id = sl.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ec.parent_id NULLS FIRST, ec.name ASC`,
    params
  );
  return res.rows;
}

async function createExpenseCategory(companyId, userId, payload) {
  const {
    name,
    code,
    description = null,
    parentId = null,
    locationId = null,
    expenseClass = 'OPERATING',
    cashierAllowed = true,
    requiresApproval = false,
    autoApproveLimit = null,
    allowedPaymentMethods = ['CASH', 'UPI', 'CARD', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT']
  } = payload || {};

  if (!name || !String(name).trim() || !code || !String(code).trim()) {
    throw new ExpenseError('Category name and code are required.', 'VALIDATION_ERROR', 400);
  }
  const normalizedClass = String(expenseClass || 'OPERATING').toUpperCase();
  if (!VALID_EXPENSE_CLASSES.includes(normalizedClass)) {
    throw new ExpenseError(`Invalid expenseClass: ${expenseClass}`, 'INVALID_EXPENSE_CLASS', 400);
  }

  try {
    const res = await pool.query(
      `INSERT INTO expense_categories (
         company_id, location_id, parent_id, name, code, description, expense_class,
         cashier_allowed, requires_approval, auto_approve_limit, allowed_payment_methods, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)
       RETURNING *`,
      [
        companyId,
        locationId || null,
        parentId || null,
        String(name).trim(),
        String(code).trim().toUpperCase(),
        description || null,
        normalizedClass,
        Boolean(cashierAllowed),
        Boolean(requiresApproval),
        autoApproveLimit !== null && autoApproveLimit !== '' ? toMoney(autoApproveLimit) : null,
        JSON.stringify(allowedPaymentMethods),
        userId
      ]
    );
    return res.rows[0];
  } catch (err) {
    if (err.code === '23505') {
      throw new ExpenseError(`Expense category with code "${code}" already exists.`, 'DUPLICATE_CATEGORY', 409);
    }
    throw err;
  }
}

async function updateExpenseCategory(companyId, categoryId, payload) {
  const curRes = await pool.query(
    'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
    [categoryId, companyId]
  );
  if (curRes.rows.length === 0) {
    throw new ExpenseError('Expense category not found.', 'NOT_FOUND', 404);
  }
  const c = curRes.rows[0];

  const name = payload.name !== undefined ? String(payload.name).trim() : c.name;
  const description = payload.description !== undefined ? payload.description : c.description;
  const expenseClass = payload.expenseClass !== undefined ? String(payload.expenseClass).toUpperCase() : c.expense_class;
  const cashierAllowed = payload.cashierAllowed !== undefined ? Boolean(payload.cashierAllowed) : c.cashier_allowed;
  const requiresApproval = payload.requiresApproval !== undefined ? Boolean(payload.requiresApproval) : c.requires_approval;
  const autoApproveLimit = payload.autoApproveLimit !== undefined
    ? (payload.autoApproveLimit !== null && payload.autoApproveLimit !== '' ? toMoney(payload.autoApproveLimit) : null)
    : c.auto_approve_limit;
  const allowedPaymentMethods = payload.allowedPaymentMethods !== undefined
    ? JSON.stringify(payload.allowedPaymentMethods)
    : JSON.stringify(c.allowed_payment_methods || []);
  const isActive = payload.isActive !== undefined ? Boolean(payload.isActive) : c.is_active;

  const res = await pool.query(
    `UPDATE expense_categories
     SET name = $1, description = $2, expense_class = $3, cashier_allowed = $4,
         requires_approval = $5, auto_approve_limit = $6, allowed_payment_methods = $7::jsonb,
         is_active = $8, updated_at = clock_timestamp()
     WHERE id = $9 AND company_id = $10
     RETURNING *`,
    [name, description, expenseClass, cashierAllowed, requiresApproval, autoApproveLimit, allowedPaymentMethods, isActive, categoryId, companyId]
  );
  return res.rows[0];
}

async function seedStarterExpenseCategories(companyId, userId) {
  const starters = [
    ['Salaries & Wages', 'SALARIES', 'PAYROLL', 'Staff salaries, wages, and overtime', false, true],
    ['Rent', 'RENT', 'RENT', 'Premises rent and lease charges', false, true],
    ['Electricity', 'ELECTRICITY', 'UTILITY', 'Electricity utility bills', false, true],
    ['Water', 'WATER', 'UTILITY', 'Water utility bills', false, false],
    ['Cooking Gas & Fuel', 'GAS_FUEL', 'UTILITY', 'LPG cylinders, piped gas, and generator fuel', true, false],
    ['Internet & Telephone', 'INTERNET_PHONE', 'UTILITY', 'Broadband, Wi-Fi, and phone recharges', true, false],
    ['Cleaning & Hygiene', 'CLEANING', 'OPERATING', 'Sanitation, detergents, and cleaning supplies', true, false],
    ['Maintenance & Repairs', 'MAINTENANCE', 'MAINTENANCE', 'Equipment servicing and minor repairs', true, true],
    ['Marketing & Advertising', 'MARKETING', 'MARKETING', 'Promotions, flyers, and online ads', false, true],
    ['Transportation', 'TRANSPORT', 'OPERATING', 'Local delivery, fuel, and logistics', true, false],
    ['Software & Subscriptions', 'SOFTWARE', 'OPERATING', 'POS, SaaS, and digital subscriptions', false, true],
    ['Licences & Professional Fees', 'LICENCES', 'OPERATING', 'FSSAI, municipal, accounting, and legal fees', false, true],
    ['Other Operating Expenses', 'OTHER_OP', 'OTHER', 'Miscellaneous daily restaurant expenses', true, false]
  ];

  for (const [name, code, expenseClass, description, cashierAllowed, requiresApproval] of starters) {
    await pool.query(
      `INSERT INTO expense_categories (
         company_id, name, code, expense_class, description, cashier_allowed, requires_approval, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (company_id, UPPER(code)) DO NOTHING`,
      [companyId, name, code, expenseClass, description, cashierAllowed, requiresApproval, userId]
    );
  }
  return await listExpenseCategories(companyId);
}

// ============================================================================
// 2. PAYMENT & CASH DRAWER HELPER (TX-SAFE)
// ============================================================================

async function recordExpensePaymentTx(client, {
  companyId,
  userId,
  expense,
  amount,
  paymentDate = null,
  paymentMethod = 'CASH',
  paymentSource = 'POS_CASH_DRAWER',
  shiftId = null,
  referenceNumber = null,
  notes = null,
  idempotencyKey = null
}) {
  const payAmt = round2(amount);
  if (payAmt <= 0) {
    throw new ExpenseError('Payment amount must be greater than zero.', 'INVALID_AMOUNT', 400);
  }

  const normMethod = String(paymentMethod || 'CASH').toUpperCase();
  const normSource = String(paymentSource || 'POS_CASH_DRAWER').toUpperCase();
  if (!VALID_PAYMENT_METHODS.includes(normMethod)) {
    throw new ExpenseError(`Invalid payment method: ${paymentMethod}`, 'INVALID_PAYMENT_METHOD', 400);
  }
  if (!VALID_PAYMENT_SOURCES.includes(normSource)) {
    throw new ExpenseError(`Invalid payment source: ${paymentSource}`, 'INVALID_PAYMENT_SOURCE', 400);
  }

  if (idempotencyKey) {
    const existing = await client.query(
      `SELECT * FROM expense_payments WHERE company_id = $1 AND idempotency_key = $2`,
      [companyId, idempotencyKey]
    );
    if (existing.rows.length > 0) {
      return { payment: existing.rows[0], idempotentReplay: true };
    }
  }

  if (['REJECTED', 'CANCELLED'].includes(expense.approval_status)) {
    throw new ExpenseError('Cannot record payment against a rejected or cancelled expense.', 'INVALID_EXPENSE_STATUS', 400);
  }

  const remaining = round2(Number(expense.amount) - Number(expense.paid_amount || 0));
  if (payAmt > remaining + 0.001) {
    throw new ExpenseError(
      `Payment amount (₹${payAmt.toFixed(2)}) exceeds remaining payable balance (₹${remaining.toFixed(2)}).`,
      'OVERPAYMENT_NOT_ALLOWED',
      400
    );
  }

  let resolvedShiftId = null;
  if (normSource === 'POS_CASH_DRAWER') {
    let shiftRow = null;
    if (shiftId) {
      const sRes = await client.query(
        'SELECT * FROM cashier_shifts WHERE id = $1 AND company_id = $2 FOR UPDATE',
        [shiftId, companyId]
      );
      shiftRow = sRes.rows[0] || null;
    } else {
      const sRes = await client.query(
        `SELECT * FROM cashier_shifts
         WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`,
        [companyId, userId]
      );
      shiftRow = sRes.rows[0] || null;
    }

    if (!shiftRow || shiftRow.status !== 'OPEN') {
      throw new ExpenseError(
        'An active OPEN cashier shift is required for POS cash drawer expense payments. Closed shifts cannot be modified.',
        'SHIFT_CLOSED_OR_MISSING',
        409
      );
    }
    resolvedShiftId = shiftRow.id;
  }

  const payRes = await client.query(
    `INSERT INTO expense_payments (
       company_id, expense_id, payment_date, amount, payment_method, payment_source,
       shift_id, reference_number, notes, idempotency_key, status, recorded_by
     ) VALUES ($1, $2, COALESCE($3::date, CURRENT_DATE), $4, $5, $6, $7, $8, $9, $10, 'POSTED', $11)
     RETURNING *`,
    [
      companyId, expense.id, paymentDate || null, toMoney(payAmt),
      normMethod, normSource, resolvedShiftId,
      referenceNumber || null, notes || null, idempotencyKey || null, userId
    ]
  );
  const payment = payRes.rows[0];

  if (normSource === 'POS_CASH_DRAWER' && resolvedShiftId) {
    await client.query(
      `INSERT INTO cash_drawer_movements (
         company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
       ) VALUES ($1, $2, 'EXPENSE_OUTFLOW', $3, 'EXPENSE_PAYMENT', $4, $5, $6, $7)`,
      [
        companyId, resolvedShiftId, toMoney(payAmt), payment.id,
        expense.expense_number, `Drawer expense: ${expense.description}`, userId
      ]
    );
  }

  const newPaid = round2(Number(expense.paid_amount || 0) + payAmt);
  const nextPayStatus = newPaid >= Number(expense.amount) - 0.001 ? 'PAID' : 'PARTIALLY_PAID';

  await client.query(
    `UPDATE expenses
     SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp()
     WHERE id = $3`,
    [toMoney(newPaid), nextPayStatus, expense.id]
  );

  await recordAuditEventTx(client, {
    companyId,
    userId,
    action: 'EXPENSE_PAYMENT_RECORDED',
    entityType: 'EXPENSE_PAYMENT',
    entityId: payment.id,
    newValues: {
      expenseId: expense.id,
      amount: toMoney(payAmt),
      paymentMethod: normMethod,
      paymentSource: normSource,
      shiftId: resolvedShiftId
    }
  });

  await publishEventTx(client, {
    companyId,
    eventType: 'expense.updated',
    aggregateId: expense.id,
    payload: { action: 'payment_recorded', expenseId: expense.id, paymentStatus: nextPayStatus }
  });

  return { payment, idempotentReplay: false };
}

// ============================================================================
// 3. EXPENSE LIFECYCLE (CREATE, APPROVE/REJECT, CORRECT, PAYMENTS, REVERSE)
// ============================================================================

async function createExpense(companyId, userId, roleCode, payload, idempotencyKey = null) {
  const {
    categoryId,
    subcategoryId = null,
    locationId = null,
    description,
    amount,
    incurredDate = null,
    vendorPayee = null,
    referenceNumber = null,
    notes = null,
    saveAsDraft = false,
    submitForApproval = false,
    // Optional immediate payment
    paymentAmount = null,
    paymentDate = null,
    paymentMethod = 'CASH',
    paymentSource = 'POS_CASH_DRAWER',
    shiftId = null,
    dueDate = null,
    supplierId = null
  } = payload || {};

  if (!categoryId || !description || !String(description).trim() || !amount || Number(amount) <= 0) {
    throw new ExpenseError('categoryId, description, and positive amount are required.', 'VALIDATION_ERROR', 400);
  }

  const normRole = String(roleCode || '').toUpperCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    if (idempotencyKey) {
      const dupPay = await client.query(
        'SELECT expense_id FROM expense_payments WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1',
        [companyId, idempotencyKey]
      );
      if (dupPay.rows.length > 0) {
        const existingExp = await client.query('SELECT * FROM expenses WHERE id = $1 AND company_id = $2', [dupPay.rows[0].expense_id, companyId]);
        if (existingExp.rows.length > 0) {
          await client.query('ROLLBACK');
          return existingExp.rows[0];
        }
      }
    }

    const catRes = await client.query(
      'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
      [categoryId, companyId]
    );
    if (catRes.rows.length === 0) {
      throw new ExpenseError('Expense category not found.', 'INVALID_CATEGORY', 404);
    }
    const cat = catRes.rows[0];
    if (!cat.is_active) {
      throw new ExpenseError('Selected expense category is inactive.', 'CATEGORY_INACTIVE', 400);
    }

    let subCat = null;
    if (subcategoryId) {
      const subRes = await client.query(
        'SELECT * FROM expense_categories WHERE id = $1 AND company_id = $2',
        [subcategoryId, companyId]
      );
      if (subRes.rows.length === 0) {
        throw new ExpenseError('Expense subcategory not found.', 'INVALID_SUBCATEGORY', 404);
      }
      subCat = subRes.rows[0];
    }

    let approvalStatus = 'APPROVED';
    if (saveAsDraft) {
      approvalStatus = 'DRAFT';
    } else if (normRole === 'CASHIER') {
      const overLimit = cat.auto_approve_limit !== null && Number(amount) > Number(cat.auto_approve_limit);
      approvalStatus = (cat.requires_approval || overLimit || submitForApproval) ? 'PENDING_APPROVAL' : 'APPROVED';
    } else if (submitForApproval) {
      approvalStatus = 'PENDING_APPROVAL';
    }

    let resolvedSupplierId = supplierId || null;
    let resolvedVendorPayee = vendorPayee ? String(vendorPayee).trim() : null;
    if (resolvedSupplierId) {
      const supRes = await client.query(
        'SELECT id, name FROM suppliers WHERE id = $1 AND company_id = $2',
        [resolvedSupplierId, companyId]
      );
      if (supRes.rows.length === 0) {
        throw new ExpenseError('Supplier not found.', 'INVALID_SUPPLIER', 404);
      }
      if (!resolvedVendorPayee) {
        resolvedVendorPayee = supRes.rows[0].name;
      }
    }

    const expenseNumber = `EXP-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    const insRes = await client.query(
      `INSERT INTO expenses (
         company_id, location_id, expense_number,
         category_id, category_name_snapshot, subcategory_id, subcategory_name_snapshot, expense_class_snapshot,
         description, amount, paid_amount, incurred_date, due_date, supplier_id, vendor_payee, reference_number, notes,
         approval_status, payment_status, recorded_by, approved_by, approved_at
       ) VALUES (
         $1, $2, $3,
         $4, $5, $6, $7, $8,
         $9, $10, 0.00, COALESCE($11::date, CURRENT_DATE), $12::date, $13, $14, $15, $16,
         $17, 'UNPAID', $18,
         $19, $20
       ) RETURNING *`,
      [
        companyId, locationId || null, expenseNumber,
        cat.id, cat.name, subCat ? subCat.id : null, subCat ? subCat.name : null, cat.expense_class,
        String(description).trim(), toMoney(amount), incurredDate || null, dueDate || null,
        resolvedSupplierId, resolvedVendorPayee, referenceNumber || null, notes || null,
        approvalStatus, userId,
        approvalStatus === 'APPROVED' ? userId : null,
        approvalStatus === 'APPROVED' ? new Date() : null
      ]
    );
    const expense = insRes.rows[0];

    let initialPayment = null;
    if (!saveAsDraft && paymentAmount && Number(paymentAmount) > 0) {
      const payRes = await recordExpensePaymentTx(client, {
        companyId,
        userId,
        expense,
        amount: paymentAmount,
        paymentDate: paymentDate || incurredDate || null,
        paymentMethod,
        paymentSource,
        shiftId,
        referenceNumber,
        notes,
        idempotencyKey
      });
      initialPayment = payRes.payment;
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_CREATED',
      entityType: 'EXPENSE',
      entityId: expense.id,
      newValues: { expenseNumber, amount: expense.amount, approvalStatus, category: cat.name }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'expense.updated',
      aggregateId: expense.id,
      payload: { action: 'expense_created', expenseId: expense.id, approvalStatus }
    });

    await enqueueExpenseBundleOutboxTx(client, companyId, expense.id);

    await client.query('COMMIT');
    const finalRes = await pool.query('SELECT * FROM expenses WHERE id = $1', [expense.id]);
    return { ...finalRes.rows[0], initialPayment };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reviewExpense(companyId, userId, expenseId, { decision, reason = null }) {
  if (!['APPROVED', 'REJECTED', 'CANCELLED'].includes(decision)) {
    throw new ExpenseError('Decision must be APPROVED, REJECTED, or CANCELLED.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const exp = eRes.rows[0];

    if (decision === 'REJECTED' || decision === 'CANCELLED') {
      if (!reason || !String(reason).trim()) {
        throw new ExpenseError('A reason is required when rejecting or cancelling an expense.', 'REASON_REQUIRED', 400);
      }
    }

    const upRes = await client.query(
      `UPDATE expenses
       SET approval_status = $1::varchar,
           approved_by = CASE WHEN $1::text = 'APPROVED' THEN $2::uuid ELSE approved_by END,
           approved_at = CASE WHEN $1::text = 'APPROVED' THEN clock_timestamp() ELSE approved_at END,
           rejection_reason = CASE WHEN $1::text IN ('REJECTED', 'CANCELLED') THEN $3::text ELSE rejection_reason END,
           updated_at = clock_timestamp()
       WHERE id = $4::uuid
       RETURNING *`,
      [decision, userId, reason || null, expenseId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: `EXPENSE_${decision}`,
      entityType: 'EXPENSE',
      entityId: expenseId,
      newValues: { decision, reason: reason || null, paidAmountPreserved: exp.paid_amount }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'expense.updated',
      aggregateId: expenseId,
      payload: { action: `expense_${decision.toLowerCase()}`, expenseId }
    });

    await enqueueExpenseBundleOutboxTx(client, companyId, expenseId);

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function correctExpense(companyId, userId, roleCode, expenseId, payload) {
  const normRole = String(roleCode || '').toUpperCase();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const exp = eRes.rows[0];

    if (normRole === 'CASHIER' && exp.approval_status !== 'DRAFT') {
      throw new ExpenseError('Cashiers can only edit DRAFT expenses.', 'FORBIDDEN', 403);
    }
    if (exp.approval_status === 'APPROVED' && (!payload.correctionReason || !String(payload.correctionReason).trim())) {
      throw new ExpenseError('Correction reason is required to modify an approved expense.', 'REASON_REQUIRED', 400);
    }

    const newAmount = payload.amount !== undefined ? round2(payload.amount) : Number(exp.amount);
    if (newAmount < Number(exp.paid_amount || 0)) {
      throw new ExpenseError('Corrected amount cannot be less than already posted payments.', 'VALIDATION_ERROR', 400);
    }

    const nextPayStatus = Number(exp.paid_amount || 0) >= newAmount - 0.001
      ? 'PAID'
      : (Number(exp.paid_amount || 0) > 0 ? 'PARTIALLY_PAID' : 'UNPAID');

    const upRes = await client.query(
      `UPDATE expenses
       SET description = COALESCE($1, description),
           amount = $2,
           payment_status = $3,
           vendor_payee = COALESCE($4, vendor_payee),
           notes = COALESCE($5, notes),
           correction_reason = COALESCE($6, correction_reason),
           updated_at = clock_timestamp()
       WHERE id = $7
       RETURNING *`,
      [
        payload.description || null,
        toMoney(newAmount),
        nextPayStatus,
        payload.vendorPayee || null,
        payload.notes || null,
        payload.correctionReason || null,
        expenseId
      ]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_CORRECTED',
      entityType: 'EXPENSE',
      entityId: expenseId,
      oldValues: { amount: exp.amount, description: exp.description },
      newValues: { amount: toMoney(newAmount), description: upRes.rows[0].description, reason: payload.correctionReason }
    });

    await enqueueExpenseBundleOutboxTx(client, companyId, expenseId);

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function recordExpensePayment(companyId, userId, expenseId, payload, idempotencyKey = null) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const eRes = await client.query(
      'SELECT * FROM expenses WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [expenseId, companyId]
    );
    if (eRes.rows.length === 0) {
      throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
    }
    const res = await recordExpensePaymentTx(client, {
      companyId,
      userId,
      expense: eRes.rows[0],
      amount: payload.amount,
      paymentDate: payload.paymentDate || null,
      paymentMethod: payload.paymentMethod || 'CASH',
      paymentSource: payload.paymentSource || 'POS_CASH_DRAWER',
      shiftId: payload.shiftId || null,
      referenceNumber: payload.referenceNumber || null,
      notes: payload.notes || null,
      idempotencyKey: idempotencyKey || payload.idempotencyKey || null
    });
    await enqueueExpenseBundleOutboxTx(client, companyId, expenseId);
    await client.query('COMMIT');
    return res;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reverseExpensePayment(companyId, userId, paymentId, { reason }) {
  if (!reason || !String(reason).trim()) {
    throw new ExpenseError('Reversal reason is required.', 'REASON_REQUIRED', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM expense_payments WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [paymentId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new ExpenseError('Expense payment not found.', 'NOT_FOUND', 404);
    }
    const pay = pRes.rows[0];
    if (pay.status === 'REVERSED') {
      throw new ExpenseError('This payment has already been reversed.', 'ALREADY_REVERSED', 409);
    }

    const eRes = await client.query('SELECT * FROM expenses WHERE id = $1 FOR UPDATE', [pay.expense_id]);
    const exp = eRes.rows[0];

    await client.query(
      `UPDATE expense_payments
       SET status = 'REVERSED', reversed_by = $1, reversed_at = clock_timestamp(), reversal_reason = $2
       WHERE id = $3`,
      [userId, reason.trim(), paymentId]
    );

    if (pay.payment_source === 'POS_CASH_DRAWER' && pay.shift_id) {
      await client.query(
        `INSERT INTO cash_drawer_movements (
           company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
         ) VALUES ($1, $2, 'EXPENSE_REVERSAL_INFLOW', $3, 'EXPENSE_REVERSAL', $4, $5, $6, $7)`,
        [companyId, pay.shift_id, pay.amount, paymentId, exp.expense_number, `Reversal: ${reason}`, userId]
      );
    }

    const newPaid = Math.max(round2(Number(exp.paid_amount) - Number(pay.amount)), 0);
    const nextPayStatus = newPaid >= Number(exp.amount) - 0.001
      ? 'PAID'
      : (newPaid > 0 ? 'PARTIALLY_PAID' : 'UNPAID');

    await client.query(
      'UPDATE expenses SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp() WHERE id = $3',
      [toMoney(newPaid), nextPayStatus, exp.id]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'EXPENSE_PAYMENT_REVERSED',
      entityType: 'EXPENSE_PAYMENT',
      entityId: paymentId,
      newValues: { expenseId: exp.id, amount: pay.amount, reason }
    });

    await enqueueExpenseBundleOutboxTx(client, companyId, exp.id);

    await client.query('COMMIT');
    return { reversed: true, paymentId, newPaidAmount: toMoney(newPaid), paymentStatus: nextPayStatus };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 4. RECURRING SCHEDULES
// ============================================================================

async function listRecurringSchedules(companyId) {
  const res = await pool.query(
    `SELECT rs.*, ec.name AS category_name, sl.name AS location_name
     FROM recurring_expense_schedules rs
     JOIN expense_categories ec ON rs.category_id = ec.id
     LEFT JOIN stock_locations sl ON rs.location_id = sl.id
     WHERE rs.company_id = $1
     ORDER BY rs.next_due_date ASC`,
    [companyId]
  );
  return res.rows;
}

async function createRecurringSchedule(companyId, userId, payload) {
  const { categoryId, subcategoryId, locationId, title, description, vendorPayee, expectedAmount, frequency = 'MONTHLY', nextDueDate, reminderDaysBefore = 3 } = payload || {};
  if (!categoryId || !title || !expectedAmount || !nextDueDate) {
    throw new ExpenseError('categoryId, title, expectedAmount, and nextDueDate are required.', 'VALIDATION_ERROR', 400);
  }
  const res = await pool.query(
    `INSERT INTO recurring_expense_schedules (
       company_id, location_id, category_id, subcategory_id, title, description, vendor_payee,
       expected_amount, frequency, next_due_date, reminder_days_before, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11, $12)
     RETURNING *`,
    [
      companyId, locationId || null, categoryId, subcategoryId || null,
      title.trim(), description || title.trim(), vendorPayee || null,
      toMoney(expectedAmount), frequency, nextDueDate, Number(reminderDaysBefore || 3), userId
    ]
  );
  return res.rows[0];
}

function advanceDateByFrequency(dateVal, frequency) {
  const isoDate = dateVal instanceof Date
    ? `${dateVal.getFullYear()}-${String(dateVal.getMonth() + 1).padStart(2, '0')}-${String(dateVal.getDate()).padStart(2, '0')}`
    : String(dateVal).slice(0, 10);
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (frequency === 'DAILY') d.setUTCDate(d.getUTCDate() + 1);
  else if (frequency === 'WEEKLY') d.setUTCDate(d.getUTCDate() + 7);
  else if (frequency === 'MONTHLY') d.setUTCMonth(d.getUTCMonth() + 1);
  else if (frequency === 'QUARTERLY') d.setUTCMonth(d.getUTCMonth() + 3);
  else if (frequency === 'YEARLY') d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

async function generateDueRecurringDrafts(companyId, userId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dueRes = await client.query(
      `SELECT rs.*, ec.name AS category_name, ec.expense_class
       FROM recurring_expense_schedules rs
       JOIN expense_categories ec ON rs.category_id = ec.id
       WHERE rs.company_id = $1 AND rs.is_active = TRUE AND rs.next_due_date <= CURRENT_DATE
       FOR UPDATE OF rs`,
      [companyId]
    );

    const created = [];
    for (const rs of dueRes.rows) {
      const periodKey = rs.next_due_date instanceof Date
        ? `${rs.next_due_date.getFullYear()}-${String(rs.next_due_date.getMonth() + 1).padStart(2, '0')}-${String(rs.next_due_date.getDate()).padStart(2, '0')}`
        : String(rs.next_due_date).slice(0, 10);
      const expenseNumber = `REC-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

      const ins = await client.query(
        `INSERT INTO expenses (
           company_id, location_id, expense_number,
           category_id, category_name_snapshot, expense_class_snapshot,
           description, amount, paid_amount, incurred_date, vendor_payee,
           approval_status, payment_status, recurring_schedule_id, recurrence_period_key, recorded_by
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, 0.00, $9::date, $10,
           'PENDING_APPROVAL', 'UNPAID', $11, $12, $13
         )
         ON CONFLICT (company_id, recurring_schedule_id, recurrence_period_key)
         WHERE recurring_schedule_id IS NOT NULL AND recurrence_period_key IS NOT NULL
         DO NOTHING
         RETURNING *`,
        [
          companyId, rs.location_id, expenseNumber,
          rs.category_id, rs.category_name, rs.expense_class,
          rs.description || rs.title, rs.expected_amount, rs.next_due_date, rs.vendor_payee,
          rs.id, periodKey, userId
        ]
      );

      if (ins.rows.length > 0) {
        created.push(ins.rows[0]);
        await enqueueExpenseBundleOutboxTx(client, companyId, ins.rows[0].id);
      }

      const nextDue = advanceDateByFrequency(periodKey, rs.frequency);
      await client.query(
        `UPDATE recurring_expense_schedules
         SET next_due_date = $1::date, last_generated_period = $2, updated_at = clock_timestamp()
         WHERE id = $3`,
        [nextDue, periodKey, rs.id]
      );
    }

    await client.query('COMMIT');
    return created;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 5. SECURE PRIVATE EXPENSE ATTACHMENTS
// ============================================================================

const ATTACHMENTS_ROOT = path.resolve(__dirname, '../../uploads/expense-attachments');

async function saveExpenseAttachment(companyId, userId, expenseId, fileBuffer, originalName, mimeType = 'application/octet-stream') {
  const eRes = await pool.query('SELECT id FROM expenses WHERE id = $1 AND company_id = $2', [expenseId, companyId]);
  if (eRes.rows.length === 0) {
    throw new ExpenseError('Expense not found.', 'NOT_FOUND', 404);
  }
  const dir = path.join(ATTACHMENTS_ROOT, companyId);
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(originalName || '').slice(0, 10) || '.bin';
  const safeKey = `${expenseId}-${crypto.randomUUID()}${ext}`;
  const fullPath = path.join(dir, safeKey);
  fs.writeFileSync(fullPath, fileBuffer);

  const fileSha256 = crypto.createHash('sha256').update(fileBuffer).digest('hex');
  const fileSizeBytes = fileBuffer.length;

  const gwRes = await pool.query(
    `SELECT gateway_id, outlet_id FROM local_gateway_state WHERE id = 1 AND company_id = $1`,
    [companyId]
  ).catch(() => ({ rows: [] }));

  const isLocalGateway = gwRes.rows.length > 0;
  const syncStatus = isLocalGateway ? 'PENDING_UPLOAD' : 'NONE';

  const res = await pool.query(
    `UPDATE expenses
     SET attachment_key = $1,
         attachment_name = $2,
         attachment_sync_status = $3,
         updated_at = clock_timestamp()
     WHERE id = $4 AND company_id = $5
     RETURNING id, attachment_key, attachment_name, attachment_sync_status`,
    [safeKey, path.basename(originalName || 'receipt'), syncStatus, expenseId, companyId]
  );

  if (isLocalGateway) {
    const gw = gwRes.rows[0];
    await pool.query(
      `INSERT INTO expense_attachment_sync_queue (
         company_id, outlet_id, gateway_id, expense_id, local_file_path,
         mime_type, file_size_bytes, file_sha256, cloud_object_key, upload_status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'PENDING')`,
      [
        companyId,
        gw.outlet_id,
        gw.gateway_id,
        expenseId,
        fullPath,
        mimeType || 'application/octet-stream',
        fileSizeBytes,
        fileSha256,
        safeKey
      ]
    );
  }

  return res.rows[0];
}

async function getExpenseAttachmentPath(companyId, expenseId, dbPool = pool) {
  const res = await (dbPool || pool).query(
    'SELECT attachment_key, attachment_name FROM expenses WHERE id = $1 AND company_id = $2',
    [expenseId, companyId]
  );
  if (res.rows.length === 0 || !res.rows[0].attachment_key) {
    throw new ExpenseError('Attachment not found.', 'NOT_FOUND', 404);
  }
  const safeKey = path.basename(res.rows[0].attachment_key);
  const fullPath = path.join(ATTACHMENTS_ROOT, companyId, safeKey);
  if (!fs.existsSync(fullPath)) {
    throw new ExpenseError('Attachment file missing on storage.', 'NOT_FOUND', 404);
  }
  return { fullPath, fileName: res.rows[0].attachment_name || safeKey };
}

// ============================================================================
// 6. EXPENSE DASHBOARD, REPORTS & CSV EXPORT
// ============================================================================

async function getExpenseDashboardAndReport(companyId, filters = {}) {
  const {
    preset = 'month',
    dateFrom,
    dateTo,
    categoryId,
    locationId,
    paymentMethod,
    recordedBy,
    approvalStatus,
    paymentStatus,
    search
  } = filters || {};

  const conditions = ['e.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (dateFrom) {
    conditions.push(`e.incurred_date >= $${idx++}::date`);
    params.push(dateFrom);
  } else if (preset === 'today') {
    conditions.push('e.incurred_date = CURRENT_DATE');
  } else if (preset === 'yesterday') {
    conditions.push("e.incurred_date = CURRENT_DATE - INTERVAL '1 day'");
  } else if (preset === 'week') {
    conditions.push("e.incurred_date >= DATE_TRUNC('week', CURRENT_DATE)");
  } else if (preset === 'month') {
    conditions.push("e.incurred_date >= DATE_TRUNC('month', CURRENT_DATE)");
  } else if (preset === 'year') {
    conditions.push("e.incurred_date >= DATE_TRUNC('year', CURRENT_DATE)");
  }

  if (dateTo) {
    conditions.push(`e.incurred_date <= $${idx++}::date`);
    params.push(dateTo);
  }
  if (categoryId) {
    conditions.push(`e.category_id = $${idx++}`);
    params.push(categoryId);
  }
  if (locationId) {
    conditions.push(`e.location_id = $${idx++}`);
    params.push(locationId);
  }
  if (recordedBy) {
    conditions.push(`e.recorded_by = $${idx++}`);
    params.push(recordedBy);
  }
  if (approvalStatus) {
    conditions.push(`e.approval_status = $${idx++}`);
    params.push(approvalStatus);
  }
  if (paymentStatus) {
    conditions.push(`e.payment_status = $${idx++}`);
    params.push(paymentStatus);
  }
  if (paymentMethod) {
    conditions.push(`EXISTS (SELECT 1 FROM expense_payments ep WHERE ep.expense_id = e.id AND ep.status = 'POSTED' AND ep.payment_method = $${idx++})`);
    params.push(paymentMethod);
  }
  if (search) {
    conditions.push(`(e.description ILIKE $${idx} OR e.expense_number ILIKE $${idx} OR COALESCE(e.vendor_payee, '') ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const [listRes, summaryRes, byCatRes, byMethodRes, byOutletRes, supplierOutflowRes] = await Promise.all([
    pool.query(
      `SELECT e.*, sl.name AS location_name, u.full_name AS recorded_by_name, au.full_name AS approved_by_name
       FROM expenses e
       LEFT JOIN stock_locations sl ON e.location_id = sl.id
       LEFT JOIN users u ON e.recorded_by = u.id
       LEFT JOIN users au ON e.approved_by = au.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY e.incurred_date DESC, e.created_at DESC
       LIMIT 200`,
      params
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date = CURRENT_DATE THEN amount ELSE 0 END), 0) AS today_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date >= DATE_TRUNC('week', CURRENT_DATE) THEN amount ELSE 0 END), 0) AS week_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' AND incurred_date >= DATE_TRUNC('month', CURRENT_DATE) THEN amount ELSE 0 END), 0) AS month_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' THEN paid_amount ELSE 0 END), 0) AS total_paid_approved,
         COALESCE(SUM(CASE WHEN approval_status = 'APPROVED' THEN GREATEST(amount - paid_amount, 0) ELSE 0 END), 0) AS outstanding_liability,
         COUNT(*) FILTER (WHERE approval_status = 'PENDING_APPROVAL')::int AS pending_approval_count
       FROM expenses
       WHERE company_id = $1`,
      [companyId]
    ),
    pool.query(
      `SELECT e.category_id, e.category_name_snapshot AS category_name, SUM(e.amount) AS total_amount, COUNT(*)::int AS count
       FROM expenses e
       WHERE ${conditions.join(' AND ')} AND e.approval_status = 'APPROVED'
       GROUP BY e.category_id, e.category_name_snapshot
       ORDER BY total_amount DESC`,
      params
    ),
    pool.query(
      `SELECT ep.payment_method, ep.payment_source, SUM(ep.amount) AS total_paid, COUNT(*)::int AS count
       FROM expense_payments ep
       JOIN expenses e ON ep.expense_id = e.id
       WHERE ${conditions.join(' AND ')} AND ep.status = 'POSTED'
       GROUP BY ep.payment_method, ep.payment_source
       ORDER BY total_paid DESC`,
      params
    ),
    pool.query(
      `SELECT COALESCE(sl.name, 'Company-Wide (Shared)') AS outlet_name, SUM(e.amount) AS total_amount, COUNT(*)::int AS count
       FROM expenses e
       LEFT JOIN stock_locations sl ON e.location_id = sl.id
       WHERE ${conditions.join(' AND ')} AND e.approval_status = 'APPROVED'
       GROUP BY sl.name
       ORDER BY total_amount DESC`,
      params
    ),
    pool.query(
      `SELECT COALESCE(SUM(amount), 0) AS supplier_payments_total
       FROM supplier_payments
       WHERE company_id = $1 AND payment_date >= DATE_TRUNC('month', CURRENT_DATE)`,
      [companyId]
    )
  ]);

  const sum = summaryRes.rows[0] || {};
  return {
    summary: {
      todayApprovedTotal: toMoney(sum.today_approved),
      weekApprovedTotal: toMoney(sum.week_approved),
      monthApprovedTotal: toMoney(sum.month_approved),
      totalPaidApproved: toMoney(sum.total_paid_approved),
      outstandingLiability: toMoney(sum.outstanding_liability),
      pendingApprovalCount: sum.pending_approval_count || 0,
      supplierPaymentsMonthTotal: toMoney(supplierOutflowRes.rows[0]?.supplier_payments_total || 0)
    },
    byCategory: byCatRes.rows,
    byPaymentMethod: byMethodRes.rows,
    byOutlet: byOutletRes.rows,
    expenses: listRes.rows
  };
}

module.exports = {
  ExpenseError,
  listExpenseCategories,
  createExpenseCategory,
  updateExpenseCategory,
  seedStarterExpenseCategories,
  createExpense,
  reviewExpense,
  correctExpense,
  recordExpensePayment,
  reverseExpensePayment,
  listRecurringSchedules,
  createRecurringSchedule,
  generateDueRecurringDrafts,
  saveExpenseAttachment,
  getExpenseAttachmentPath,
  getExpenseDashboardAndReport
};
