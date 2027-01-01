/**
 * Supplier & Vendor Management — Mandatory Acceptance Test (Step 13)
 * Real PostgreSQL + Express routes:
 * - Admin <-> Cashier supplier parity & opening-balance permission guard
 * - Supplier A: Rs.600 Milk purchase (Rs.200 POS Cash Drawer + Rs.400 credit)
 * - Supplier A: Rs.100 operating expense on credit -> Rs.500 outstanding
 * - Overpayment guard (> Rs.500 rejected with 400 OVERPAYMENT_NOT_ALLOWED)
 * - Settle Rs.300 via UPI -> Rs.200 remaining outstanding
 * - Ledger reconciliation, zero duplicate stock/expense/drawer movements
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');

describe('Supplier & Vendor Management — Step 13 Mandatory Acceptance', () => {
  let app;
  let companyId;
  let outletId;
  let locationId;
  let adminUserId;
  let cashierUserId;
  let adminToken;
  let cashierToken;
  let shiftId;

  before(async () => {
    app = createApp({ dbPool: pool });
    const suffix = crypto.randomBytes(4).toString('hex');
    companyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    locationId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();

    const adminRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cashierRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    const hash = await bcrypt.hash('TestPass123!', 10);

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, $2, $3, $4, '32', 'Kerala', '9999999955', 'Test Addr', 'Kottakkal', '676503', TRUE)`,
      [companyId, `Sup Cafe ${suffix}`, `Sup Cafe ${suffix}`, `32SP${companyId.slice(0, 7).toUpperCase()}1Z5`]
    );
    await pool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active) VALUES ($1, $2, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [outletId, companyId]
    );
    await pool.query(
      `INSERT INTO stock_locations (id, company_id, code, name, is_default, is_active)
       VALUES ($1, $2, 'MAIN', 'Main Kitchen', TRUE, TRUE)`,
      [locationId, companyId]
    );

    const adminUsername = `sup_admin_${suffix}`;
    const cashierUsername = `sup_cashier_${suffix}`;
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $3, $4, $6, $8, 'Sup Admin', TRUE, 1),
         ($2, $3, $5, $7, $8, 'Sup Cashier', TRUE, 1)`,
      [adminUserId, cashierUserId, companyId, adminRole, cashierRole, adminUsername, cashierUsername, hash]
    );

    const aLogin = await request(app).post('/api/v1/auth/login').send({ username: adminUsername, password: 'TestPass123!' });
    assert.equal(aLogin.status, 200);
    adminToken = aLogin.body.data.token;

    const cLogin = await request(app).post('/api/v1/auth/login').send({ username: cashierUsername, password: 'TestPass123!' });
    assert.equal(cLogin.status, 200);
    cashierToken = cLogin.body.data.token;

    const shRes = await pool.query(
      `INSERT INTO cashier_shifts (company_id, cashier_id, opening_float, status)
       VALUES ($1, $2, 1000.00, 'OPEN') RETURNING id`,
      [companyId, cashierUserId]
    );
    shiftId = shRes.rows[0].id;
  });

  after(async () => {
    if (companyId) {
      await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]).catch(() => {});
    }
  });

  it('Executes complete Supplier A purchase + credit expense + Rs.300 UPI settlement + ledger reconciliation', async () => {
    // Cashier cannot set opening balance
    const forbiddenOpen = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Blocked Open Bal', openingBalance: 500 });
    assert.equal(forbiddenOpen.status, 403);

    // Admin creates Supplier A
    const supRes = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Supplier A', supplierCategory: 'Dairy products', paymentTerms: 'Net 15 Days' });
    assert.equal(supRes.status, 201);
    const supplierAId = supRes.body.data.id;

    // Verify Supplier A appears in Cashier suppliers list
    const cashSups = await request(app).get('/api/v1/inventory/suppliers').set('Authorization', `Bearer ${cashierToken}`);
    assert.equal(cashSups.status, 200);
    assert.ok(cashSups.body.data.some((s) => s.id === supplierAId));

    // Cashier creates Vendor B -> verify Admin sees Vendor B
    const vendorB = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Vendor B', supplierCategory: 'Other service vendors' });
    assert.equal(vendorB.status, 201);
    const adminSups = await request(app).get('/api/v1/inventory/suppliers').set('Authorization', `Bearer ${adminToken}`);
    assert.ok(adminSups.body.data.some((s) => s.id === vendorB.body.data.id));

    // Create UOM & Milk
    const uomRes = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'L', name: 'Litre', dimension: 'VOLUME', isBase: true });
    assert.equal(uomRes.status, 201);
    const uomId = uomRes.body.data.id;

    const catInv = await request(app)
      .post('/api/v1/inventory/categories')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Dairy', code: 'DAIRY_S13' });
    assert.equal(catInv.status, 201);

    const milkRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sku: 'ING-MILK-S13', name: 'Milk', itemType: 'RAW_MATERIAL', categoryId: catInv.body.data.id, uomId, minimumStock: 2, currentCost: 60 });
    assert.equal(milkRes.status, 201);
    const milkId = milkRes.body.data.id;

    // Purchase Milk Rs.600: pay Rs.200 POS Cash Drawer + Rs.400 credit
    const poRes = await request(app)
      .post('/api/v1/inventory/purchases')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        supplierId: supplierAId,
        locationId,
        status: 'RECEIVED',
        paymentStatus: 'PARTIAL',
        paymentMethod: 'CASH',
        paymentSource: 'POS_CASH_DRAWER',
        paidAmount: 200,
        items: [{ inventoryItemId: milkId, quantity: 10, uomId, unitCost: 60 }]
      });
    assert.equal(poRes.status, 201);

    // Record operating expense Rs.100 on credit against Supplier A
    const expCat = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Delivery & Transport', code: 'DELIV_S13' });
    assert.equal(expCat.status, 201);

    const expRes = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        categoryId: expCat.body.data.id,
        supplierId: supplierAId,
        description: 'Milk Delivery Fee',
        amount: 100,
        paymentAmount: 0
      });
    assert.equal(expRes.status, 201);

    // Verify Supplier A outstanding = Rs.500 (Rs.400 purchase credit + Rs.100 expense credit)
    const ov1 = await request(app).get('/api/v1/inventory/suppliers/overview').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(ov1.status, 200);
    const supA1 = ov1.body.data.suppliers.find((s) => s.id === supplierAId);
    assert.equal(Number(supA1.outstanding_payable), 500);

    // Overpayment guard: paying Rs.600 (> Rs.500) must fail
    const overPay = await request(app)
      .post(`/api/v1/inventory/suppliers/${supplierAId}/payments`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ amount: 600, paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' });
    assert.equal(overPay.status, 400);
    assert.equal(overPay.body.error.code, 'OVERPAYMENT_NOT_ALLOWED');

    // Settle Rs.300 through UPI
    const settleRes = await request(app)
      .post(`/api/v1/inventory/suppliers/${supplierAId}/payments`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ amount: 300, paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK', referenceNumber: 'UTR-S13-300' });
    assert.equal(settleRes.status, 201);

    // Verify remaining outstanding = Rs.200
    const ov2 = await request(app).get('/api/v1/inventory/suppliers/overview').set('Authorization', `Bearer ${adminToken}`);
    const supA2 = ov2.body.data.suppliers.find((s) => s.id === supplierAId);
    assert.equal(Number(supA2.outstanding_payable), 200);

    // Verify Ledger reconciles to Rs.200
    const ledgerRes = await request(app).get(`/api/v1/inventory/suppliers/${supplierAId}/ledger`).set('Authorization', `Bearer ${adminToken}`);
    assert.equal(ledgerRes.status, 200);
    assert.equal(Number(ledgerRes.body.data.currentBalance), 200);

    // Verify Milk inventory = 10L (no duplicate stock) and POS cash drawer outflow = Rs.200
    const ctxRes = await request(app).get('/api/v1/inventory/cashier/context').set('Authorization', `Bearer ${cashierToken}`);
    const milk = ctxRes.body.data.items.find((i) => i.id === milkId);
    assert.equal(Number(milk.total_on_hand ?? milk.current_stock), 10);

    const drawerMovs = await pool.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS total_outflow FROM cash_drawer_movements WHERE company_id = $1 AND shift_id = $2`,
      [companyId, shiftId]
    );
    assert.equal(Number(drawerMovs.rows[0].total_outflow), 200);

    // Verify P&L: operatingExpensesTotal = Rs.100, supplierOutstandingTotal = Rs.100 (purchase remaining), expenseUnpaidTotal = Rs.100
    const pnl = await request(app).get('/api/v1/reports/profitability?preset=today').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(pnl.status, 200);
    assert.equal(Number(pnl.body.data.summary.operatingExpensesTotal), 100);
    assert.equal(Number(pnl.body.data.summary.supplierOutstandingTotal), 100);
    assert.equal(Number(pnl.body.data.summary.expenseUnpaidTotal), 100);
  });
});
