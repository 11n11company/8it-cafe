const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_inventory_stock_ops_32chars';
}

const { createApp } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');

const app = createApp();

let companyId;
let adminToken;
let cashierToken;
let outletAId;
let outletBId;
let milkId;
let coffeeId;
let mlUnitId;
let gUnitId;
let kgUnitId;
let packetUnitId;
let smallPacketConvId;
let supplierId;

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin = '29AABCP9993Z1Z3'");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM supplier_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchase_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchases WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM supplier_ingredients WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_count_lines WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_count_sessions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_adjustment_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_adjustments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM ingredient_unit_conversions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const cRes = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Phase2 Stock Ops Cafe', '29AABCP9993Z1Z3', '9999900003', 'ops@test.local', '789 Ops Rd', 'Bengaluru', 'Karnataka', '29', '560003')
       RETURNING id`
    );
    companyId = cRes.rows[0].id;

    const adminRoleRes = await client.query("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const cashierRoleRes = await client.query("SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1");
    const hash = await bcrypt.hash('TestPass123!', 10);

    const uAdmin = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Ops Admin', TRUE) RETURNING id, company_id, token_version`,
      [companyId, adminRoleRes.rows[0].id, `ops_adm_${Date.now()}`, `ops_adm_${Date.now()}@test.local`, hash]
    );
    adminToken = signAccessToken({ sub: uAdmin.rows[0].id, companyId, role: 'ADMIN', tokenVersion: 1 });

    const uCash = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Ops Cashier', TRUE) RETURNING id, company_id, token_version`,
      [companyId, cashierRoleRes.rows[0].id, `ops_cash_${Date.now()}`, `ops_cash_${Date.now()}@test.local`, hash]
    );
    cashierToken = signAccessToken({ sub: uCash.rows[0].id, companyId, role: 'CASHIER', tokenVersion: 1 });

    const locARes = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Main Cafe', 'MAIN_CAFE', TRUE, TRUE) RETURNING id`,
      [companyId]
    );
    outletAId = locARes.rows[0].id;

    const locBRes = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Kiosk Outlet', 'KIOSK', FALSE, TRUE) RETURNING id`,
      [companyId]
    );
    outletBId = locBRes.rows[0].id;

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

test.after(async () => {
  await pool.query('DELETE FROM supplier_payments WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_purchase_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_purchases WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM supplier_ingredients WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM suppliers WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_count_lines WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_count_sessions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_adjustment_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_adjustments WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM inventory_categories WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
  await pool.end();
});

test('Phase 2 Stock Operations — Opening Stock, Suppliers, Purchases, Cashier Ops, Counts & Wastage', async (t) => {
  let poOrderedId;
  let cashierReceiptId;
  let cashierCountId;

  await t.test('1. Setup units, ingredients, and packaging conversions', async () => {
    const uomRes = await request(app).post('/api/v1/inventory/uom/seed-starter').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(uomRes.status, 200);
    const uoms = uomRes.body.data;
    mlUnitId = uoms.find((u) => u.code === 'ml').id;
    gUnitId = uoms.find((u) => u.code === 'g').id;
    kgUnitId = uoms.find((u) => u.code === 'kg').id;
    packetUnitId = uoms.find((u) => u.code === 'packet').id;

    const milkRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sku: 'OPS-MILK', name: 'Milk', uomId: mlUnitId, itemType: 'INGREDIENT', minimumStock: '2000', reorderLevel: '3000' });
    assert.equal(milkRes.status, 201);
    milkId = milkRes.body.data.id;

    const convRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ label: 'Small Packet', fromUomId: packetUnitId, toUomId: mlUnitId, conversionFactor: 500 });
    assert.equal(convRes.status, 201);
    smallPacketConvId = convRes.body.data.id;

    const coffeeRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sku: 'OPS-COFFEE', name: 'Coffee Beans', uomId: gUnitId, itemType: 'INGREDIENT', minimumStock: '1000', reorderLevel: '1500' });
    assert.equal(coffeeRes.status, 201);
    coffeeId = coffeeRes.body.data.id;
  });

  await t.test('2. Opening stock initialization with unit conversion and duplicate rejection', async () => {
    const res = await request(app)
      .post('/api/v1/inventory/opening-stock/initialize')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        inventoryItemId: coffeeId,
        locationId: outletAId,
        quantity: 2.5,
        uomId: kgUnitId,
        unitCost: 1000
      });
    assert.equal(res.status, 201);
    assert.equal(Number(res.body.data.quantity), 2500);
    assert.equal(Number(res.body.data.unit_cost), 1);

    const dup = await request(app)
      .post('/api/v1/inventory/opening-stock/initialize')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ inventoryItemId: coffeeId, locationId: outletAId, quantity: 1, uomId: kgUnitId });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.error.code, 'DUPLICATE_OPENING_STOCK');
  });

  await t.test('3. Supplier creation and purchase order (ORDERED) does NOT increase stock until received', async () => {
    const supRes = await request(app)
      .post('/api/v1/inventory/suppliers')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Fresh Dairy Co', phone: '9876543210', paymentTerms: 'Net 7', ingredientIds: [milkId] });
    assert.equal(supRes.status, 201);
    supplierId = supRes.body.data.id;

    const poRes = await request(app)
      .post('/api/v1/inventory/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        supplierId,
        locationId: outletAId,
        invoiceReference: 'INV-DAIRY-001',
        status: 'ORDERED',
        items: [{ inventoryItemId: milkId, quantity: 20, conversionId: smallPacketConvId, unitCost: 30 }]
      });
    assert.equal(poRes.status, 201);
    poOrderedId = poRes.body.data.id;

    const balBefore = await pool.query(
      'SELECT COALESCE(SUM(quantity_on_hand), 0) AS qty FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, milkId, outletAId]
    );
    assert.equal(Number(balBefore.rows[0].qty), 0);

    // Receive PO -> converts 20 packets * 500 ml = 10,000 ml
    const rcvRes = await request(app)
      .post(`/api/v1/inventory/purchases/${poOrderedId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(rcvRes.status, 200);
    assert.equal(rcvRes.body.data.status, 'RECEIVED');

    const balAfter = await pool.query(
      'SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, milkId, outletAId]
    );
    assert.equal(Number(balAfter.rows[0].quantity_on_hand), 10000);

    // Duplicate receive on same PO rejected
    const rcvDup = await request(app)
      .post(`/api/v1/inventory/purchases/${poOrderedId}/receive`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(rcvDup.status, 409);
  });

  await t.test('4. Duplicate supplier invoice reference is rejected', async () => {
    const dupInv = await request(app)
      .post('/api/v1/inventory/purchases')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        supplierId,
        locationId: outletAId,
        invoiceReference: 'inv-dairy-001',
        status: 'RECEIVED',
        items: [{ inventoryItemId: milkId, quantity: 2, conversionId: smallPacketConvId, unitCost: 30 }]
      });
    assert.equal(dupInv.status, 409);
    assert.equal(dupInv.body.error.code, 'DUPLICATE_RECEIPT');
  });

  await t.test('5. Cashier receives stock without cost (flagged incomplete) and admin completes costing', async () => {
    const cashRcv = await request(app)
      .post('/api/v1/inventory/purchases')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        supplierId,
        locationId: outletAId,
        invoiceReference: 'INV-DAIRY-002',
        status: 'RECEIVED',
        items: [{ inventoryItemId: milkId, quantity: 4, conversionId: smallPacketConvId }]
      });
    assert.equal(cashRcv.status, 201);
    assert.equal(cashRcv.body.data.costing_incomplete, true);
    cashierReceiptId = cashRcv.body.data.id;
    const lineId = cashRcv.body.data.items[0].id;

    // Cashier cannot complete costing
    const cashCost = await request(app)
      .post(`/api/v1/inventory/purchases/${cashierReceiptId}/complete-costing`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ items: [{ purchaseItemId: lineId, unitCost: 32 }] });
    assert.equal(cashCost.status, 403);

    // Admin completes costing
    const admCost = await request(app)
      .post(`/api/v1/inventory/purchases/${cashierReceiptId}/complete-costing`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ items: [{ purchaseItemId: lineId, unitCost: 32 }] });
    assert.equal(admCost.status, 200);
    assert.equal(admCost.body.data.costing_incomplete, false);
    assert.equal(Number(admCost.body.data.total_amount), 128);
  });

  await t.test('6. Supplier payment separation reduces payable without increasing stock', async () => {
    const payRes = await request(app)
      .post(`/api/v1/inventory/suppliers/${supplierId}/payments`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ purchaseId: poOrderedId, amount: 600, paymentMethod: 'UPI', referenceNumber: 'UTR-123' });
    assert.equal(payRes.status, 201);

    const supDetail = await request(app)
      .get(`/api/v1/inventory/suppliers/${supplierId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(supDetail.status, 200);
    // Purchased: 600 + 128 = 728; Paid: 600; Outstanding: 128
    assert.equal(Number(supDetail.body.data.outstanding_payable), 128);

    // Stock remains 10,000 + 2,000 = 12,000 ml
    const bal = await pool.query(
      'SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, milkId, outletAId]
    );
    assert.equal(Number(bal.rows[0].quantity_on_hand), 12000);
  });

  await t.test('7. Cashier submits stock count (pending admin approval) and wastage', async () => {
    const cntRes = await request(app)
      .post('/api/v1/inventory/stock-counts/submit')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        locationId: outletAId,
        countType: 'DAILY',
        lines: [{ inventoryItemId: coffeeId, countedQuantity: 2.3, uomId: kgUnitId, reason: 'Daily jar check' }]
      });
    assert.equal(cntRes.status, 201);
    assert.equal(cntRes.body.data.approval_status, 'PENDING_APPROVAL');
    cashierCountId = cntRes.body.data.id;

    // Cashier cannot approve their own count
    const cashApp = await request(app)
      .post(`/api/v1/inventory/stock-counts/${cashierCountId}/review`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ decision: 'APPROVED' });
    assert.equal(cashApp.status, 403);

    // Admin approves count -> coffee drops from 2500g to 2300g
    const admApp = await request(app)
      .post(`/api/v1/inventory/stock-counts/${cashierCountId}/review`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ decision: 'APPROVED' });
    assert.equal(admApp.status, 200);
    assert.equal(admApp.body.data.approval_status, 'APPROVED');

    // Cashier records 500 ml milk wastage
    const wasteRes = await request(app)
      .post('/api/v1/inventory/wastage-adjustments')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({
        locationId: outletAId,
        adjustmentType: 'WASTAGE',
        reason: 'SPOILED',
        items: [{ inventoryItemId: milkId, quantity: 1, conversionId: smallPacketConvId }]
      });
    assert.equal(wasteRes.status, 201);

    const milkBal = await pool.query(
      'SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, milkId, outletAId]
    );
    assert.equal(Number(milkBal.rows[0].quantity_on_hand), 11500);
  });

  await t.test('8. Independent outlet inventory isolation (Outlet B remains 0)', async () => {
    const dashA = await request(app)
      .get(`/api/v1/inventory/dashboard?locationId=${outletAId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    const dashB = await request(app)
      .get(`/api/v1/inventory/dashboard?locationId=${outletBId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dashA.status, 200);
    assert.equal(dashB.status, 200);
    assert.ok(Number(dashA.body.data.totalValuation) > 0);
    assert.equal(Number(dashB.body.data.totalValuation), 0);
  });

  await t.test('9. Concurrent stock wastage & receipt operations preserve exact balance', async () => {
    const [r1, r2] = await Promise.all([
      request(app)
        .post('/api/v1/inventory/wastage-adjustments')
        .set('Authorization', `Bearer ${cashierToken}`)
        .send({
          locationId: outletAId,
          adjustmentType: 'WASTAGE',
          reason: 'SPILLAGE',
          items: [{ inventoryItemId: coffeeId, quantity: 100, uomId: gUnitId }]
        }),
      request(app)
        .post('/api/v1/inventory/wastage-adjustments')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          locationId: outletAId,
          adjustmentType: 'WASTAGE',
          reason: 'EXPIRED',
          items: [{ inventoryItemId: coffeeId, quantity: 150, uomId: gUnitId }]
        })
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);

    const coffeeBal = await pool.query(
      'SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
      [companyId, coffeeId, outletAId]
    );
    // 2300 - 100 - 150 = 2050
    assert.equal(Number(coffeeBal.rows[0].quantity_on_hand), 2050);
  });
});
