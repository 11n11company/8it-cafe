/**
 * Phase 14 End-to-End Financial Acceptance & Admin-Cashier Parity Integration Test
 * Tests real PostgreSQL + Express routes for:
 * - Admin/Cashier master data parity (categories, suppliers, UOMs, conversions)
 * - Stock purchase Rs.600 (Rs.200 POS Cash Drawer + Rs.400 supplier credit)
 * - Recipe-based sale consuming 2L Milk (COGS Rs.120, Net Sales Rs.500, Gross Profit Rs.380)
 * - Credit operating expense Rs.100 -> Operating Profit Rs.280
 * - UPI settlement of Rs.400 supplier credit without double-counting stock, expense, P&L, or cash drawer
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');

describe('Phase 14: Integrated Inventory, Expenses, Supplier Credit & P&L Acceptance', () => {
  let app;
  let companyId;
  let outletId;
  let locationId;
  let adminUserId;
  let cashierUserId;
  let adminToken;
  let cashierToken;
  let uomLitreId;
  let milkId;
  let supplierId;
  let purchaseId;
  let productId;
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
       VALUES ($1, $2, $3, $4, '32', 'Kerala', '9999999944', 'Test Addr', 'Kottakkal', '676503', TRUE)`,
      [companyId, `P14 Cafe ${suffix}`, `P14 Cafe ${suffix}`, `32P14${companyId.slice(0, 7).toUpperCase()}1Z5`]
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

    const adminUsername = `p14_admin_${suffix}`;
    const cashierUsername = `p14_cashier_${suffix}`;
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $3, $4, $6, $8, 'P14 Admin', TRUE, 1),
         ($2, $3, $5, $7, $8, 'P14 Cashier', TRUE, 1)`,
      [adminUserId, cashierUserId, companyId, adminRole, cashierRole, adminUsername, cashierUsername, hash]
    );

    const aLogin = await request(app).post('/api/v1/auth/login').send({ username: adminUsername, password: 'TestPass123!' });
    assert.equal(aLogin.status, 200);
    adminToken = aLogin.body.data.token;

    const cLogin = await request(app).post('/api/v1/auth/login').send({ username: cashierUsername, password: 'TestPass123!' });
    assert.equal(cLogin.status, 200);
    cashierToken = cLogin.body.data.token;

    // Open cashier shift for POS cash drawer tracking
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

  it('1. Admin-Cashier master data parity for expense categories & inline cashier creation', async () => {
    const adminCat = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Utilities Hidden Flag', code: 'UTIL_P14', cashierAllowed: false });
    assert.equal(adminCat.status, 201);

    const cashierCats = await request(app)
      .get('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${cashierToken}`);
    assert.equal(cashierCats.status, 200);
    assert.ok(cashierCats.body.data.some((c) => c.id === adminCat.body.data.id), 'Cashier must see all active admin expense categories');

    const cashierCreatedCat = await request(app)
      .post('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Ice & Water' });
    assert.equal(cashierCreatedCat.status, 201);

    const adminCats = await request(app)
      .get('/api/v1/expenses/categories')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.ok(adminCats.body.data.some((c) => c.id === cashierCreatedCat.body.data.id), 'Admin must see cashier-created expense category');
  });

  it('2. Executes Phase 14 integrated purchase, sale COGS, credit expense, P&L & UPI settlement', async () => {
    // Create Litre UOM
    const uomRes = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ code: 'L', name: 'Litre', dimension: 'VOLUME', isBase: true });
    assert.equal(uomRes.status, 201);
    uomLitreId = uomRes.body.data.id;

    // Create Ingredient Category (Dairy) & Milk ingredient
    const invCatRes = await request(app)
      .post('/api/v1/inventory/categories')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Dairy', code: 'DAIRY_P14' });
    assert.equal(invCatRes.status, 201);

    const milkRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sku: 'ING-MILK-P14', name: 'Milk', itemType: 'RAW_MATERIAL', categoryId: invCatRes.body.data.id, uomId: uomLitreId, minimumStock: 2, currentCost: 60 });
    assert.equal(milkRes.status, 201);
    milkId = milkRes.body.data.id;

    // Inline supplier creation by cashier
    const supRes = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Dairy Farm Co' });
    assert.equal(supRes.status, 201);
    supplierId = supRes.body.data.id;

    // 2-5. Purchase 10L @ Rs.60 = Rs.600; pay Rs.200 from POS_CASH_DRAWER, Rs.400 credit
    const poRes = await request(app)
      .post('/api/v1/inventory/purchases')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        supplierId,
        locationId,
        status: 'RECEIVED',
        paymentStatus: 'PARTIAL',
        paymentMethod: 'CASH',
        paymentSource: 'POS_CASH_DRAWER',
        paidAmount: 200,
        items: [{ inventoryItemId: milkId, quantity: 10, uomId: uomLitreId, unitCost: 60 }]
      });
    assert.equal(poRes.status, 201);
    purchaseId = poRes.body.data.id;
    assert.equal(Number(poRes.body.data.total_amount), 600);
    assert.equal(Number(poRes.body.data.paid_amount), 200);
    assert.equal(poRes.body.data.payment_status, 'PARTIAL');

    // Create product (Rs.500, tax 0%) + Recipe using 2L Milk
    const brandId = crypto.randomUUID();
    const catId = crypto.randomUUID();
    const taxId = crypto.randomUUID();
    productId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Beverages', TRUE)`, [catId, companyId, brandId]);
    await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, $2, 'Zero GST', 0, 0, 0, 0, TRUE)`, [taxId, companyId]);
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P14-MILK-SPEC', 'Milk Special', 500.00, TRUE, TRUE)`,
      [productId, companyId, brandId, catId, taxId]
    );

    const recRes = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId,
        yieldQuantity: 1,
        activateImmediately: true,
        components: [{ inventoryItemId: milkId, quantity: 2, uomId: uomLitreId }]
      });
    assert.ok([200, 201].includes(recRes.status), `Expected recipe save 200/201, got ${recRes.status}: ${JSON.stringify(recRes.body)}`);

    // Enable inventory tracking after UOM, ingredient, and recipe are configured
    const setupRes = await request(app)
      .post('/api/v1/inventory/setup-activate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true });
    assert.equal(setupRes.status, 200, `setup-activate failed: ${JSON.stringify(setupRes.body)}`);

    // 6-8. Sell product for Rs.500 net sales (consuming 2L Milk = Rs.120 COGS)
    const invRes = await request(app)
      .post('/api/v1/billing/invoices')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        orderType: 'PARCEL',
        items: [{ productId, quantity: 1 }]
      });
    assert.equal(invRes.status, 201, `Invoice failed: ${JSON.stringify(invRes.body)}`);
    const invoiceId = invRes.body.data.id;
    const payRes = await request(app)
      .post(`/api/v1/billing/invoices/${invoiceId}/payments`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ paymentMethod: 'CASH', amount: 500, tenderedAmount: 500 });
    assert.ok([200, 201].includes(payRes.status), `Payment failed: ${JSON.stringify(payRes.body)}`);

    // 9. Record operating expense of Rs.100 on credit
    const catsRes = await request(app).get('/api/v1/expenses/categories').set('Authorization', `Bearer ${cashierToken}`);
    const catIdExp = catsRes.body.data[0].id;
    const expRes = await request(app)
      .post('/api/v1/expenses')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        categoryId: catIdExp,
        description: 'Credit Delivery Charge',
        amount: 100,
        paymentAmount: 0
      });
    assert.equal(expRes.status, 201);

    // 10. Check Inventory, Cashier Context, and P&L Reports
    const ctxRes = await request(app).get('/api/v1/inventory/cashier/context').set('Authorization', `Bearer ${cashierToken}`);
    assert.equal(ctxRes.status, 200);
    const milkCtx = ctxRes.body.data.items.find((i) => i.id === milkId);
    assert.equal(Number(milkCtx.total_on_hand ?? milkCtx.current_stock), 8);

    const invRep = await request(app).get('/api/v1/reports/inventory').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(invRep.status, 200);
    assert.equal(Number(invRep.body.data.summary.totalValuation), 480);

    const pnl1 = await request(app).get('/api/v1/reports/profitability?preset=today').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(pnl1.status, 200);
    const s1 = pnl1.body.data.summary;
    assert.equal(Number(s1.netRevenueExclTax), 500);
    assert.equal(Number(s1.cogsTotal), 120);
    assert.equal(Number(s1.grossProfit), 380);
    assert.equal(Number(s1.operatingExpensesTotal), 100);
    assert.equal(Number(s1.estimatedOperatingProfit), 280);
    assert.equal(Number(s1.supplierOutstandingTotal), 400);
    assert.equal(Number(s1.expenseUnpaidTotal), 100);
    assert.equal(Number(pnl1.body.data.cashFlow.inventoryPurchasesReceived), 600);

    // Settle Rs.400 supplier credit via UPI
    const settleRes = await request(app)
      .post(`/api/v1/inventory/suppliers/${supplierId}/payments`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        purchaseId,
        amount: 400,
        paymentMethod: 'UPI',
        paymentSource: 'BUSINESS_BANK',
        referenceNumber: 'UTR-P14-400'
      });
    assert.equal(settleRes.status, 201);

    // Verify after settlement: balance 0, milk still 8L, operating profit still 280, drawer outflows still 200
    const pnl2 = await request(app).get('/api/v1/reports/profitability?preset=today').set('Authorization', `Bearer ${adminToken}`);
    const s2 = pnl2.body.data.summary;
    assert.equal(Number(s2.supplierOutstandingTotal), 0);
    assert.equal(Number(s2.operatingExpensesTotal), 100);
    assert.equal(Number(s2.estimatedOperatingProfit), 280);

    const invRep2 = await request(app).get('/api/v1/reports/inventory').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(Number(invRep2.body.data.summary.totalValuation), 480);

    const drawerMovs = await pool.query(
      `SELECT COALESCE(SUM(amount), 0)::numeric(12,2) AS total_outflow FROM cash_drawer_movements WHERE company_id = $1 AND shift_id = $2`,
      [companyId, shiftId]
    );
    assert.equal(Number(drawerMovs.rows[0].total_outflow), 200);
  });
});
