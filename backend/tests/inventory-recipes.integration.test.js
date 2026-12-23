const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_inventory_recipes_32chars';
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
let outletAId;
let outletBId;
let gUnitId;
let mlUnitId;
let lUnitId;
let pcsUnitId;
let scoopUnitId;
let coffeeId;
let milkId;
let cupId;
let oatMilkId;
let zeroCostSpiceId;
let preparedBrownieItemId;
let latteProdId;
let brownieProdId;
let plainWaterProdId;

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin IN ('29AABCP9994Z1Z2', '29AABCP9995Z1Z1')");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM recipe_modifiers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recipe_components WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM product_recipes WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM ingredient_unit_conversions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const c1 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Phase3 Recipes Cafe', '29AABCP9994Z1Z2', '9999900004', 'rec1@test.local', '100 Recipe Rd', 'Bengaluru', 'Karnataka', '29', '560004')
       RETURNING id`
    );
    companyId = c1.rows[0].id;

    const c2 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Test Phase3 Other Cafe', '29AABCP9995Z1Z1', '9999900005', 'rec2@test.local', '200 Other Rd', 'Bengaluru', 'Karnataka', '29', '560005')
       RETURNING id`
    );
    otherCompanyId = c2.rows[0].id;

    const adminRoleRes = await client.query("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const cashierRoleRes = await client.query("SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1");
    const hash = await bcrypt.hash('TestPass123!', 10);

    const uAdmin = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Recipe Admin', TRUE) RETURNING id`,
      [companyId, adminRoleRes.rows[0].id, `rec_adm_${Date.now()}`, `rec_adm_${Date.now()}@test.local`, hash]
    );
    adminToken = signAccessToken({ sub: uAdmin.rows[0].id, companyId, role: 'ADMIN', tokenVersion: 1 });

    const uCash = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Recipe Cashier', TRUE) RETURNING id`,
      [companyId, cashierRoleRes.rows[0].id, `rec_cash_${Date.now()}`, `rec_cash_${Date.now()}@test.local`, hash]
    );
    cashierToken = signAccessToken({ sub: uCash.rows[0].id, companyId, role: 'CASHIER', tokenVersion: 1 });

    const uOther = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Other Admin', TRUE) RETURNING id`,
      [otherCompanyId, adminRoleRes.rows[0].id, `rec_oth_${Date.now()}`, `rec_oth_${Date.now()}@test.local`, hash]
    );
    otherAdminToken = signAccessToken({ sub: uOther.rows[0].id, companyId: otherCompanyId, role: 'ADMIN', tokenVersion: 1 });

    const locA = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Main Cafe', 'MAIN', TRUE, TRUE) RETURNING id`,
      [companyId]
    );
    outletAId = locA.rows[0].id;

    const locB = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active)
       VALUES ($1, 'Kiosk', 'KIOSK', FALSE, TRUE) RETURNING id`,
      [companyId]
    );
    outletBId = locB.rows[0].id;

    const bRes = await client.query(
      `INSERT INTO brands (company_id, name, code) VALUES ($1, '8it Cafe', '8IT') RETURNING id`,
      [companyId]
    );
    const brandId = bRes.rows[0].id;

    const trRes = await client.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00) RETURNING id`,
      [companyId]
    );
    const taxRateId = trRes.rows[0].id;

    const catRes = await client.query(
      `INSERT INTO categories (company_id, brand_id, name)
       VALUES ($1, $2, 'Beverages') RETURNING id`,
      [companyId, brandId]
    );
    const catId = catRes.rows[0].id;

    const p1 = await client.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive)
       VALUES ($1, $2, $3, $4, 'LATTE-01', 'Spanish Latte', 189.00, TRUE) RETURNING id`,
      [companyId, brandId, catId, taxRateId]
    );
    latteProdId = p1.rows[0].id;

    const p2 = await client.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive)
       VALUES ($1, $2, $3, $4, 'BRW-01', 'Fudge Brownie', 120.00, FALSE) RETURNING id`,
      [companyId, brandId, catId, taxRateId]
    );
    brownieProdId = p2.rows[0].id;

    const p3 = await client.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive)
       VALUES ($1, $2, $3, $4, 'WTR-01', 'Mineral Water', 20.00, FALSE) RETURNING id`,
      [companyId, brandId, catId, taxRateId]
    );
    plainWaterProdId = p3.rows[0].id;

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

test.after(async () => {
  await pool.query('DELETE FROM recipe_modifiers WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM recipe_components WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM product_recipes WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM products WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM categories WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM tax_rates WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM brands WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM stock_movement_ledger WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM stock_balances WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM inventory_items WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM units_of_measurement WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM stock_locations WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM audit_logs WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyId, otherCompanyId]);
  await pool.end();
});

test('Phase 3 Product Recipes, SOPs & Costing', async (t) => {
  let latteV1Id;
  let extraShotModId;
  let oatMilkModId;

  await t.test('1. Setup units, ingredients, opening stock, and custom scoop conversion', async () => {
    const uomRes = await request(app).post('/api/v1/inventory/uom/seed-starter').set('Authorization', `Bearer ${adminToken}`);
    assert.equal(uomRes.status, 200);
    const uoms = uomRes.body.data;
    gUnitId = uoms.find((u) => u.code === 'g').id;
    mlUnitId = uoms.find((u) => u.code === 'ml').id;
    lUnitId = uoms.find((u) => u.code === 'l').id;
    pcsUnitId = uoms.find((u) => u.code === 'pcs').id;
    scoopUnitId = uoms.find((u) => u.code === 'scoop').id;

    const mkItem = async (sku, name, uomId, cost, initStock, itemType = 'INGREDIENT') => {
      const r = await request(app)
        .post('/api/v1/inventory/items')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ sku, name, uomId, itemType, currentCost: cost, initialStock: initStock, locationId: outletAId });
      assert.equal(r.status, 201);
      return r.body.data.id;
    };

    coffeeId = await mkItem('R3-COF', 'Coffee Powder', gUnitId, '1.0000', '1800'); // ₹1/g = ₹1000/kg
    milkId = await mkItem('R3-MLK', 'Whole Milk', mlUnitId, '0.0600', '4000'); // ₹0.06/ml = ₹60/L
    cupId = await mkItem('R3-CUP', 'Takeaway Cup', pcsUnitId, '5.0000', '100', 'PACKAGING'); // ₹5/pc
    oatMilkId = await mkItem('R3-OAT', 'Oat Milk', mlUnitId, '0.1500', '2000');
    zeroCostSpiceId = await mkItem('R3-SPC', 'Cinnamon Dust', gUnitId, '0.0000', '500');
    preparedBrownieItemId = await mkItem('R3-INT-BRW', 'Prepared Brownie Portion', pcsUnitId, '22.0000', '18', 'INTERMEDIATE');

    // 1 scoop = 18 g for Coffee Powder
    const convRes = await request(app)
      .post(`/api/v1/inventory/items/${coffeeId}/conversions`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ label: '1 Espresso Scoop', fromUomId: scoopUnitId, toUomId: gUnitId, conversionFactor: 18 });
    assert.equal(convRes.status, 201);
  });

  await t.test('2. Create Spanish Latte recipe with scoop conversion, fractional Litre, Dine-in/Takeaway packaging, and modifiers', async () => {
    const res = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: latteProdId,
        recipeName: 'Spanish Latte SOP',
        prepTimeMinutes: 4,
        servingSizeLabel: '300 ml',
        instructions: 'Pull espresso, steam milk, pour over ice.',
        components: [
          { inventoryItemId: coffeeId, quantity: 1, uomId: scoopUnitId, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' }, // 18 g = ₹18
          { inventoryItemId: milkId, quantity: 0.2, uomId: lUnitId, componentRole: 'INGREDIENT', orderTypeScope: 'ALL' }, // 0.2 L = 200 ml = ₹12
          { inventoryItemId: cupId, quantity: 1, uomId: pcsUnitId, componentRole: 'PACKAGING', orderTypeScope: 'TAKEAWAY' }, // ₹5 takeaway only
          { inventoryItemId: milkId, quantity: 100, uomId: mlUnitId, componentRole: 'INGREDIENT', orderTypeScope: 'ALL', variantName: 'Large' } // +100 ml for Large
        ],
        modifiers: [
          { modifierName: 'Extra Espresso Shot', modifierAction: 'ADD', inventoryItemId: coffeeId, quantity: 1, uomId: scoopUnitId, priceDelta: 40 },
          { modifierName: 'Oat Milk', modifierAction: 'REPLACE', inventoryItemId: oatMilkId, replacesInventoryItemId: milkId, quantity: 200, uomId: mlUnitId, priceDelta: 50 }
        ]
      });
    assert.equal(res.status, 201);
    latteV1Id = res.body.data.id;
    extraShotModId = res.body.data.modifiers.find((m) => m.modifier_name === 'Extra Espresso Shot').id;
    oatMilkModId = res.body.data.modifiers.find((m) => m.modifier_name === 'Oat Milk').id;
  });

  await t.test('3. Dine-in vs Takeaway costing, net GST price, margin, and quantity multiplication', async () => {
    // Dine-in (no cup): 18 + 12 = ₹30; Net price = 189 / 1.05 = ₹180; Gross margin = 150 / 180 = 83.33%
    const dineRes = await request(app)
      .get(`/api/v1/inventory/recipes/${latteProdId}/costing?orderType=DINE_IN&locationId=${outletAId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dineRes.status, 200);
    assert.equal(dineRes.body.data.costing.foodIngredientCost, 30);
    assert.equal(dineRes.body.data.costing.packagingCost, 0);
    assert.equal(dineRes.body.data.costing.totalRecipeCost, 30);
    assert.equal(dineRes.body.data.costing.netSellingPrice, 180);
    assert.equal(dineRes.body.data.costing.estimatedGrossProfit, 150);
    assert.equal(dineRes.body.data.costing.estimatedGrossMarginPercentage, 83.33);
    assert.equal(dineRes.body.data.costing.maxServingsAvailable, 20); // 4000ml / 200ml = 20

    // Takeaway x5: 5 * (18g coffee, 200ml milk, 1 cup) -> 90g coffee, 1000ml milk, 5 cups; cost = 5 * 35 = ₹175
    const takeRes = await request(app)
      .post(`/api/v1/inventory/recipes/${latteProdId}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ quantity: 5, orderType: 'TAKEAWAY', locationId: outletAId });
    assert.equal(takeRes.status, 200);
    assert.equal(takeRes.body.data.totalEstimatedCost, 175);
    const cupReq = takeRes.body.data.requirements.find((r) => r.inventoryItemId === cupId);
    assert.equal(cupReq.requiredBaseQuantity, 5);
  });

  await t.test('4. Product variants & modifiers resolve accurately', async () => {
    const res = await request(app)
      .post(`/api/v1/inventory/recipes/${latteProdId}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        quantity: 1,
        orderType: 'DINE_IN',
        variantName: 'Large',
        modifierIds: [extraShotModId, oatMilkModId]
      });
    assert.equal(res.status, 200);
    // Coffee: 18g + 18g = 36g (₹36); Whole milk replaced by Oat milk 200ml (₹30) -> total ₹66
    const cof = res.body.data.requirements.find((r) => r.inventoryItemId === coffeeId);
    const oat = res.body.data.requirements.find((r) => r.inventoryItemId === oatMilkId);
    const wholeMilk = res.body.data.requirements.find((r) => r.inventoryItemId === milkId);
    assert.equal(cof.requiredBaseQuantity, 36);
    assert.equal(oat.requiredBaseQuantity, 200);
    assert.equal(wholeMilk, undefined);
    assert.equal(res.body.data.totalEstimatedCost, 66);
  });

  await t.test('5. Batch preparation recipe with yield loss and prepared intermediate prevents double-deduction', async () => {
    const res = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: brownieProdId,
        recipeName: 'Fudge Brownie Batch',
        isBatchRecipe: true,
        servingsPerBatch: 20,
        yieldLossPercent: 10, // effective 18 servings
        preparedInventoryItemId: preparedBrownieItemId,
        components: [
          { inventoryItemId: coffeeId, quantity: 360, uomId: gUnitId, componentRole: 'INGREDIENT' }
        ]
      });
    assert.equal(res.status, 201);

    const resolveRes = await request(app)
      .post(`/api/v1/inventory/recipes/${brownieProdId}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ quantity: 2 });
    assert.equal(resolveRes.status, 200);
    assert.equal(resolveRes.body.data.usesPreparedIntermediate, true);
    assert.equal(resolveRes.body.data.requirements.length, 1);
    assert.equal(resolveRes.body.data.requirements[0].inventoryItemId, preparedBrownieItemId);
    assert.equal(resolveRes.body.data.requirements[0].requiredBaseQuantity, 2);
  });

  await t.test('6. Missing ingredient cost flags Cost Incomplete and prospective versioning preserves v1', async () => {
    const v2Res = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: latteProdId,
        recipeName: 'Spanish Latte v2 (with Cinnamon)',
        components: [
          { inventoryItemId: coffeeId, quantity: 1, uomId: scoopUnitId },
          { inventoryItemId: milkId, quantity: 250, uomId: mlUnitId },
          { inventoryItemId: zeroCostSpiceId, quantity: 2, uomId: gUnitId }
        ]
      });
    assert.equal(v2Res.status, 201);
    assert.equal(v2Res.body.data.version, 2);

    const costV2 = await request(app)
      .get(`/api/v1/inventory/recipes/${latteProdId}/costing`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(costV2.status, 200);
    assert.equal(costV2.body.data.costing.costIncomplete, true);

    // v1 still retains 200 ml milk
    const costV1 = await request(app)
      .get(`/api/v1/inventory/recipes/${latteProdId}/costing?version=1`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(costV1.status, 200);
    const v1Milk = costV1.body.data.costing.requirements.find((r) => r.inventoryItemId === milkId);
    assert.equal(v1Milk.requiredBaseQuantity, 200);
  });

  await t.test('7. Products without recipes return hasRecipe: false and dashboard summarizes accurately', async () => {
    const res = await request(app)
      .post(`/api/v1/inventory/recipes/${plainWaterProdId}/resolve`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ quantity: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.body.data.hasRecipe, false);

    const dash = await request(app)
      .get('/api/v1/inventory/recipes/dashboard')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(dash.status, 200);
    assert.equal(dash.body.data.summary.totalProducts, 3);
    assert.equal(dash.body.data.summary.productsWithRecipes, 2);
    assert.equal(dash.body.data.summary.productsWithoutRecipes, 1);
    assert.equal(dash.body.data.summary.productsWithIncompleteCosts, 1);
  });

  await t.test('8. Cashier is rejected (403) on recipe mutations/costing, and cross-company access is isolated', async () => {
    const rCash = await request(app)
      .get('/api/v1/inventory/recipes/dashboard')
      .set('Authorization', `Bearer ${cashierToken}`);
    assert.equal(rCash.status, 403);

    const rSave = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ productId: latteProdId, components: [{ inventoryItemId: coffeeId, quantity: 10 }] });
    assert.equal(rSave.status, 403);

    const rOther = await request(app)
      .get(`/api/v1/inventory/recipes/${latteProdId}/costing`)
      .set('Authorization', `Bearer ${otherAdminToken}`);
    assert.equal(rOther.status, 404);
  });
});
