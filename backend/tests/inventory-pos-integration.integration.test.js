const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_phase4_pos_integration_32chars';
}

const { createApp } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');
const tableService = require('../src/services/table.service');
const digitalMenuService = require('../src/services/digital-menu.service');

const app = createApp();

let companyId;
let adminUserId;
let waiterUserId;
let cashierUserId;
let adminToken;
let waiterToken;
let cashierToken;
let outletId;
let gUnitId;
let mlUnitId;
let pcsUnitId;
let coffeeId;
let milkId;
let sugarId;
let latteProdId;
let table5Id;
let group5AId;
let group5BId;
let table5QrToken;

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin = '29AABCP9996Z1Z0'");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM invoice_item_cogs_snapshots WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM batch_productions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_reservations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM print_jobs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kots WHERE company_id = ANY($1::uuid[]))', [ids]);
      await client.query('DELETE FROM kots WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM qr_order_requests WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM qr_guest_sessions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM table_order_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM table_sessions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM table_billing_groups WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM restaurant_tables WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recipe_modifiers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recipe_components WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM product_recipes WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM ingredient_unit_conversions WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoice_sequences WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM printers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM digital_menu_settings WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM order_cancellations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const cRes = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, inventory_tracking_enabled, stock_shortage_policy)
       VALUES ('Test Phase4 POS Cafe', '29AABCP9996Z1Z0', '9999900006', 'p4@test.local', '400 POS Rd', 'Bengaluru', 'Karnataka', '29', '560006', TRUE, 'WARNING_ONLY')
       RETURNING id`
    );
    companyId = cRes.rows[0].id;

    await client.query(
      `INSERT INTO digital_menu_settings (company_id, digital_ordering_enabled)
       VALUES ($1, TRUE)
       ON CONFLICT (company_id) DO UPDATE SET digital_ordering_enabled = TRUE`,
      [companyId]
    );

    const adminRoleRes = await client.query("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const waiterRoleRes = await client.query("SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1");
    const cashierRoleRes = await client.query("SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1");
    const hash = await bcrypt.hash('TestPass123!', 10);

    const uA = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P4 Admin', TRUE) RETURNING id`,
      [companyId, adminRoleRes.rows[0].id, `p4_adm_${Date.now()}`, `p4_adm_${Date.now()}@test.local`, hash]
    );
    adminUserId = uA.rows[0].id;
    adminToken = signAccessToken({ sub: adminUserId, companyId, role: 'ADMIN', tokenVersion: 1 });

    const uW = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P4 Waiter', TRUE) RETURNING id`,
      [companyId, waiterRoleRes.rows[0].id, `p4_wait_${Date.now()}`, `p4_wait_${Date.now()}@test.local`, hash]
    );
    waiterUserId = uW.rows[0].id;
    waiterToken = signAccessToken({ sub: waiterUserId, companyId, role: 'WAITER', tokenVersion: 1 });

    const uC = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P4 Cashier', TRUE) RETURNING id`,
      [companyId, cashierRoleRes.rows[0].id, `p4_cash_${Date.now()}`, `p4_cash_${Date.now()}@test.local`, hash]
    );
    cashierUserId = uC.rows[0].id;
    cashierToken = signAccessToken({ sub: cashierUserId, companyId, role: 'CASHIER', tokenVersion: 1 });

    const locRes = await client.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default, is_active, inventory_tracking_enabled)
       VALUES ($1, 'Main Cafe', 'MAIN', TRUE, TRUE, TRUE) RETURNING id`,
      [companyId]
    );
    outletId = locRes.rows[0].id;

    const bRes = await client.query(`INSERT INTO brands (company_id, name, code) VALUES ($1, '8it Cafe', '8IT') RETURNING id`, [companyId]);
    const brandId = bRes.rows[0].id;
    const trRes = await client.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00) RETURNING id`,
      [companyId]
    );
    const catRes = await client.query(`INSERT INTO categories (company_id, brand_id, name) VALUES ($1, $2, 'Coffee') RETURNING id`, [companyId, brandId]);

    const prodRes = await client.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_kitchen_item)
       VALUES ($1, $2, $3, $4, 'P4-LATTE', 'Spanish Latte', 189.00, TRUE, TRUE) RETURNING id`,
      [companyId, brandId, catRes.rows[0].id, trRes.rows[0].id]
    );
    latteProdId = prodRes.rows[0].id;

    // Create Table 5 with 2 billing groups (Table 5A, Table 5B) + QR token
    table5QrToken = `qr_p4_t5_${Date.now()}`;
    const tRes = await client.query(
      `INSERT INTO restaurant_tables (company_id, table_number, name, capacity, billing_group_count, qr_token)
       VALUES ($1, 5, 'Table 5', 4, 2, $2) RETURNING id`,
      [companyId, table5QrToken]
    );
    table5Id = tRes.rows[0].id;

    const existingGroups = await client.query(
      `SELECT id, group_index FROM table_billing_groups WHERE table_id = $1 ORDER BY group_index ASC`,
      [table5Id]
    );
    if (existingGroups.rows.length >= 2) {
      group5AId = existingGroups.rows[0].id;
      group5BId = existingGroups.rows[1].id;
    } else {
      const gARes = await client.query(
        `INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label)
         VALUES ($1, $2, 1, 'A', 'Table 5A')
         ON CONFLICT (table_id, group_index) DO UPDATE SET display_label = EXCLUDED.display_label
         RETURNING id`,
        [companyId, table5Id]
      );
      group5AId = gARes.rows[0].id;

      const gBRes = await client.query(
        `INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label)
         VALUES ($1, $2, 2, 'B', 'Table 5B')
         ON CONFLICT (table_id, group_index) DO UPDATE SET display_label = EXCLUDED.display_label
         RETURNING id`,
        [companyId, table5Id]
      );
      group5BId = gBRes.rows[0].id;
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
});

test.after(async () => {
  await pool.query('DELETE FROM invoice_item_cogs_snapshots WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM batch_productions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_reservations WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM print_jobs WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kots WHERE company_id = $1)', [companyId]);
  await pool.query('DELETE FROM kots WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM payments WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM invoice_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM invoices WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM qr_order_requests WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM qr_guest_sessions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM table_order_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM table_sessions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM table_billing_groups WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM restaurant_tables WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_movement_ledger WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_balances WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM recipe_modifiers WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM recipe_components WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM product_recipes WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM ingredient_unit_conversions WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM inventory_items WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM units_of_measurement WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM stock_locations WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM products WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM categories WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM tax_rates WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM brands WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM invoice_sequences WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM printers WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM digital_menu_settings WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM order_cancellations WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM idempotency_keys WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]);
  await pool.query('DELETE FROM companies WHERE id = $1', [companyId]);
  await pool.end();
});

async function getBal(itemId) {
  const r = await pool.query(
    'SELECT quantity_on_hand, reserved_quantity FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3',
    [companyId, itemId, outletId]
  );
  return {
    onHand: Number(r.rows[0]?.quantity_on_hand || 0),
    reserved: Number(r.rows[0]?.reserved_quantity || 0)
  };
}

test('Phase 4 End-to-End Automatic Stock Deduction & POS Integration', async (t) => {
  let session5AId;
  let session5BId;
  let invoice5AId;

  await t.test('1. Setup Spanish Latte recipe (18g coffee, 200ml milk, 10g sugar) and opening stock (1000g, 5000ml, 500g)', async () => {
    const uomRes = await request(app).post('/api/v1/inventory/uom/seed-starter').set('Authorization', `Bearer ${adminToken}`);
    const uoms = uomRes.body.data;
    gUnitId = uoms.find((u) => u.code === 'g').id;
    mlUnitId = uoms.find((u) => u.code === 'ml').id;
    pcsUnitId = uoms.find((u) => u.code === 'pcs').id;

    const mk = async (sku, name, uomId, cost, stock) => {
      const r = await request(app)
        .post('/api/v1/inventory/items')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ sku, name, uomId, itemType: 'INGREDIENT', currentCost: cost, initialStock: stock, locationId: outletId });
      assert.equal(r.status, 201);
      return r.body.data.id;
    };

    coffeeId = await mk('P4-COF', 'Coffee', gUnitId, '1.00', '1000');
    milkId = await mk('P4-MLK', 'Milk', mlUnitId, '0.06', '5000');
    sugarId = await mk('P4-SUG', 'Sugar', gUnitId, '0.045', '500');

    const recRes = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: latteProdId,
        recipeName: 'Spanish Latte SOP',
        components: [
          { inventoryItemId: coffeeId, quantity: 18, uomId: gUnitId },
          { inventoryItemId: milkId, quantity: 200, uomId: mlUnitId },
          { inventoryItemId: sugarId, quantity: 10, uomId: gUnitId }
        ]
      });
    assert.equal(recRes.status, 201);
  });

  await t.test('2. Table 5A orders 2 lattes; Table 5B orders 3 lattes via QR -> Waiter approves Table 5B -> independent reservations', async () => {
    // Waiter opens Table 5A and adds 2 lattes
    const open5A = await tableService.openTableSession(companyId, table5Id, waiterUserId, { billingGroupId: group5AId });
    session5AId = open5A.sessionId;
    await tableService.addOrUpdateTableItems(companyId, session5AId, waiterUserId, [{ productId: latteProdId, quantity: 2 }]);

    // Physical stock unchanged, reserved = 36g coffee, 400ml milk, 20g sugar
    let c = await getBal(coffeeId);
    assert.equal(c.onHand, 1000);
    assert.equal(c.reserved, 36);

    // Customer submits 3 lattes via QR on Table 5B -> NOT reserved until Waiter approves!
    const conf = await digitalMenuService.confirmCustomerTable(table5QrToken, { customerName: 'Ashiq', requestedBillingGroupId: group5BId });
    const reqBRes = await request(app)
      .post(`/api/v1/public/menu/${table5QrToken}/orders`)
      .set('X-Guest-Token', conf.guestToken)
      .send({
        requestedBillingGroupId: group5BId,
        items: [{ productId: latteProdId, quantity: 3 }]
      });
    assert.equal(reqBRes.status, 201);
    const reqB = reqBRes.body.data;

    // Before approval: reservation still 36g
    c = await getBal(coffeeId);
    assert.equal(c.reserved, 36);

    // Waiter approves Table 5B QR order -> reserves +54g coffee (total 90g), +600ml milk (total 1000ml), +30g sugar (total 50g)
    const reqBId = reqB.requestId || reqB.id || reqB.request?.id;
    const appB = await digitalMenuService.approveQrOrderRequest(companyId, waiterUserId, 'WAITER', reqBId, { billingGroupId: group5BId });
    session5BId = appB.tableSession?.id || appB.tableSessionId || appB.sessionId || (
      await pool.query('SELECT id FROM table_sessions WHERE billing_group_id = $1 AND closed_at IS NULL LIMIT 1', [group5BId])
    ).rows[0]?.id;

    c = await getBal(coffeeId);
    const m = await getBal(milkId);
    const s = await getBal(sugarId);
    assert.equal(c.onHand, 1000);
    assert.equal(c.reserved, 90);
    assert.equal(m.reserved, 1000);
    assert.equal(s.reserved, 50);
  });

  await t.test('3. Admin edits recipe to 250ml milk AFTER orders accepted; Table 5A pays and consumes original 400ml while Table 5B stays reserved', async () => {
    // Prospective recipe edit v2: milk 250ml
    const v2 = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: latteProdId,
        recipeName: 'Spanish Latte v2',
        components: [
          { inventoryItemId: coffeeId, quantity: 18, uomId: gUnitId },
          { inventoryItemId: milkId, quantity: 250, uomId: mlUnitId },
          { inventoryItemId: sugarId, quantity: 10, uomId: gUnitId }
        ]
      });
    assert.equal(v2.status, 201);

    // Settle Table 5A (2 lattes = ₹378)
    const settle5A = await tableService.checkoutTableSession(companyId, session5AId, cashierUserId, {
      tenders: [{ method: 'CASH', amount: 378, tendered_amount: 378 }],
      expectedBillingGroupId: group5AId,
      idempotencyKey: `p4-settle-5a-${Date.now()}`
    });
    invoice5AId = settle5A.invoice.id;

    // Physical stock: 1000-36 = 964g coffee, 5000-400 = 4600ml milk, 500-20 = 480g sugar
    // Table 5B reservations remain active: 54g coffee, 600ml milk, 30g sugar
    const c = await getBal(coffeeId);
    const m = await getBal(milkId);
    const s = await getBal(sugarId);
    assert.equal(c.onHand, 964);
    assert.equal(c.reserved, 54);
    assert.equal(m.onHand, 4600);
    assert.equal(m.reserved, 600);
    assert.equal(s.onHand, 480);
    assert.equal(s.reserved, 30);

    // Verify COGS snapshot recorded for Table 5A
    const cogsRes = await pool.query('SELECT * FROM invoice_item_cogs_snapshots WHERE company_id = $1 AND invoice_id = $2', [companyId, invoice5AId]);
    assert.equal(cogsRes.rows.length, 1);
    assert.equal(cogsRes.rows[0].recipe_version, 1);
  });

  await t.test('4. Table 5B pays -> final stock 910g coffee, 4000ml milk, 450g sugar, 0 reserved', async () => {
    const idempKey5B = `p4-settle-5b-${Date.now()}`;
    await tableService.checkoutTableSession(companyId, session5BId, cashierUserId, {
      tenders: [{ method: 'CASH', amount: 567, tendered_amount: 567 }],
      expectedBillingGroupId: group5BId,
      idempotencyKey: idempKey5B
    });

    const c = await getBal(coffeeId);
    const m = await getBal(milkId);
    const s = await getBal(sugarId);
    assert.equal(c.onHand, 910);
    assert.equal(c.reserved, 0);
    assert.equal(m.onHand, 4000);
    assert.equal(m.reserved, 0);
    assert.equal(s.onHand, 450);
    assert.equal(s.reserved, 0);
  });

  await t.test('5. Cancellation before preparation releases reservation; cancellation after preparation records wastage once', async () => {
    // Open fresh session on 5A for 2 lattes -> reserves 36g coffee
    const sNew = await tableService.openTableSession(companyId, table5Id, waiterUserId, { billingGroupId: group5AId });
    await tableService.addOrUpdateTableItems(companyId, sNew.sessionId, waiterUserId, [{ productId: latteProdId, quantity: 2 }]);
    const itemRes = await pool.query('SELECT id FROM table_order_items WHERE session_id = $1', [sNew.sessionId]);
    const itemId = itemRes.rows[0].id;

    // Cancel 1 latte BEFORE preparation -> releases 18g coffee reservation without wastage
    await tableService.cancelDineInOrder(companyId, waiterUserId, 'WAITER', sNew.sessionId, {
      reason: 'Customer changed mind',
      items: [{ orderItemId: itemId, quantity: 1 }],
      prepared: false
    });
    let c = await getBal(coffeeId);
    assert.equal(c.onHand, 910);
    assert.equal(c.reserved, 18);

    // Cancel remaining 1 latte AFTER preparation -> records 18g coffee as WASTAGE
    await tableService.cancelDineInOrder(companyId, waiterUserId, 'WAITER', sNew.sessionId, {
      reason: 'Spilled after prep',
      items: [{ orderItemId: itemId, quantity: 1 }],
      prepared: true
    });
    c = await getBal(coffeeId);
    assert.equal(c.onHand, 892); // 910 - 18
    assert.equal(c.reserved, 0);
  });

  await t.test('6. BLOCK_ORDER shortage policy blocks order acceptance when available stock is insufficient', async () => {
    const polRes = await request(app)
      .patch('/api/v1/inventory/shortage-policy')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ policy: 'BLOCK_ORDER' });
    assert.equal(polRes.status, 200);

    const sBlk = await tableService.openTableSession(companyId, table5Id, waiterUserId, { billingGroupId: group5BId });
    await assert.rejects(
      () => tableService.addOrUpdateTableItems(companyId, sBlk.sessionId, waiterUserId, [{ productId: latteProdId, quantity: 100 }]),
      (err) => err.code === 'INSUFFICIENT_STOCK'
    );
  });

  await t.test('7. Batch production consumes raw ingredients once and produces prepared intermediate stock', async () => {
    const prepItemRes = await request(app)
      .post('/api/v1/inventory/items')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ sku: 'P4-PREP-SYR', name: 'Prepared Coffee Syrup', uomId: pcsUnitId, itemType: 'INTERMEDIATE', locationId: outletId });
    assert.equal(prepItemRes.status, 201);
    const prepItemId = prepItemRes.body.data.id;

    const batchRec = await request(app)
      .post('/api/v1/inventory/recipes/save')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        productId: latteProdId,
        recipeName: 'Syrup Batch',
        isBatchRecipe: true,
        servingsPerBatch: 10,
        preparedInventoryItemId: prepItemId,
        components: [{ inventoryItemId: sugarId, quantity: 100, uomId: gUnitId }]
      });
    assert.equal(batchRec.status, 201);

    const prodRun = await request(app)
      .post('/api/v1/inventory/batch-production')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ recipeId: batchRec.body.data.id, locationId: outletId, batchesCount: 1, actualUsableOutput: 10 });
    assert.equal(prodRun.status, 201);

    const sBal = await getBal(sugarId);
    const pBal = await getBal(prepItemId);
    assert.equal(sBal.onHand, 340); // 450 - 10 (prepared wastage) - 100 (batch production)
    assert.equal(pBal.onHand, 10);
  });
});
