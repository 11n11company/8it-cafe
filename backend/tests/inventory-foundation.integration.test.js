const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_inventory_foundation_32chars';
}

const { createApp } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const inventoryService = require('../src/services/inventory.service');

const app = createApp();

let companyId;
let otherCompanyId;
let adminToken;
let cashierToken;
let otherAdminToken;

function signTestToken(user, roleCode) {
  return signAccessToken({
    sub: user.id,
    companyId: user.company_id,
    role: roleCode,
    tokenVersion: user.token_version || 1
  });
}

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin IN ('29AABCP9991Z1Z5', '29AABCP9992Z1Z4')");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM ingredient_unit_conversions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const c1 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Inventory Foundation Cafe', '29AABCP9991Z1Z5', '9999900001', 'invf1@test.local', '123 Test St', 'Bengaluru', 'Karnataka', '29', '560001')
       RETURNING id`
    );
    companyId = c1.rows[0].id;

    const c2 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Other Foundation Cafe', '29AABCP9992Z1Z4', '9999900002', 'invf2@test.local', '456 Other St', 'Bengaluru', 'Karnataka', '29', '560002')
       RETURNING id`
    );
    otherCompanyId = c2.rows[0].id;

    const adminRoleRes = await client.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const cashierRoleRes = await client.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`);
    const hash = await bcrypt.hash('TestPass123!', 10);

    const u1 = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Foundation Admin', TRUE)
       RETURNING id, company_id, token_version`,
      [companyId, adminRoleRes.rows[0].id, `invf_admin_${Date.now()}`, `invf_admin_${Date.now()}@test.local`, hash]
    );
    adminToken = signTestToken(u1.rows[0], 'ADMIN');

    const u2 = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Foundation Cashier', TRUE)
       RETURNING id, company_id, token_version`,
      [companyId, cashierRoleRes.rows[0].id, `invf_cash_${Date.now()}`, `invf_cash_${Date.now()}@test.local`, hash]
    );
    cashierToken = signTestToken(u2.rows[0], 'CASHIER');

    const u3 = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Other Admin', TRUE)
       RETURNING id, company_id, token_version`,
      [otherCompanyId, adminRoleRes.rows[0].id, `invf_other_${Date.now()}`, `invf_other_${Date.now()}@test.local`, hash]
    );
    otherAdminToken = signTestToken(u3.rows[0], 'ADMIN');

    await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Main Store', 'MAIN_STORE', TRUE, TRUE)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [companyId]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

test.after(async () => {
  await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM inventory_items WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM inventory_categories WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM units_of_measurement WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM stock_locations WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM audit_logs WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.end();
});

test('Phase 1 Inventory Foundation — Setup Wizard, Units, Categories & Packaging Conversions', async (t) => {
  let milkId;
  let coffeeId;
  let mlUnitId;
  let lUnitId;
  let gUnitId;
  let kgUnitId;
  let packetUnitId;
  let crateUnitId;
  let scoopUnitId;
  let dairyCatId;
  let smallPacketConvId;

  await t.test('1. Setup wizard starts incomplete and blocks premature activation', async () => {
    const res = await request(app)
      .get('/api/v1/inventory/setup-status')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.inventoryTrackingEnabled, false);
    assert.equal(res.body.data.readyToActivate, false);

    const actRes = await request(app)
      .post('/api/v1/inventory/setup-activate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true });
    assert.equal(actRes.status, 400);
    assert.equal(actRes.body.error.code, 'SETUP_INCOMPLETE');
  });

  await t.test('2. Admin seeds starter measurement units and creates custom kitchen unit', async () => {
    const seedRes = await request(app)
      .post('/api/v1/inventory/uom/seed-starter')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(seedRes.status, 200);
    const uoms = seedRes.body.data;
    mlUnitId = uoms.find((u) => u.code === 'ml').id;
    lUnitId = uoms.find((u) => u.code === 'l').id;
    gUnitId = uoms.find((u) => u.code === 'g').id;
    kgUnitId = uoms.find((u) => u.code === 'kg').id;
    packetUnitId = uoms.find((u) => u.code === 'packet').id;
    crateUnitId = uoms.find((u) => u.code === 'crate').id;
    scoopUnitId = uoms.find((u) => u.code === 'scoop').id;

    assert.ok(mlUnitId && lUnitId && gUnitId && kgUnitId && packetUnitId && crateUnitId && scoopUnitId);

    const customRes = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Jigger', code: 'jigger', symbol: 'jig', dimension: 'KITCHEN' });
    assert.equal(customRes.status, 201);
    assert.equal(customRes.body.data.dimension, 'KITCHEN');
  });

  await t.test('3. Rejects circular base unit conversion', async () => {
    const u1 = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Unit A', code: 'unita', dimension: 'CUSTOM' });
    const u2 = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Unit B', code: 'unitb', dimension: 'CUSTOM', baseUnitId: u1.body.data.id, conversionFactor: 2 });
    const loopRes = await request(app)
      .patch(`/api/v1/inventory/uom/${u1.body.data.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ baseUnitId: u2.body.data.id, conversionFactor: 0.5 });
    assert.equal(loopRes.status, 400);
    assert.equal(loopRes.body.error.code, 'CIRCULAR_CONVERSION');
  });

  await t.test('4. Admin creates and updates ingredient categories', async () => {
    const seedRes = await request(app)
      .post('/api/v1/inventory/categories/seed-starter')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(seedRes.status, 200);
    dairyCatId = seedRes.body.data.find((c) => c.code === 'DAIRY').id;
    assert.ok(dairyCatId);

    const updRes = await request(app)
      .patch(`/api/v1/inventory/categories/${dairyCatId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Dairy & Milk Products' });
    assert.equal(updRes.status, 200);
    assert.equal(updRes.body.data.name, 'Dairy & Milk Products');
  });

  await t.test('5. Admin creates ingredients with base, purchase, and recipe UOMs', async () => {
    const milkRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-MILK-01',
        name: 'Fresh Milk',
        categoryId: dairyCatId,
        uomId: mlUnitId,
        purchaseUomId: lUnitId,
        recipeUomId: mlUnitId,
        itemType: 'INGREDIENT',
        currentCost: '0.0600',
        minimumStock: '2000',
        reorderLevel: '3000',
        reorderQuantity: '10000',
        trackExpiry: true
      });
    assert.equal(milkRes.status, 201);
    milkId = milkRes.body.data.id;

    const coffeeRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        sku: 'ING-COFFEE-01',
        name: 'Arabica Coffee Beans',
        uomId: gUnitId,
        purchaseUomId: kgUnitId,
        recipeUomId: gUnitId,
        itemType: 'INGREDIENT',
        currentCost: '1.0000',
        minimumStock: '1000',
        reorderLevel: '1500'
      });
    assert.equal(coffeeRes.status, 201);
    coffeeId = coffeeRes.body.data.id;
  });

  await t.test('6. Supports multiple package sizes and nested conversions for Milk + kitchen scoop for Coffee', async () => {
    // Milk: Small Packet = 500 ml
    const spRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        label: 'Small Packet',
        fromUomId: packetUnitId,
        toUomId: mlUnitId,
        conversionFactor: 500,
        isPurchaseDefault: true
      });
    assert.equal(spRes.status, 201);
    assert.equal(Number(spRes.body.data.resolved_base_factor), 500);
    smallPacketConvId = spRes.body.data.id;

    // Milk: Large Packet = 1 L (resolved to 1000 ml)
    const lpRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        label: 'Large Packet',
        fromUomId: packetUnitId,
        toUomId: lUnitId,
        conversionFactor: 1
      });
    assert.equal(lpRes.status, 201);
    assert.equal(Number(lpRes.body.data.resolved_base_factor), 1000);

    // Milk: Crate = 20 Small Packets (nested -> 10,000 ml)
    const crateRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        label: 'Crate (20 Small Packets)',
        fromUomId: crateUnitId,
        toConversionId: smallPacketConvId,
        conversionFactor: 20
      });
    assert.equal(crateRes.status, 201);
    assert.equal(Number(crateRes.body.data.resolved_base_factor), 10000);

    // Coffee: 1 Scoop = 18 g
    const scoopRes = await request(app)
      .post(`/api/v1/inventory/items/${coffeeId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        label: '1 Espresso Scoop',
        fromUomId: scoopUnitId,
        toUomId: gUnitId,
        conversionFactor: 18,
        isRecipeDefault: true
      });
    assert.equal(scoopRes.status, 201);
    assert.equal(Number(scoopRes.body.data.resolved_base_factor), 18);

    // Preview calculation: 20 Small Packets = 10,000 ml
    const prevRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ quantity: 20, conversionId: smallPacketConvId });
    assert.equal(prevRes.status, 200);
    assert.equal(Number(prevRes.body.data.baseQuantity), 10000);
    assert.equal(prevRes.body.data.baseUomCode, 'ml');
  });

  await t.test('7. Rejects cross-dimension weight-to-volume conversion without explicit ingredient conversion', async () => {
    const badRes = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions/preview`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ quantity: 1, fromUomId: kgUnitId });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.body.error.code, 'INCOMPATIBLE_CONVERSION');
  });

  await t.test('8. Cashier cannot modify master units, categories, ingredients, or conversions', async () => {
    const r1 = await request(app)
      .post('/api/v1/inventory/uom')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'Hack', code: 'hack' });
    assert.equal(r1.status, 403);

    const r2 = await request(app)
      .post('/api/v1/inventory/categories')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ name: 'HackCat', code: 'HACK' });
    assert.equal(r2.status, 403);

    const r3 = await request(app)
      .post(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ fromUomId: packetUnitId, toUomId: mlUnitId, conversionFactor: 100 });
    assert.equal(r3.status, 403);

    const r4 = await request(app)
      .post('/api/v1/inventory/setup-activate')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ enabled: true });
    assert.equal(r4.status, 403);
  });

  await t.test('9. Cross-tenant isolation prevents Company B from accessing Company A conversions', async () => {
    const res = await request(app)
      .get(`/api/v1/inventory/items/${milkId}/conversions`)
      .set('Authorization', `Bearer ${otherAdminToken}`);
    assert.equal(res.status, 404);
  });

  await t.test('10. Admin activates automatic inventory tracking after setup completion', async () => {
    const statusRes = await request(app)
      .get('/api/v1/inventory/setup-status')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.readyToActivate, true);

    const actRes = await request(app)
      .post('/api/v1/inventory/setup-activate')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ enabled: true });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.body.data.inventory_tracking_enabled, true);
  });
});
