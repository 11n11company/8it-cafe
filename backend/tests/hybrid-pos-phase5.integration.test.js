/**
 * 8it Cafe Hybrid Offline POS — Phase 5 Mandatory Financial Acceptance Scenario
 * Tests: Milk 20L + 5L receipt - 2L (10 coffees) - 0.5L wastage = 22.5L (22,500 ml),
 *        Coffee powder 2000g - 180g = 1820g,
 *        Electricity expense ₹1000 incurred / ₹400 paid from drawer / ₹600 outstanding,
 *        COGS snapshots, print history, gateway restart, and idempotent cloud reconciliation.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Pool } = require('pg');
const { config } = require('../src/config/env');
const { createApp } = require('../src/app');
const { createLocalGatewayApp } = require('../src/gateway/local-gateway.server');
const { GatewaySyncWorker } = require('../src/gateway/sync-worker');
const { signAccessToken } = require('../src/utils/jwt');
const { enqueueOutboxOperationTx } = require('../src/services/hybrid-sync.service');
const { applyProvisioningSnapshotToLocalDb } = require('../src/services/hybrid-provisioning.service');

describe('Phase 5 — Complete Inventory, COGS, Expense, Shift & Print Sync Acceptance', () => {
  let cloudPool;
  let localPool;
  let cloudApp;
  let cloudServer;
  let cloudBaseUrl;
  let localServer;
  let syncWorker;

  let companyId;
  let outletId;
  let locationId;
  let adminUserId;
  let cashierUserId;
  let adminToken;
  let gateway;
  let gatewayCred;

  let mlUomId;
  let gUomId;
  let milkItemId;
  let coffeeItemId;
  let brandId;
  let categoryId;
  let taxRateId;
  let coffeeProdId;
  let recipeId;
  let expCatId;
  let supplierId;
  let printerId;
  let shiftId;
  let invoiceId;
  let expenseId;

  async function req(baseUrl, method, urlPath, { token, headers = {}, body } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    const { connectionString: _omitConn, ...baseDb } = config.db;
    cloudPool = new Pool({ ...baseDb, database: process.env.HYBRID_CLOUD_DB || 'cafe_cloud_pos_test' });
    localPool = new Pool({ ...baseDb, database: process.env.HYBRID_LOCAL_DB || 'cafe_local_gateway_test' });

    cloudApp = createApp({ dbPool: cloudPool });
    cloudServer = cloudApp.listen(0);
    await new Promise((r) => cloudServer.once('listening', r));
    cloudBaseUrl = `http://127.0.0.1:${cloudServer.address().port}`;

    syncWorker = new GatewaySyncWorker({ dbPool: localPool, cloudBaseUrl, pollIntervalMs: 60000 });
    const built = createLocalGatewayApp({ dbPool: localPool, getWorkerStatus: () => syncWorker.getStatus() });
    localServer = built.app.listen(0);
    await new Promise((r) => localServer.once('listening', r));

    companyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    locationId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();
    mlUomId = crypto.randomUUID();
    gUomId = crypto.randomUUID();
    milkItemId = crypto.randomUUID();
    coffeeItemId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRateId = crypto.randomUUID();
    coffeeProdId = crypto.randomUUID();
    recipeId = crypto.randomUUID();
    expCatId = crypto.randomUUID();
    supplierId = crypto.randomUUID();
    printerId = crypto.randomUUID();
    shiftId = crypto.randomUUID();
    invoiceId = crypto.randomUUID();
    expenseId = crypto.randomUUID();

    await cloudPool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active, inventory_tracking_enabled)
       VALUES ($1, 'Phase5 Cafe Co', 'Phase5 Cafe', $2, '29', 'Karnataka', '9999999950', '500 Indiranagar', 'Bengaluru', '560038', TRUE, TRUE)`,
      [companyId, `29PH5${companyId.slice(0, 6).toUpperCase()}1Z5`]
    );
    await cloudPool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active) VALUES ($1, $2, 'MAIN', 'Main Outlet', TRUE, TRUE)`,
      [outletId, companyId]
    );
    await cloudPool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, name, code, is_default, is_active) VALUES ($1, $2, $3, 'Main Kitchen', 'KIT', TRUE, TRUE)`,
      [locationId, companyId, outletId]
    );

    const adminRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cashierRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    await cloudPool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES ($1, $3, $4, $6, '$2b$10$dummy', 'P5 Admin', TRUE, 1),
              ($2, $3, $5, $7, '$2b$10$dummy', 'P5 Cashier', TRUE, 1)`,
      [adminUserId, cashierUserId, companyId, adminRole, cashierRole, `p5_admin_${companyId.slice(0, 6)}`, `p5_cashier_${companyId.slice(0, 6)}`]
    );
    adminToken = signAccessToken({ sub: adminUserId, username: `p5_admin_${companyId.slice(0, 6)}`, role: 'ADMIN', companyId, tokenVersion: 1 });

    await cloudPool.query(
      `INSERT INTO units_of_measurement (id, company_id, code, name, conversion_factor, is_active)
       VALUES ($1, $3, 'ML', 'Millilitre', 1.000000, TRUE), ($2, $3, 'G', 'Gram', 1.000000, TRUE)`,
      [mlUomId, gUomId, companyId]
    );
    await cloudPool.query(
      `INSERT INTO inventory_items (id, company_id, uom_id, sku, name, item_type, current_cost)
       VALUES ($1, $4, $2, 'SKU-MILK', 'Fresh Milk', 'INGREDIENT', 0.0600),
              ($3, $4, $5, 'SKU-COF', 'Coffee Powder', 'INGREDIENT', 1.2000)`,
      [milkItemId, mlUomId, coffeeItemId, companyId, gUomId]
    );
    await cloudPool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
    await cloudPool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Coffee', TRUE)`, [categoryId, companyId, brandId]);
    await cloudPool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`, [taxRateId, companyId]);
    await cloudPool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_active)
       VALUES ($1, $2, $3, $4, $5, 'PROD-COF', 'Filter Coffee', 150.00, TRUE)`,
      [coffeeProdId, companyId, brandId, categoryId, taxRateId]
    );
    await cloudPool.query(
      `INSERT INTO product_recipes (id, company_id, product_id, version, is_active)
       VALUES ($1, $2, $3, 1, TRUE)`,
      [recipeId, companyId, coffeeProdId]
    );
    await cloudPool.query(
      `INSERT INTO expense_categories (id, company_id, name, code, expense_class, requires_approval, is_active)
       VALUES ($1, $2, 'Utilities', 'UTIL', 'OPERATING', FALSE, TRUE)`,
      [expCatId, companyId]
    );
    await cloudPool.query(
      `INSERT INTO suppliers (id, company_id, name, code, is_active) VALUES ($1, $2, 'Dairy Direct', 'SUP-DAIRY', TRUE)`,
      [supplierId, companyId]
    );
    await cloudPool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
       VALUES ($1, $2, 'REC-P5', 'Receipt Printer', 'COUNTER_RECEIPT', '127.0.0.1', 9100, TRUE)`,
      [printerId, companyId]
    );

    // Enroll & provision local gateway
    const enr = await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/enrollments`, {
      token: adminToken, body: { gatewayName: 'Phase5 Gateway' }
    });
    const reg = await req(cloudBaseUrl, 'POST', '/api/v1/sync/enroll', {
      body: { enrollmentToken: enr.data.data.enrollmentToken, companyId, outletId, deviceIdentity: 'P5-GW' }
    });
    gateway = reg.data.data.gateway;
    gatewayCred = reg.data.data.credential;
    syncWorker.gatewayId = gateway.id;
    syncWorker.gatewayCredential = gatewayCred;

    const prov = await req(cloudBaseUrl, 'GET', '/api/v1/sync/provision', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    await applyProvisioningSnapshotToLocalDb({ cloudBaseUrl, gateway, snapshotEnvelope: prov.data.data }, localPool);

    // Seed prerequisite inventory/expense/supplier masters on localPool & cloudPool opening stock (20L milk, 2kg coffee)
    for (const p of [cloudPool, localPool]) {
      await p.query(
        `INSERT INTO units_of_measurement (id, company_id, code, name, conversion_factor, is_active)
         VALUES ($1, $3, 'ML', 'Millilitre', 1.000000, TRUE), ($2, $3, 'G', 'Gram', 1.000000, TRUE)
         ON CONFLICT DO NOTHING`,
        [mlUomId, gUomId, companyId]
      );
      await p.query(
        `INSERT INTO inventory_items (id, company_id, uom_id, sku, name, item_type, current_cost)
         VALUES ($1, $4, $2, 'SKU-MILK', 'Fresh Milk', 'INGREDIENT', 0.0600),
                ($3, $4, $5, 'SKU-COF', 'Coffee Powder', 'INGREDIENT', 1.2000)
         ON CONFLICT DO NOTHING`,
        [milkItemId, mlUomId, coffeeItemId, companyId, gUomId]
      );
      await p.query(
        `INSERT INTO product_recipes (id, company_id, product_id, version, is_active)
         VALUES ($1, $2, $3, 1, TRUE) ON CONFLICT DO NOTHING`,
        [recipeId, companyId, coffeeProdId]
      );
      await p.query(
        `INSERT INTO expense_categories (id, company_id, name, code, expense_class, requires_approval, is_active)
         VALUES ($1, $2, 'Utilities', 'UTIL', 'OPERATING', FALSE, TRUE) ON CONFLICT DO NOTHING`,
        [expCatId, companyId]
      );
      await p.query(
        `INSERT INTO suppliers (id, company_id, name, code, is_active) VALUES ($1, $2, 'Dairy Direct', 'SUP-DAIRY', TRUE) ON CONFLICT DO NOTHING`,
        [supplierId, companyId]
      );
      await p.query(
        `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
         VALUES ($1, $2, $4, 20000.0000, 0, 0.0600), ($1, $3, $4, 2000.0000, 0, 1.2000)
         ON CONFLICT (company_id, inventory_item_id, location_id) DO NOTHING`,
        [companyId, milkItemId, coffeeItemId, locationId]
      );
    }

    await req(cloudBaseUrl, 'POST', '/api/v1/sync/heartbeat', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/activate`, { token: adminToken });
  });

  after(async () => {
    syncWorker?.stop();
    if (localServer?.listening) await new Promise((r) => localServer.close(r));
    if (cloudServer?.listening) await new Promise((r) => cloudServer.close(r));

    for (const p of [localPool, cloudPool]) {
      if (!p) continue;
      await p.query(`DELETE FROM local_gateway_state`).catch(() => {});
      await p.query(`DELETE FROM cash_drawer_movements WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM expense_payments WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM expenses WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM expense_categories WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM supplier_payments WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM suppliers WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM cashier_shifts WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM invoice_item_cogs_snapshots WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM stock_movement_ledger WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM stock_balances WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM product_recipes WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM inventory_items WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM units_of_measurement WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM print_jobs WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM payments WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM invoice_items WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM invoices WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM printers WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM products WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM tax_rates WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM categories WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM brands WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM sync_conflicts WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM sync_applied_operations WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM sync_outbox WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM audit_logs WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM users WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM companies WHERE id = $1`, [companyId]).catch(() => {});
      await p.end();
    }
  });

  it('Executes offline inventory, 10-coffee COGS sale, wastage, ₹1000/₹400 expense, shift close & exact cloud reconciliation', async () => {
    // Disconnect cloud completely
    await new Promise((r) => cloudServer.close(r));

    const client = await localPool.connect();
    try {
      await client.query('BEGIN');

      // 1. Open cashier shift (₹1,000 opening float)
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        aggregateType: 'CASHIER_SHIFT', aggregateId: shiftId, operationType: 'CASHIER_SHIFT_SYNC',
        payload: {
          shift: {
            id: shiftId, cashier_id: cashierUserId, opening_cash: 1000.00,
            expected_cash: 2100.00, closing_cash: 2100.00, cash_variance: 0.00, status: 'CLOSED'
          }
        }
      });

      // 2. Receive +5L (5000ml) milk
      const receiptMvId = crypto.randomUUID();
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        aggregateType: 'STOCK_MOVEMENT', aggregateId: receiptMvId, operationType: 'STOCK_MOVEMENT_SYNC',
        payload: {
          movement: {
            id: receiptMvId, inventory_item_id: milkItemId, location_id: locationId,
            movement_type: 'PURCHASE_RECEIPT', quantity: 5000.0000, balance_after: 25000.0000,
            unit_cost: 0.0600, total_cost: 300.0000, created_by: adminUserId
          }
        }
      });

      // 3. 10 coffees sold (₹1500.00) -> 2000ml milk + 180g coffee powder consumed + COGS snapshot
      const invItemId = crypto.randomUUID();
      const paymentId = crypto.randomUUID();
      const cogsId = crypto.randomUUID();
      const milkSaleMvId = crypto.randomUUID();
      const cofSaleMvId = crypto.randomUUID();
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        transactionGroupId: invoiceId,
        aggregateType: 'INVOICE', aggregateId: invoiceId, operationType: 'INVOICE_BUNDLE_SYNC',
        payload: {
          invoice: {
            id: invoiceId, invoice_number: 'INV-20261225-L01-00001', financial_year: '2026-27',
            cashier_id: cashierUserId, cashier_name_snapshot: 'P5 Cashier',
            company_legal_name_snapshot: 'Phase5 Cafe Co', company_gstin_snapshot: `29PH5${companyId.slice(0, 6).toUpperCase()}1Z5`,
            company_address_snapshot: '500 Indiranagar', subtotal_gross: 1500.00,
            total_taxable_amount: 1428.57, total_cgst_amount: 35.72, total_sgst_amount: 35.71,
            grand_total: 1500.00, payment_status: 'PAID', order_type: 'DINE_IN'
          },
          items: [{
            id: invItemId, product_id: coffeeProdId, brand_id: brandId,
            brand_name_snapshot: '8it Cafe', brand_code_snapshot: '8IT',
            item_name_snapshot: 'Filter Coffee', hsn_sac_code_snapshot: '996331',
            is_kitchen_item_snapshot: true, quantity: 10, unit_price: 150.00,
            gross_amount: 1500.00, taxable_value: 1428.57, tax_rate_percentage: 5.00,
            cgst_rate: 2.50, cgst_amount: 35.72, sgst_rate: 2.50, sgst_amount: 35.71, line_total: 1500.00
          }],
          payments: [{
            id: paymentId, payment_method: 'CASH', amount: 1500.00, tendered_amount: 1500.00, status: 'SUCCESS'
          }],
          cogsSnapshots: [{
            id: cogsId, invoice_item_id: invItemId, product_id: coffeeProdId, location_id: locationId,
            recipe_id: recipeId, recipe_version: 1, quantity_sold: 10, gross_amount: 1500.00,
            net_sales_excl_gst: 1428.57, ingredient_cost: 336.0000, packaging_cost: 0, total_cogs: 336.0000,
            cost_incomplete: false
          }],
          stockMovements: [
            {
              id: milkSaleMvId, inventory_item_id: milkItemId, location_id: locationId,
              movement_type: 'SALE', quantity: -2000.0000, balance_after: 23000.0000,
              unit_cost: 0.0600, total_cost: 120.0000, source_type: 'INVOICE', source_id: invoiceId
            },
            {
              id: cofSaleMvId, inventory_item_id: coffeeItemId, location_id: locationId,
              movement_type: 'SALE', quantity: -180.0000, balance_after: 1820.0000,
              unit_cost: 1.2000, total_cost: 216.0000, source_type: 'INVOICE', source_id: invoiceId
            }
          ]
        }
      });

      // 4. 500ml milk wastage
      const wasteMvId = crypto.randomUUID();
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        aggregateType: 'STOCK_MOVEMENT', aggregateId: wasteMvId, operationType: 'STOCK_MOVEMENT_SYNC',
        payload: {
          movement: {
            id: wasteMvId, inventory_item_id: milkItemId, location_id: locationId,
            movement_type: 'WASTAGE', quantity: -500.0000, balance_after: 22500.0000,
            unit_cost: 0.0600, total_cost: 30.0000, reason: 'Spilled milk'
          }
        }
      });

      // 5. Electricity expense ₹1,000 incurred, ₹400 paid from cash drawer (₹600 outstanding)
      const expPayId = crypto.randomUUID();
      const dmId = crypto.randomUUID();
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        aggregateType: 'EXPENSE', aggregateId: expenseId, operationType: 'EXPENSE_BUNDLE_SYNC',
        payload: {
          expense: {
            id: expenseId, location_id: locationId, expense_number: 'EXP-L01-0001',
            category_id: expCatId, category_name_snapshot: 'Utilities',
            description: 'Monthly Electricity Bill', amount: 1000.00, paid_amount: 400.00,
            incurred_date: '2026-12-25', approval_status: 'APPROVED', payment_status: 'PARTIALLY_PAID',
            attachment_sync_status: 'PENDING_UPLOAD', recorded_by: cashierUserId
          },
          payments: [{
            id: expPayId, payment_date: '2026-12-25', amount: 400.00, payment_method: 'CASH',
            payment_source: 'POS_CASH_DRAWER', shift_id: shiftId, recorded_by: cashierUserId
          }],
          drawerMovements: [{
            id: dmId, shift_id: shiftId, movement_type: 'EXPENSE_OUTFLOW', amount: 400.00,
            source_type: 'EXPENSE_PAYMENT', source_id: expPayId, recorded_by: cashierUserId
          }]
        }
      });

      // 6. Print history record
      const pjId = crypto.randomUUID();
      await enqueueOutboxOperationTx(client, {
        companyId, outletId, gatewayId: gateway.id, authorityGeneration: 1,
        aggregateType: 'PRINT_JOB', aggregateId: pjId, operationType: 'PRINT_JOB_SYNC',
        payload: {
          localPrintJobId: pjId, invoiceId, printerId, localStatus: 'COMPLETED',
          printPayload: { invoiceNumber: 'INV-20261225-L01-00001' }
        }
      });

      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Reconnect cloud & run sync twice (verifying idempotency)
    const port = Number(new URL(cloudBaseUrl).port);
    cloudServer = cloudApp.listen(port);
    await new Promise((r) => cloudServer.once('listening', r));

    const st1 = await syncWorker.runOnce();
    assert.equal(st1.cloudOnline, true);
    assert.equal(st1.lastAcknowledgedSeq, 6);

    const st2 = await syncWorker.runOnce();
    assert.equal(st2.cloudOnline, true);

    // Verify exact Milk balance = 22,500 ml (22.5 L) & Coffee powder = 1,820 g on cloud
    const milkBal = await cloudPool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, milkItemId]
    );
    assert.equal(Number(milkBal.rows[0].quantity_on_hand), 22500);

    const cofBal = await cloudPool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyId, coffeeItemId]
    );
    assert.equal(Number(cofBal.rows[0].quantity_on_hand), 1820);

    // Verify Historical COGS = 336.00 preserved
    const cogsRes = await cloudPool.query(
      `SELECT total_cogs, cost_incomplete FROM invoice_item_cogs_snapshots WHERE invoice_id = $1`,
      [invoiceId]
    );
    assert.equal(Number(cogsRes.rows[0].total_cogs), 336);
    assert.equal(cogsRes.rows[0].cost_incomplete, false);

    // Verify Expense: ₹1000 incurred, ₹400 paid, ₹600 outstanding, explicit PENDING_UPLOAD attachment state
    const expRes = await cloudPool.query(
      `SELECT amount, paid_amount, payment_status, attachment_sync_status FROM expenses WHERE id = $1`,
      [expenseId]
    );
    assert.equal(Number(expRes.rows[0].amount), 1000);
    assert.equal(Number(expRes.rows[0].paid_amount), 400);
    assert.equal(expRes.rows[0].payment_status, 'PARTIALLY_PAID');
    assert.equal(expRes.rows[0].attachment_sync_status, 'PENDING_UPLOAD');

    // Verify Print history synced with LOCAL_GATEWAY ownership & COMPLETED local_status
    const pjRes = await cloudPool.query(
      `SELECT ownership_mode, local_status FROM print_jobs WHERE invoice_id = $1`,
      [invoiceId]
    );
    assert.equal(pjRes.rows[0].ownership_mode, 'LOCAL_GATEWAY');
    assert.equal(pjRes.rows[0].local_status, 'COMPLETED');
  });
});
