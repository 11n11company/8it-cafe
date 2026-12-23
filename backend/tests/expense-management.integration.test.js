const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_expense_mgmt_32chars';
}

const { createApp } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');

const app = createApp();

let companyId;
let otherCompanyId;
let adminToken;
let cashierToken;
let otherAdminToken;
let cashierUserId;
let shiftId;

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin IN ('29AABCE5555Z1Z5', '29AABCE5556Z1Z6')");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM cash_drawer_movements WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expenses WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recurring_expense_schedules WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM supplier_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchases WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM cashier_shifts WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const c1 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Phase5 Expense Cafe', '29AABCE5555Z1Z5', '9999900055', 'exp@test.local', '101 Exp Rd', 'Bengaluru', 'Karnataka', '29', '560005')
       RETURNING id`
    );
    companyId = c1.rows[0].id;

    const c2 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Other Tenant Cafe', '29AABCE5556Z1Z6', '9999900056', 'other@test.local', '102 Other Rd', 'Bengaluru', 'Karnataka', '29', '560006')
       RETURNING id`
    );
    otherCompanyId = c2.rows[0].id;

    const adminRoleRes = await client.query("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const cashierRoleRes = await client.query("SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1");
    const hash = await bcrypt.hash('TestPass123!', 10);

    const uAdmin = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Expense Admin', TRUE) RETURNING id, company_id, token_version`,
      [companyId, adminRoleRes.rows[0].id, `exp_adm_${Date.now()}`, `exp_adm_${Date.now()}@test.local`, hash]
    );
    const uCashier = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Expense Cashier', TRUE) RETURNING id, company_id, token_version`,
      [companyId, cashierRoleRes.rows[0].id, `exp_csh_${Date.now()}`, `exp_csh_${Date.now()}@test.local`, hash]
    );
    cashierUserId = uCashier.rows[0].id;

    const uOtherAdmin = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Other Admin', TRUE) RETURNING id, company_id, token_version`,
      [otherCompanyId, adminRoleRes.rows[0].id, `exp_oth_${Date.now()}`, `exp_oth_${Date.now()}@test.local`, hash]
    );

    adminToken = signAccessToken({ sub: uAdmin.rows[0].id, companyId, role: 'ADMIN', tokenVersion: uAdmin.rows[0].token_version });
    cashierToken = signAccessToken({ sub: cashierUserId, companyId, role: 'CASHIER', tokenVersion: uCashier.rows[0].token_version });
    otherAdminToken = signAccessToken({ sub: uOtherAdmin.rows[0].id, companyId: otherCompanyId, role: 'ADMIN', tokenVersion: uOtherAdmin.rows[0].token_version });

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
});

test.after(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = [companyId, otherCompanyId].filter(Boolean);
    if (ids.length > 0) {
      await client.query('DELETE FROM cash_drawer_movements WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expenses WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recurring_expense_schedules WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM supplier_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchases WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM cashier_shifts WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }
});

test('Phase 5 Expense Management — 23-Scenario Production Release Gate', async () => {
  // 1. Empty initial expense category state
  const initCats = await request(app).get('/api/v1/expenses/categories').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(initCats.status, 200);
  assert.equal(initCats.body.data.length, 0);

  // 2. Admin optional starter category seeding (idempotent)
  const seed1 = await request(app).post('/api/v1/expenses/categories/seed-starter').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(seed1.status, 200);
  assert.ok(Array.isArray(seed1.body.data) && seed1.body.data.length >= 5);
  const seed2 = await request(app).post('/api/v1/expenses/categories/seed-starter').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(seed2.status, 200);
  assert.equal(seed2.body.data.length, seed1.body.data.length);

  // 3. Admin creates parent category, subcategory, and admin-only category
  const parentCat = await request(app)
    .post('/api/v1/expenses/categories')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      name: 'Kitchen Supplies',
      code: 'KITCHEN_SUPPLIES',
      expenseClass: 'OPERATING',
      cashierAllowed: true,
      requiresApproval: true,
      autoApproveLimit: 500
    });
  assert.equal(parentCat.status, 201);
  const kitchenCatId = parentCat.body.data.id;

  const subCat = await request(app)
    .post('/api/v1/expenses/categories')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      name: 'Ice & Milk',
      code: 'ICE_MILK',
      parentId: kitchenCatId,
      expenseClass: 'OPERATING',
      cashierAllowed: true,
      requiresApproval: false,
      autoApproveLimit: 500
    });
  assert.equal(subCat.status, 201);
  const iceMilkCatId = subCat.body.data.id;

  const adminOnlyCat = await request(app)
    .post('/api/v1/expenses/categories')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      name: 'Shop Rent',
      code: 'SHOP_RENT_ADMIN',
      expenseClass: 'RENT',
      cashierAllowed: false,
      requiresApproval: false
    });
  assert.equal(adminOnlyCat.status, 201);
  const rentCatId = adminOnlyCat.body.data.id;

  // 4. Cashier blocked from creating/modifying categories
  const cshCatFail = await request(app)
    .post('/api/v1/expenses/categories')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({ name: 'Hack Cat' });
  assert.equal(cshCatFail.status, 403);

  // 5. Cashier blocked from recording under admin-only category
  const cshRentFail = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({ categoryId: rentCatId, description: 'Rent attempt', amount: 1000, incurredDate: new Date().toISOString().slice(0, 10) });
  assert.equal(cshRentFail.status, 403);

  // 14. POS_CASH_DRAWER payment requires an open cashier shift
  const noShiftPay = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({
      categoryId: iceMilkCatId,
      description: 'Ice bags',
      amount: 200,
      incurredDate: new Date().toISOString().slice(0, 10),
      paymentMethod: 'CASH',
      paymentSource: 'POS_CASH_DRAWER',
      paymentAmount: 200
    });
  assert.equal(noShiftPay.status, 409);

  // Open cashier shift with 1000 float
  const shiftRes = await pool.query(
    `INSERT INTO cashier_shifts (company_id, cashier_id, opening_float, status)
     VALUES ($1, $2, 1000.00, 'OPEN') RETURNING id`,
    [companyId, cashierUserId]
  );
  shiftId = shiftRes.rows[0].id;

  // 6 & 17. Auto-approved small expense within auto_approve_limit + idempotency
  const idemKey1 = `exp-idem-${Date.now()}`;
  const smallExp1 = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .set('X-Idempotency-Key', idemKey1)
    .send({
      categoryId: iceMilkCatId,
      description: 'Morning Ice',
      amount: 250,
      incurredDate: new Date().toISOString().slice(0, 10),
      paymentMethod: 'CASH',
      paymentSource: 'POS_CASH_DRAWER',
      paymentAmount: 250
    });
  assert.equal(smallExp1.status, 201);
  assert.equal(smallExp1.body.data.approval_status, 'APPROVED');
  assert.equal(smallExp1.body.data.payment_status, 'PAID');

  const smallExpDup = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .set('X-Idempotency-Key', idemKey1)
    .send({
      categoryId: iceMilkCatId,
      description: 'Morning Ice',
      amount: 250,
      incurredDate: new Date().toISOString().slice(0, 10),
      paymentMethod: 'CASH',
      paymentSource: 'POS_CASH_DRAWER',
      paymentAmount: 250
    });
  assert.equal(smallExpDup.status, 201);
  assert.equal(smallExpDup.body.data.id, smallExp1.body.data.id);

  // 7. Pending approval when exceeding auto_approve_limit
  const bigExp = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({
      categoryId: iceMilkCatId,
      description: 'Bulk Dairy Order',
      amount: 1200,
      incurredDate: new Date().toISOString().slice(0, 10)
    });
  assert.equal(bigExp.status, 201);
  assert.equal(bigExp.body.data.approval_status, 'PENDING_APPROVAL');
  assert.equal(bigExp.body.data.payment_status, 'UNPAID');
  const bigExpId = bigExp.body.data.id;

  // 9. Cashier blocked from approving/rejecting
  const cshApproveFail = await request(app)
    .post(`/api/v1/expenses/${bigExpId}/review`)
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({ decision: 'APPROVED' });
  assert.equal(cshApproveFail.status, 403);

  // 8. Admin approves bigExp, and rejects another
  const admApprove = await request(app)
    .post(`/api/v1/expenses/${bigExpId}/review`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'APPROVED' });
  assert.equal(admApprove.status, 200);
  assert.equal(admApprove.body.data.approval_status, 'APPROVED');

  const rejectCandidate = await request(app)
    .post('/api/v1/expenses')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({ categoryId: iceMilkCatId, description: 'Unverified item', amount: 900, incurredDate: new Date().toISOString().slice(0, 10) });
  const rejNoReason = await request(app)
    .post(`/api/v1/expenses/${rejectCandidate.body.data.id}/review`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'REJECTED' });
  assert.equal(rejNoReason.status, 400);
  const rejOk = await request(app)
    .post(`/api/v1/expenses/${rejectCandidate.body.data.id}/review`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ decision: 'REJECTED', reason: 'Duplicate claim' });
  assert.equal(rejOk.status, 200);
  assert.equal(rejOk.body.data.approval_status, 'REJECTED');

  // 10, 11, 12. Partial payments & overpayment guard
  const pay1 = await request(app)
    .post(`/api/v1/expenses/${bigExpId}/payments`)
    .set('Authorization', `Bearer ${adminToken}`)
    .set('X-Idempotency-Key', `pay1-${Date.now()}`)
    .send({ amount: 500, paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK', referenceNumber: 'UTR123' });
  assert.equal(pay1.status, 201);
  assert.equal(Number(pay1.body.data.payment.amount), 500);

  const dashAfterPay1 = await request(app).get('/api/v1/expenses/dashboard').set('Authorization', `Bearer ${adminToken}`);
  const bigAfterPay1 = dashAfterPay1.body.data.expenses.find((e) => e.id === bigExpId);
  assert.equal(bigAfterPay1.payment_status, 'PARTIALLY_PAID');

  const overpay = await request(app)
    .post(`/api/v1/expenses/${bigExpId}/payments`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ amount: 800, paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' });
  assert.equal(overpay.status, 400);

  const pay2 = await request(app)
    .post(`/api/v1/expenses/${bigExpId}/payments`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ amount: 700, paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' });
  assert.equal(pay2.status, 201);

  const dashAfterPay2 = await request(app).get('/api/v1/expenses/dashboard').set('Authorization', `Bearer ${adminToken}`);
  const bigAfterPay2 = dashAfterPay2.body.data.expenses.find((e) => e.id === bigExpId);
  assert.equal(bigAfterPay2.payment_status, 'PAID');

  // 13. Payment reversal restores balance
  const rev = await request(app)
    .post(`/api/v1/expenses/payments/${pay2.body.data.payment.id}/reverse`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ reason: 'Bank transfer bounced' });
  assert.equal(rev.status, 200);
  assert.equal(rev.body.data.paymentStatus, 'PARTIALLY_PAID');

  // 15 & 16. POS_CASH_DRAWER outflow (250) reduces expected_cash_in_drawer (1000 - 250 = 750); UPI/BANK_TRANSFER do not
  const dailySum = await request(app)
    .get('/api/v1/billing/cashier/summary')
    .set('Authorization', `Bearer ${cashierToken}`);
  assert.equal(dailySum.status, 200);
  assert.equal(Number(dailySum.body.data.drawer_expenses.total_outflow), 250);
  assert.equal(Number(dailySum.body.data.expected_cash_in_drawer), 750);

  // 18. Recurring schedule & idempotent due draft generation
  const recCreate = await request(app)
    .post('/api/v1/expenses/recurring')
    .set('Authorization', `Bearer ${adminToken}`)
    .send({
      categoryId: rentCatId,
      title: 'Monthly Cafe Rent',
      expectedAmount: 25000,
      frequency: 'MONTHLY',
      nextDueDate: new Date().toISOString().slice(0, 10)
    });
  assert.equal(recCreate.status, 201);
  const gen1 = await request(app).post('/api/v1/expenses/recurring/generate-due').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(gen1.status, 200);
  assert.equal(gen1.body.data.length, 1);
  const gen2 = await request(app).post('/api/v1/expenses/recurring/generate-due').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(gen2.status, 200);
  assert.equal(gen2.body.data.length, 0);

  // 19. Category rename preserves historical category_name_snapshot
  await request(app)
    .patch(`/api/v1/expenses/categories/${iceMilkCatId}`)
    .set('Authorization', `Bearer ${adminToken}`)
    .send({ name: 'Ice, Milk & Cream' });

  // 20. Private receipt attachment upload & tenant-isolated download
  const attUp = await request(app)
    .post(`/api/v1/expenses/${smallExp1.body.data.id}/attachment`)
    .set('Authorization', `Bearer ${cashierToken}`)
    .attach('file', Buffer.from('fake-receipt-pdf-content'), 'receipt.pdf');
  assert.equal(attUp.status, 200);
  const attDown = await request(app)
    .get(`/api/v1/expenses/${smallExp1.body.data.id}/attachment`)
    .set('Authorization', `Bearer ${adminToken}`);
  assert.equal(attDown.status, 200);
  const attCrossTenant = await request(app)
    .get(`/api/v1/expenses/${smallExp1.body.data.id}/attachment`)
    .set('Authorization', `Bearer ${otherAdminToken}`);
  assert.equal(attCrossTenant.status, 404);

  // 21. Cashier dashboard only sees own recorded expenses (Admin-created rent draft excluded)
  const cshDash = await request(app).get('/api/v1/expenses/dashboard').set('Authorization', `Bearer ${cashierToken}`);
  assert.equal(cshDash.status, 200);
  assert.ok(cshDash.body.data.expenses.every((e) => e.recorded_by === cashierUserId));

  // 22. Supplier payments and inventory stock purchases are reported separately, not double-counted in operating expenses
  const supRes = await pool.query(
    `INSERT INTO suppliers (company_id, name) VALUES ($1, 'Test Dairy Supplier') RETURNING id`,
    [companyId]
  );
  const locRes = await pool.query(
    `INSERT INTO stock_locations (company_id, name, code, is_default) VALUES ($1, 'Main Kitchen', 'MK1', TRUE) RETURNING id`,
    [companyId]
  );
  await pool.query(
    `INSERT INTO stock_purchases (company_id, location_id, supplier_id, purchase_number, status, total_amount, paid_amount, purchase_date, created_by)
     VALUES ($1, $2, $3, 'PO-TEST-001', 'RECEIVED', 5000.00, 3000.00, CURRENT_DATE, $4)`,
    [companyId, locRes.rows[0].id, supRes.rows[0].id, cashierUserId]
  );
  await pool.query(
    `INSERT INTO supplier_payments (company_id, supplier_id, amount, payment_method, payment_date, created_by)
     VALUES ($1, $2, 3000.00, 'BANK_TRANSFER', CURRENT_DATE, $3)`,
    [companyId, supRes.rows[0].id, cashierUserId]
  );

  // 23. Admin dashboard aggregation accuracy (250 + 1200 = 1450 approved expenses; neither 5000 PO nor 3000 supplier payment double-counted)
  const admDash = await request(app).get('/api/v1/expenses/dashboard').set('Authorization', `Bearer ${adminToken}`);
  assert.equal(admDash.status, 200);
  assert.equal(Number(admDash.body.data.summary.supplierPaymentsMonthTotal), 3000);
  assert.equal(Number(admDash.body.data.summary.todayApprovedTotal), 1450);
  assert.ok(admDash.body.data.byCategory.length >= 1);
  const preservedExp = admDash.body.data.expenses.find((e) => e.id === smallExp1.body.data.id);
  assert.equal(preservedExp.category_name_snapshot, 'Ice & Milk');

  // 24. Actual cashier shift closing (closeCashierShift) reflects drawer expense outflow (1000 - 250 = 750 expected)
  const closeShiftRes = await request(app)
    .post('/api/v1/billing/cashier/shift/close')
    .set('Authorization', `Bearer ${cashierToken}`)
    .send({ shiftId, actualCash: 740, notes: 'End of day count' });
  assert.equal(closeShiftRes.status, 200);
  assert.equal(Number(closeShiftRes.body.data.shift.expected_cash), 750);
  assert.equal(Number(closeShiftRes.body.data.shift.actual_cash), 740);
  assert.equal(Number(closeShiftRes.body.data.shift.variance), -10);
  assert.equal(closeShiftRes.body.data.shift.status, 'CLOSED');
});
