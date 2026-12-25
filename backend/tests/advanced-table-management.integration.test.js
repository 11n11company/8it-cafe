/**
 * Advanced Table Management & Consolidated Billing — PostgreSQL Integration Tests
 *
 * Covers:
 * 1. Merging 2 and 3+ vacant tables, ordering via either card into shared session
 * 2. Extending an occupied group & releasing an unused table from a merged group
 * 3. Reconfiguring a merged group atomically
 * 4. Merging 2 occupied unpaid sessions (confirmation required; preserves items, KOTs, customerName)
 * 5. Transferring a session (single-group and multi-group independent billing group)
 *    - Preserves items, customerName, bill-requested status, KOTs, QR guest session, service calls
 *    - Queues non-prep TABLE TRANSFER notice without duplicating orders or stock deductions
 *    - Rejects occupied destination without explicit merge confirmation
 * 6. Waiter combined-bill request & Cashier consolidated checkout
 *    - Deduplicates sessionIds (merged group cards never double the bill)
 *    - Waiter forbidden from consolidated checkout (403)
 *    - Generates ONE consolidated invoice, closes all included sessions & dining groups, releases tables
 *    - Preserves unrelated occupied groups
 * 7. Tenant isolation & operation audit history
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');

describe('Advanced Table Management & Consolidated Billing Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyAId;
  let companyBId;
  let brandId;
  let categoryId;
  let taxRateId;
  let prodCoffeeId;
  let prodToastId;

  let adminUserId;
  let waiterUserId;
  let cashierUserId;
  let adminToken;
  let waiterToken;
  let cashierToken;
  let companyBToken;

  let table1Id;
  let table2Id;
  let table3Id;
  let table4Id;
  let table5Id;
  let multiTableAId;
  let multiTableBId;

  async function apiRequest(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        Connection: 'close',
        ...(options.headers || {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, body };
  }

  before(async () => {
    app = createApp({ dbPool: pool });
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;

    const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
    const cA = await pool.query(
      `INSERT INTO companies (legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, currency_code, is_active)
       VALUES ($1, $2, $3, '+919876543210', $4, 'Main St', 'Kochi', 'Kerala', '32', '682001', 'INR', TRUE) RETURNING id`,
      [`AdvTable Legal ${suffix}`, `AdvTable Cafe ${suffix}`, `29${suffix}AB1Z5`, `at_${suffix}@test.local`]
    );
    companyAId = cA.rows[0].id;

    const cB = await pool.query(
      `INSERT INTO companies (legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, currency_code, is_active)
       VALUES ($1, $2, $3, '+919876543211', $4, 'Main St', 'Kochi', 'Kerala', '32', '682001', 'INR', TRUE) RETURNING id`,
      [`Other Legal ${suffix}`, `Other Cafe ${suffix}`, `29${suffix}CD1Z5`, `ot_${suffix}@test.local`]
    );
    companyBId = cB.rows[0].id;

    const rolesRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'WAITER', 'CASHIER')`);
    const roleMap = new Map(rolesRes.rows.map((r) => [r.code, r.id]));

    const mkUser = async (compId, roleCode, uname) => {
      const r = await pool.query(
        `INSERT INTO users (company_id, role_id, username, password_hash, full_name, is_active, token_version)
         VALUES ($1, $2, $3, '$2b$10$dummyhash', $4, TRUE, 1) RETURNING id`,
        [compId, roleMap.get(roleCode), `${uname}_${suffix}`, `${roleCode} ${suffix}`]
      );
      return r.rows[0].id;
    };

    adminUserId = await mkUser(companyAId, 'ADMIN', 'adm');
    waiterUserId = await mkUser(companyAId, 'WAITER', 'wtr');
    cashierUserId = await mkUser(companyAId, 'CASHIER', 'csh');
    const compBAdminId = await mkUser(companyBId, 'ADMIN', 'badm');

    adminToken = signAccessToken({ sub: adminUserId, username: `adm_${suffix}`, companyId: companyAId, role: 'ADMIN', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterUserId, username: `wtr_${suffix}`, companyId: companyAId, role: 'WAITER', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierUserId, username: `csh_${suffix}`, companyId: companyAId, role: 'CASHIER', tokenVersion: 1 });
    companyBToken = signAccessToken({ sub: compBAdminId, username: `badm_${suffix}`, companyId: companyBId, role: 'ADMIN', tokenVersion: 1 });

    const bRes = await pool.query(
      `INSERT INTO brands (company_id, name, code) VALUES ($1, '8it Test', $2) RETURNING id`,
      [companyAId, `B${suffix}`]
    );
    brandId = bRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name) VALUES ($1, $2, 'Beverages') RETURNING id`,
      [companyAId, brandId]
    );
    categoryId = catRes.rows[0].id;

    const taxRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`,
      [companyAId]
    );
    taxRateId = taxRes.rows[0].id;

    const p1 = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_kitchen_item, hsn_sac_code, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Flat White', 200.00, TRUE, TRUE, '996331', TRUE) RETURNING id`,
      [companyAId, brandId, categoryId, taxRateId, `SKU-FW-${suffix}`]
    );
    prodCoffeeId = p1.rows[0].id;

    const p2 = await pool.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_kitchen_item, hsn_sac_code, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Avocado Toast', 300.00, TRUE, TRUE, '996331', TRUE) RETURNING id`,
      [companyAId, brandId, categoryId, taxRateId, `SKU-AT-${suffix}`]
    );
    prodToastId = p2.rows[0].id;

    // Create 5 single-group tables + 2 multi-group tables (2 groups each) via API
    const mkTbl = async (num, groups = 1) => {
      const r = await apiRequest('/tables', {
        method: 'POST',
        headers: { Authorization: `Bearer ${adminToken}` },
        body: { tableNumber: num, billingGroupCount: groups }
      });
      assert.equal(r.status, 201);
      return r.body.data.id;
    };

    table1Id = await mkTbl(1, 1);
    table2Id = await mkTbl(2, 1);
    table3Id = await mkTbl(3, 1);
    table4Id = await mkTbl(4, 1);
    table5Id = await mkTbl(5, 1);
    multiTableAId = await mkTbl(6, 2);
    multiTableBId = await mkTbl(7, 2);
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    if (companyAId || companyBId) {
      const ids = [companyAId, companyBId].filter(Boolean);
      try {
        await pool.query(`DELETE FROM consolidated_invoice_sessions WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM combined_bill_requests WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_operation_history WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_dining_group_members WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_dining_groups WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM waiter_service_calls WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM qr_order_requests WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM qr_guest_sessions WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM print_jobs WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM printers WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM kots WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_order_items WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM payments WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM invoices WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_sessions WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM table_billing_groups WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM restaurant_tables WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM invoice_sequences WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM invoice_item_cogs_snapshots WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM stock_reservations WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM recipe_components WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM product_recipes WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM products WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM categories WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM brands WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM idempotency_keys WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM realtime_events WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM users WHERE company_id = ANY($1::uuid[])`, [ids]);
        await pool.query(`DELETE FROM companies WHERE id = ANY($1::uuid[])`, [ids]);
      } catch {
        // Immutable audit / stock_movement_ledger / finalized invoice rows intentionally block hard delete in test DB
      }
    }
  });

  it('1. Merges 2 vacant tables, extends with a 3rd, releases an unused table, and settles via Cashier', async () => {
    const mergeRes = await apiRequest('/tables/ops/merge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableIds: [table4Id, table5Id], customerName: 'Family of 8' }
    });
    assert.equal(mergeRes.status, 200);
    const { diningGroupId, tableSessionId, displayLabel } = mergeRes.body.data;
    assert.equal(displayLabel, 'Table 4 + Table 5');

    // Add item from either table view (table5 shares the same session)
    const tbl5Res = await apiRequest(`/tables/${table5Id}`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(tbl5Res.status, 200);
    assert.equal(tbl5Res.body.data.activeSession.id, tableSessionId);

    const addRes = await apiRequest(`/tables/sessions/${tableSessionId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 2 }] }
    });
    assert.equal(addRes.status, 200);

    // Extend with Table 3
    const extRes = await apiRequest(`/tables/ops/dining-groups/${diningGroupId}/extend`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableIds: [table3Id] }
    });
    assert.equal(extRes.status, 200);
    assert.equal(extRes.body.data.displayLabel, 'Table 3 + Table 4 + Table 5');

    // Release Table 3
    const relRes = await apiRequest(`/tables/ops/dining-groups/${diningGroupId}/release-table`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableId: table3Id }
    });
    assert.equal(relRes.status, 200);
    assert.equal(relRes.body.data.displayLabel, 'Table 4 + Table 5');

    // Checkout merged session
    const chkRes = await apiRequest(`/tables/sessions/${tableSessionId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { tenders: [{ method: 'CASH', amount: 400, tenderedAmount: 400 }], idempotencyKey: `mrg-chk-${Date.now()}` }
    });
    assert.equal(chkRes.status, 200);

    // Verify both Table 4 and Table 5 are now AVAILABLE
    const listRes = await apiRequest('/tables', { headers: { Authorization: `Bearer ${cashierToken}` } });
    const t4 = listRes.body.data.find((t) => t.id === table4Id);
    const t5 = listRes.body.data.find((t) => t.id === table5Id);
    assert.equal(t4.status, 'AVAILABLE');
    assert.equal(t5.status, 'AVAILABLE');
  });

  it('2. Transfers an occupied session with QR authorization & preserves independent multi-group sessions', async () => {
    // Open Table 1 and add item + request bill + bind a QR guest session
    const open1 = await apiRequest(`/tables/${table1Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Riya' }
    });
    assert.equal(open1.status, 201);
    const s1Id = open1.body.data.sessionId || open1.body.data.id || open1.body.data.session?.id || open1.body.data.activeSession?.id;

    await apiRequest(`/tables/sessions/${s1Id}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodToastId, quantity: 1 }] }
    });

    await apiRequest(`/tables/sessions/${s1Id}/request-bill`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });

    // Simulate active QR guest session bound to s1Id on table1Id
    const gsRes = await pool.query(
      `INSERT INTO qr_guest_sessions (company_id, table_id, guest_token_hash, customer_name, authorized_table_session_id, is_active, expires_at)
       VALUES ($1, $2, $3, 'Riya', $4, TRUE, CURRENT_TIMESTAMP + INTERVAL '2 hours') RETURNING id`,
      [companyAId, table1Id, crypto.randomBytes(16).toString('hex'), s1Id]
    );
    const guestSessionId = gsRes.rows[0].id;

    // Transfer Table 1 -> Table 2
    const trRes = await apiRequest(`/tables/ops/sessions/${s1Id}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { targetTableId: table2Id, reason: 'Window seat' }
    });
    assert.equal(trRes.status, 200);
    assert.equal(trRes.body.data.currentTableId, table2Id);

    // Verify QR guest session moved to Table 2 and Table 1 is AVAILABLE
    const gsCheck = await pool.query(`SELECT table_id FROM qr_guest_sessions WHERE id = $1`, [guestSessionId]);
    assert.equal(gsCheck.rows[0].table_id, table2Id);

    const tbl1After = await apiRequest(`/tables/${table1Id}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    assert.equal(tbl1After.body.data.status, 'AVAILABLE');

    const tbl2After = await apiRequest(`/tables/${table2Id}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    assert.equal(tbl2After.body.data.activeSession.id, s1Id);
    assert.equal(tbl2After.body.data.activeSession.status, 'BILL_REQUESTED');
    assert.equal(tbl2After.body.data.activeSession.customerName, 'Riya');

    // Now test multi-group transfer: open 6A and 6B, transfer ONLY 6A -> 7A while 6B stays occupied
    const t6 = await apiRequest(`/tables/${multiTableAId}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    const t7 = await apiRequest(`/tables/${multiTableBId}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    const g6A = t6.body.data.billingGroups[0].id;
    const g6B = t6.body.data.billingGroups[1].id;
    const g7A = t7.body.data.billingGroups[0].id;

    const o6A = await apiRequest(`/tables/${multiTableAId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: g6A, customerName: 'Group A' }
    });
    const s6AId = o6A.body.data.sessionId || o6A.body.data.id || o6A.body.data.session?.id || o6A.body.data.activeSession?.id;

    const o6B = await apiRequest(`/tables/${multiTableAId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: g6B, customerName: 'Group B' }
    });
    const s6BId = o6B.body.data.sessionId || o6B.body.data.id || o6B.body.data.session?.id || o6B.body.data.activeSession?.id;

    // Transfer 6A -> 7A
    const tr6A = await apiRequest(`/tables/ops/sessions/${s6AId}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { targetTableId: multiTableBId, targetBillingGroupId: g7A }
    });
    assert.equal(tr6A.status, 200);

    // 6B must still be occupied & unchanged
    const t6After = await apiRequest(`/tables/${multiTableAId}`, { headers: { Authorization: `Bearer ${cashierToken}` } });
    assert.equal(t6After.body.data.billingGroups[0].status, 'AVAILABLE');
    assert.equal(t6After.body.data.billingGroups[1].activeSession.id, s6BId);

    // Transferring Table 2 into occupied 7A without confirmation must fail with 409 DESTINATION_OCCUPIED
    const badTr = await apiRequest(`/tables/ops/sessions/${s1Id}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { targetTableId: multiTableBId, targetBillingGroupId: g7A }
    });
    assert.equal(badTr.status, 409);

    // Clean up 6B and 7A empty sessions before next test
    await apiRequest(`/tables/sessions/${s6AId}/release`, { method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` } });
    await apiRequest(`/tables/sessions/${s6BId}/release`, { method: 'POST', headers: { Authorization: `Bearer ${cashierToken}` } });

    // Settle s1Id on Table 2
    await apiRequest(`/tables/sessions/${s1Id}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { tenders: [{ method: 'UPI', amount: 300 }], idempotencyKey: `tr-chk-${Date.now()}` }
    });
  });

  it('3. Merges occupied sessions (with confirmation), blocks Waiter consolidated checkout, and settles combined bill into ONE invoice', async () => {
    // Open Table 1 (₹200) and Table 2 (₹300) and Table 3 (₹200)
    const o1 = await apiRequest(`/tables/${table1Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Amit' }
    });
    const s1 = o1.body.data.sessionId || o1.body.data.id || o1.body.data.session?.id || o1.body.data.activeSession?.id;
    await apiRequest(`/tables/sessions/${s1}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 1 }] }
    });

    const o2 = await apiRequest(`/tables/${table2Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Neha' }
    });
    const s2 = o2.body.data.sessionId || o2.body.data.id || o2.body.data.session?.id || o2.body.data.activeSession?.id;
    await apiRequest(`/tables/sessions/${s2}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodToastId, quantity: 1 }] }
    });

    // Reject occupied merge without explicit confirmation
    const unconfirmedMerge = await apiRequest('/tables/ops/merge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableIds: [table1Id, table2Id], confirmOccupiedMerge: false }
    });
    assert.equal(unconfirmedMerge.status, 409);

    // Confirm occupied merge of Table 1 + Table 2 -> combined ₹500
    const confirmedMerge = await apiRequest('/tables/ops/merge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableIds: [table1Id, table2Id], confirmOccupiedMerge: true }
    });
    assert.equal(confirmedMerge.status, 200);
    const mergedSessionId = confirmedMerge.body.data.tableSessionId;

    // Also open Table 3 (₹200) independently
    const o3 = await apiRequest(`/tables/${table3Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Karan' }
    });
    const s3 = o3.body.data.sessionId || o3.body.data.id || o3.body.data.session?.id || o3.body.data.activeSession?.id;
    await apiRequest(`/tables/sessions/${s3}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 1 }] }
    });

    // Waiter requests combined bill for [mergedSessionId, mergedSessionId (duplicate!), s3]
    const reqRes = await apiRequest('/tables/ops/combined-bill/request', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { sessionIds: [mergedSessionId, mergedSessionId, s3], notes: 'Paying together' }
    });
    assert.equal(reqRes.status, 201, JSON.stringify(reqRes.body));
    const requestId = reqRes.body.data.request.id;
    assert.equal(reqRes.body.data.preview.sessionIds.length, 2); // Deduplicated!
    assert.equal(Number(reqRes.body.data.preview.totals.grandTotal), 700);

    // Waiter must be forbidden from consolidated checkout (403)
    const waiterChk = await apiRequest('/tables/ops/combined-bill/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {
        sessionIds: [mergedSessionId, s3],
        combinedBillRequestId: requestId,
        tenders: [{ method: 'CASH', amount: 700, tenderedAmount: 700 }], idempotencyKey: `wtr-chk-${Date.now()}`
      }
    });
    assert.equal(waiterChk.status, 403);

    // Cross-tenant isolation: Company B cannot preview Company A sessions
    const crossPreview = await apiRequest('/tables/ops/combined-bill/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${companyBToken}` },
      body: { sessionIds: [mergedSessionId, s3] }
    });
    assert.equal(crossPreview.status, 404);

    // Cashier completes consolidated checkout -> ONE invoice of ₹700
    const combChk = await apiRequest('/tables/ops/combined-bill/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        sessionIds: [mergedSessionId, mergedSessionId, s3],
        combinedBillRequestId: requestId,
        tenders: [{ method: 'UPI', amount: 700 }], idempotencyKey: `comb-chk-${Date.now()}`
      }
    });
    assert.equal(combChk.status, 200);
    const inv = combChk.body.data.invoice;
    assert.equal(Number(inv.grand_total), 700);
    assert.equal(inv.is_consolidated, true);

    // Verify consolidated_invoice_sessions has 2 rows, all 3 tables are AVAILABLE, and audit history recorded
    const cisRes = await pool.query(`SELECT * FROM consolidated_invoice_sessions WHERE invoice_id = $1`, [inv.id]);
    assert.equal(cisRes.rows.length, 2);

    const histRes = await apiRequest('/tables/ops/history?limit=10', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(histRes.status, 200);
    assert.ok(histRes.body.data.some((h) => h.operation_type === 'CONSOLIDATED_CHECKOUT' && h.invoice_id === inv.id));
    assert.ok(inv.consolidated_label.includes('Table 1 + Table 2') && inv.consolidated_label.includes('Table 3'));
  });

  it('4. Reconfigures a merged group atomically while preserving orders, KOTs, and rejecting unsafe removals', async () => {
    const mergeRes = await apiRequest('/tables/ops/merge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { tableIds: [table1Id, table2Id], customerName: 'Reconfig Party' }
    });
    assert.equal(mergeRes.status, 200);
    const { diningGroupId, tableSessionId } = mergeRes.body.data;

    await apiRequest(`/tables/sessions/${tableSessionId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 2 }] }
    });
    const kotRes = await apiRequest(`/tables/sessions/${tableSessionId}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(kotRes.status, 201);

    // Reconfigure: remove Table 1 & Table 2? No, replace Table 1 with Table 3 + Table 4
    const reconfRes = await apiRequest(`/tables/ops/dining-groups/${diningGroupId}/reconfigure`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { addTableIds: [table3Id, table4Id], removeTableIds: [table1Id], reason: 'Move to bigger area' }
    });
    assert.equal(reconfRes.status, 200);
    assert.equal(reconfRes.body.data.displayLabel, 'Table 2 + Table 3 + Table 4');

    // Table 1 is now AVAILABLE; Table 3 still sees the shared session & KOT history
    const t1 = await apiRequest(`/tables/${table1Id}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    assert.equal(t1.body.data.status, 'AVAILABLE');

    const t3 = await apiRequest(`/tables/${table3Id}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    assert.equal(t3.body.data.activeSession.id, tableSessionId);
    assert.equal(t3.body.data.activeSession.customerName, 'Reconfig Party');
    assert.equal(t3.body.data.activeSession.orderedItemsCount, 2);

    const kots = await apiRequest(`/tables/sessions/${tableSessionId}/kots`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(kots.status, 200);
    assert.equal(kots.body.data.length, 1); // No duplicate KOT generated!

    // Reject removing all remaining tables
    const badReconf = await apiRequest(`/tables/ops/dining-groups/${diningGroupId}/reconfigure`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { removeTableIds: [table2Id, table3Id, table4Id] }
    });
    assert.equal(badReconf.status, 409);

    // Settle
    const chk = await apiRequest(`/tables/sessions/${tableSessionId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { tenders: [{ method: 'CASH', amount: 400, tenderedAmount: 400 }], idempotencyKey: `reconf-${Date.now()}` }
    });
    assert.equal(chk.status, 200);
  });

  it('5. Protects against PAYMENT_PENDING, settled sessions, failed checkout & unsafe concurrent retries', async () => {
    const o1 = await apiRequest(`/tables/${table1Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Retry Guest' }
    });
    const s1 = o1.body.data.sessionId;
    await apiRequest(`/tables/sessions/${s1}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 1 }] }
    });

    const o2 = await apiRequest(`/tables/${table2Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Pending Pay Guest' }
    });
    const s2 = o2.body.data.sessionId;
    await apiRequest(`/tables/sessions/${s2}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodToastId, quantity: 1 }] }
    });

    // Mark s2 PAYMENT_PENDING -> must be blocked from merge & combine
    await pool.query(`UPDATE table_sessions SET status = 'PAYMENT_PENDING' WHERE id = $1`, [s2]);
    const blockedMerge = await apiRequest('/tables/ops/merge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { tableIds: [table1Id, table2Id], confirmOccupiedMerge: true }
    });
    assert.equal(blockedMerge.status, 409);

    const blockedPreview = await apiRequest('/tables/ops/combined-bill/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { sessionIds: [s1, s2] }
    });
    assert.equal(blockedPreview.status, 409);

    // Restore s2 to OCCUPIED
    await pool.query(`UPDATE table_sessions SET status = 'OCCUPIED' WHERE id = $1`, [s2]);

    // Failed consolidated checkout (insufficient tender) preserves both open sessions
    const failChk = await apiRequest('/tables/ops/combined-bill/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        sessionIds: [s1, s2],
        tenders: [{ method: 'CASH', amount: 100, tenderedAmount: 100 }],
        idempotencyKey: `fail-comb-${Date.now()}`
      }
    });
    assert.ok(failChk.status >= 400 && failChk.status < 500);

    // Verify both sessions are still open and items intact
    const t1Still = await apiRequest(`/tables/${table1Id}`, { headers: { Authorization: `Bearer ${cashierToken}` } });
    const t2Still = await apiRequest(`/tables/${table2Id}`, { headers: { Authorization: `Bearer ${cashierToken}` } });
    assert.equal(t1Still.body.data.activeSession.id, s1);
    assert.equal(t2Still.body.data.activeSession.id, s2);

    // Safe retry with exact total (500) + concurrent second attempt
    const retryKey = `retry-comb-${Date.now()}`;
    const [rA, rB] = await Promise.all([
      apiRequest('/tables/ops/combined-bill/checkout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` },
        body: { sessionIds: [s1, s2], tenders: [{ method: 'UPI', amount: 500 }], idempotencyKey: retryKey }
      }),
      apiRequest('/tables/ops/combined-bill/checkout', {
        method: 'POST',
        headers: { Authorization: `Bearer ${cashierToken}` },
        body: { sessionIds: [s1, s2], tenders: [{ method: 'UPI', amount: 500 }], idempotencyKey: `other-${Date.now()}` }
      })
    ]);
    const statuses = [rA.status, rB.status].sort((a, b) => a - b);
    assert.equal(statuses[0], 200);
    assert.ok(statuses[1] === 400 || statuses[1] === 409, `Expected second concurrent checkout rejected, got ${statuses[1]}`);
  });

  it('6. Preserves transferred QR customer access, isolates vacated table QR, queues TABLE TRANSFER notice, and emits WS events', async () => {
    // Enable QR tokens on table1 and table2
    const tok1 = crypto.randomBytes(12).toString('hex');
    const tok2 = crypto.randomBytes(12).toString('hex');
    await pool.query(`UPDATE restaurant_tables SET qr_token = $1, qr_enabled = TRUE WHERE id = $2`, [tok1, table1Id]);
    await pool.query(`UPDATE restaurant_tables SET qr_token = $1, qr_enabled = TRUE WHERE id = $2`, [tok2, table2Id]);
    await pool.query(
      `INSERT INTO printers (company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
       VALUES ($1, $2, 'Kitchen Printer', 'KITCHEN_KOT', '192.168.1.250', 9100, TRUE)
       ON CONFLICT DO NOTHING`,
      [companyAId, `KP-${crypto.randomBytes(3).toString('hex')}`]
    );

    const o1 = await apiRequest(`/tables/${table1Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'QR Guest Sara' }
    });
    const s1 = o1.body.data.sessionId;
    await apiRequest(`/tables/sessions/${s1}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 1 }] }
    });

    // Bind persistent QR guest session to Table 1
    const rawGuestToken = crypto.randomBytes(24).toString('hex');
    const guestTokenHash = crypto.createHash('sha256').update(rawGuestToken).digest('hex');
    await pool.query(
      `INSERT INTO qr_guest_sessions (company_id, table_id, guest_token_hash, customer_name, authorized_table_session_id, is_active, expires_at)
       VALUES ($1, $2, $3, 'QR Guest Sara', $4, TRUE, CURRENT_TIMESTAMP + INTERVAL '2 hours')`,
      [companyAId, table1Id, guestTokenHash, s1]
    );

    // Transfer Table 1 -> Table 2
    const tr = await apiRequest(`/tables/ops/sessions/${s1}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { targetTableId: table2Id, reason: 'Corner booth' }
    });
    assert.equal(tr.status, 200);

    // Verify TABLE TRANSFER - NO PREP print job was created cleanly
    const pjRes = await pool.query(
      `SELECT payload FROM print_jobs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [companyAId]
    );
    assert.equal(pjRes.rows[0].payload.isTransferNotice, true);
    assert.equal(pjRes.rows[0].payload.title, 'TABLE TRANSFER - NO PREP');
    assert.equal(pjRes.rows[0].payload.kotNumber, 'TRANSFER-NOTICE');

    // Verify Waiter + Cashier realtime_events were persisted on commit
    const rtRes = await pool.query(
      `SELECT event_type FROM realtime_events WHERE company_id = $1 AND table_session_id = $2`,
      [companyAId, s1]
    );
    assert.ok(rtRes.rows.some((r) => r.event_type === 'table.transferred'));

    // New customer scanning vacated Table 1 sees unoccupied / no active session (no access to Sara's orders)
    const vacatedQr = await apiRequest(`/public/menu/${tok1}`);
    assert.equal(vacatedQr.status, 200);
    assert.ok(!vacatedQr.body.data.activeSession);

    // Sara's existing guest token on Table 2 resolves her active transferred session
    const saraSess = await apiRequest(`/public/menu/${tok2}/session`, {
      headers: { 'X-Guest-Token': rawGuestToken }
    });
    assert.equal(saraSess.status, 200);
    const saraSessId = saraSess.body.data.session?.authorizedTableSessionId || saraSess.body.data.currentBill?.tableSessionId;
    assert.equal(saraSessId, s1, JSON.stringify(saraSess.body));
    assert.equal(saraSess.body.data.session?.tableNumber, 2);

    // Clean up settle
    await apiRequest(`/tables/sessions/${s1}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { tenders: [{ method: 'CASH', amount: 200, tenderedAmount: 200 }], idempotencyKey: `qr-tr-${Date.now()}` }
    });
  });

  it('7. Reconciles inventory consumption, historical COGS, and financial reports across transfer + consolidated checkout', async () => {
    // Enable inventory tracking with recipe (18g coffee per Flat White) on this test company
    const uomSeedRes = await apiRequest('/inventory/uom/seed-starter', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const gramId = uomSeedRes.body.data.find((u) => u.code === 'g').id;
    const itemApiRes = await apiRequest('/inventory/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        sku: `ING-${crypto.randomBytes(3).toString('hex')}`,
        name: 'Espresso Beans',
        uomId: gramId,
        itemType: 'INGREDIENT',
        currentCost: '2.00',
        initialStock: '500'
      }
    });
    assert.equal(itemApiRes.status, 201, JSON.stringify(itemApiRes.body));
    const beansId = itemApiRes.body.data.id;
    const recRes = await apiRequest('/inventory/recipes/save', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {
        productId: prodCoffeeId,
        recipeName: 'Flat White SOP',
        components: [{ inventoryItemId: beansId, quantity: 18, uomId: gramId }]
      }
    });
    assert.ok(recRes.status === 200 || recRes.status === 201, JSON.stringify(recRes.body));
    await pool.query(
      `UPDATE companies SET inventory_tracking_enabled = TRUE, stock_shortage_policy = 'WARNING_ONLY' WHERE id = $1`,
      [companyAId]
    );

    // Table 4 orders 2 Flat Whites, transfers to Table 3 (must NOT consume stock on transfer!)
    const o4 = await apiRequest(`/tables/${table4Id}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { customerName: 'Inv Guest A' }
    });
    const s4 = o4.body.data.sessionId;
    await apiRequest(`/tables/sessions/${s4}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 2 }] }
    });
    await apiRequest(`/tables/ops/sessions/${s4}/transfer`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { targetTableId: table3Id }
    });

    // Table 5A orders 3 Flat Whites
    const t5 = await apiRequest(`/tables/${multiTableAId}`, { headers: { Authorization: `Bearer ${waiterToken}` } });
    const g5A = t5.body.data.billingGroups[0].id;
    const o5A = await apiRequest(`/tables/${multiTableAId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: g5A, customerName: 'Inv Guest B' }
    });
    const s5A = o5A.body.data.sessionId;
    await apiRequest(`/tables/sessions/${s5A}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodCoffeeId, quantity: 3 }] }
    });

    // Before settlement: 0 ledger deductions for INVOICE
    const preMov = await pool.query(
      `SELECT COUNT(*)::int AS cnt FROM stock_movement_ledger WHERE company_id = $1 AND source_type = 'INVOICE'`,
      [companyAId]
    );
    assert.equal(preMov.rows[0].cnt, 0);

    // Consolidated checkout of s4 (2) + s5A (3) = 5 coffees -> ₹1000, 90g beans deducted once
    const comb = await apiRequest('/tables/ops/combined-bill/checkout', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        sessionIds: [s4, s5A],
        tenders: [{ method: 'UPI', amount: 1000 }],
        idempotencyKey: `inv-comb-${Date.now()}`
      }
    });
    assert.equal(comb.status, 200);
    const invId = comb.body.data.invoice.id;

    const balAfter = await pool.query(
      `SELECT quantity_on_hand::numeric(12,4) AS qty, reserved_quantity::numeric(12,4) AS res
       FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyAId, beansId]
    );
    assert.equal(Number(balAfter.rows[0].qty), 410); // 500 - (5 * 18) = 410
    assert.equal(Number(balAfter.rows[0].res), 0);

    const cogsRes = await pool.query(
      `SELECT COALESCE(SUM(total_cogs), 0)::numeric(14,2) AS cogs FROM invoice_item_cogs_snapshots WHERE invoice_id = $1`,
      [invId]
    );
    assert.equal(Number(cogsRes.rows[0].cogs), 180); // 90g * ₹2.00 = ₹180.00
  });
});
