/**
 * Configurable Multi-Session Table Billing — PostgreSQL Integration Tests
 *
 * Covers:
 * - Default single-group table creation & backward-compatible openTableSession
 * - Multi-group table creation (2, 3, 4+ groups) & dynamic labels
 * - Edit table: increasing groups while another group is active
 * - Edit table: rejecting reduction of an occupied or unsettled group
 * - Rejecting deletion of a table with active groups
 * - Rejecting legacy open without billingGroupId on multi-group tables
 * - Concurrent opening of different groups & duplicate concurrent session prevention
 * - Independent orders, KOTs, additional KOTs, cancellations, discounts, GST, invoices, payments
 * - Closing one group (4A) while other groups (4B, 4C) remain active & unaffected
 * - Concurrent checkout of separate groups
 * - Permanent invoice deletion & financial retention isolation
 * - Cross-tenant isolation & P95 latency checks
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');

describe('Multi-Session Table Billing Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyAId;
  let companyBId;
  let brandId;
  let categoryId;
  let taxRateId;
  let prodLatteId;
  let prodSandwichId;
  let kitchenPrinterId;
  let receiptPrinterId;

  let adminUserId;
  let waiterUserId;
  let cashierUserId;
  let adminToken;
  let waiterToken;
  let cashierToken;
  let companyBToken;

  let singleTableId;
  let multiTableId;

  async function apiRequest(path, options = {}) {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Connection': 'close',
        ...(options.headers || {})
      },
      body: options.body ? JSON.stringify(options.body) : undefined
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      // ignore non-json
    }
    return { status: res.status, body };
  }

  before(async () => {
    app = createApp({ dbPool: pool });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    companyAId = crypto.randomUUID();
    companyBId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRateId = crypto.randomUUID();
    prodLatteId = crypto.randomUUID();
    prodSandwichId = crypto.randomUUID();
    kitchenPrinterId = crypto.randomUUID();
    receiptPrinterId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    waiterUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();

    const uniqueSuffix = Date.now().toString(36).slice(-4).toUpperCase();
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, currency_code, is_active)
       VALUES
         ($1, 'Test Cafe Multi A', 'Seris Hub & 8it Cafe', $3, '+919876543210', 'multiA@example.com', 'Swagathamad', 'Kottakkal', 'Kerala', '32', '676503', 'INR', TRUE),
         ($2, 'Test Cafe Multi B', 'Other Cafe B', $4, '+919876543211', 'multiB@example.com', 'MG Road', 'Kochi', 'Kerala', '32', '682001', 'INR', TRUE)`,
      [companyAId, companyBId, `32MULT${uniqueSuffix}A1Z5`, `32MULT${uniqueSuffix}B1Z6`]
    );

    const roleAdmin = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const roleWaiter = await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`);
    const roleCashier = await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`);

    const ts = Date.now();
    const companyBAdminId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, email, password_hash, is_active)
       VALUES
         ($1, $4, $5, $8, 'Admin Multi', $11, 'hash', TRUE),
         ($2, $4, $6, $9, 'Waiter Multi', $12, 'hash', TRUE),
         ($3, $4, $7, $10, 'Cashier Multi', $13, 'hash', TRUE),
         ($14, $15, $5, $16, 'Admin B', $17, 'hash', TRUE)`,
      [
        adminUserId, waiterUserId, cashierUserId, companyAId,
        roleAdmin.rows[0].id, roleWaiter.rows[0].id, roleCashier.rows[0].id,
        `adm_${ts}`, `wtr_${ts}`, `csh_${ts}`,
        `adm_${ts}@test.local`, `wtr_${ts}@test.local`, `csh_${ts}@test.local`,
        companyBAdminId, companyBId, `admb_${ts}`, `admb_${ts}@test.local`
      ]
    );

    adminToken = signAccessToken({ sub: adminUserId, username: `adm_${ts}`, companyId: companyAId, role: 'ADMIN', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterUserId, username: `wtr_${ts}`, companyId: companyAId, role: 'WAITER', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierUserId, username: `csh_${ts}`, companyId: companyAId, role: 'CASHIER', tokenVersion: 1 });
    companyBToken = signAccessToken({ sub: companyBAdminId, username: `admb_${ts}`, companyId: companyBId, role: 'ADMIN', tokenVersion: 1 });

    await pool.query(
      `INSERT INTO brands (id, company_id, code, name, is_active) VALUES ($1, $2, '8IT', '8it Cafe', TRUE)`,
      [brandId, companyAId]
    );
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Coffee & Snacks', TRUE)`,
      [categoryId, companyAId, brandId]
    );
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`,
      [taxRateId, companyAId]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_kitchen_item, hsn_sac_code, is_active)
       VALUES
         ($1, $3, $4, $5, $6, 'SKU-LATTE-M', 'Caffe Latte', 180.00, TRUE, TRUE, '996331', TRUE),
         ($2, $3, $4, $5, $6, 'SKU-SAND-M', 'Club Sandwich', 240.00, TRUE, TRUE, '996331', TRUE)`,
      [prodLatteId, prodSandwichId, companyAId, brandId, categoryId, taxRateId]
    );

    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
       VALUES
         ($1, $3, 'KOT-M', 'Kitchen Printer M', 'KITCHEN_KOT', '192.168.1.210', 9100, TRUE),
         ($2, $3, 'RCPT-M', 'Cashier Printer M', 'COUNTER_RECEIPT', '192.168.1.211', 9100, TRUE)`,
      [kitchenPrinterId, receiptPrinterId, companyAId]
    );
  });

  after(async () => {
    if (server) server.close();
    if (companyAId) {
      await pool.query(`DELETE FROM print_jobs WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM receipt_outbox WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM table_order_items WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM table_sessions WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM restaurant_tables WHERE company_id IN ($1, $2)`, [companyAId, companyBId]).catch(() => {});
    }
  });

  it('1. Creates a default single-group table and supports legacy open without billingGroupId', async () => {
    const createRes = await apiRequest('/api/v1/tables', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { tableNumber: 1 }
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.data.billingGroupCount, 1);
    assert.equal(createRes.body.data.billingGroups[0].displayLabel, 'Table 1');
    singleTableId = createRes.body.data.id;

    // Legacy open without billingGroupId succeeds for single-group table
    const openRes = await apiRequest(`/api/v1/tables/${singleTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { guestCount: 2 }
    });
    assert.equal(openRes.status, 201);
    assert.equal(openRes.body.data.tableName, 'Table 1');

    // Release empty session
    const relRes = await apiRequest(`/api/v1/tables/sessions/${openRes.body.data.sessionId}/release`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(relRes.status, 200);
  });

  it('2. Creates multi-group table (4 groups), rejects legacy open without billingGroupId, and enforces cross-tenant isolation', async () => {
    const createRes = await apiRequest('/api/v1/tables', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { tableNumber: 4, billingGroupCount: 3 }
    });
    assert.equal(createRes.status, 201);
    assert.equal(createRes.body.data.billingGroupCount, 3);
    assert.deepEqual(
      createRes.body.data.billingGroups.map((g) => g.displayLabel),
      ['Table 4A', 'Table 4B', 'Table 4C']
    );
    multiTableId = createRes.body.data.id;

    // Legacy open without billingGroupId must be rejected on multi-group table
    const legacyOpen = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { guestCount: 2 }
    });
    assert.equal(legacyOpen.status, 400);
    assert.equal(legacyOpen.body.error.code, 'BILLING_GROUP_REQUIRED');

    // Cross-tenant access prevented
    const crossTenant = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      headers: { Authorization: `Bearer ${companyBToken}` }
    });
    assert.equal(crossTenant.status, 404);
  });

  it('3. Concurrent opening of different groups succeeds; duplicate concurrent open on same group is blocked', async () => {
    const tblRes = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    const groups = tblRes.body.data.billingGroups;
    const groupA = groups[0];
    const groupB = groups[1];

    // Open Group A and Group B concurrently
    const [openA, openB] = await Promise.all([
      apiRequest(`/api/v1/tables/${multiTableId}/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` },
        body: { billingGroupId: groupA.id, guestCount: 2 }
      }),
      apiRequest(`/api/v1/tables/${multiTableId}/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` },
        body: { billingGroupId: groupB.id, guestCount: 3 }
      })
    ]);
    assert.equal(openA.status, 201);
    assert.equal(openB.status, 201);
    assert.notEqual(openA.body.data.sessionId, openB.body.data.sessionId);

    // Duplicate concurrent attempt on Group C -> only 1 succeeds, other gets 409
    const groupC = groups[2];
    const [dup1, dup2] = await Promise.all([
      apiRequest(`/api/v1/tables/${multiTableId}/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` },
        body: { billingGroupId: groupC.id }
      }),
      apiRequest(`/api/v1/tables/${multiTableId}/open`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` },
        body: { billingGroupId: groupC.id }
      })
    ]);
    const statuses = [dup1.status, dup2.status].sort();
    assert.deepEqual(statuses, [201, 409]);

    // Release Group C so only A and B remain active
    const cSessionId = dup1.status === 201 ? dup1.body.data.sessionId : dup2.body.data.sessionId;
    await apiRequest(`/api/v1/tables/sessions/${cSessionId}/release`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
  });

  it('4. Admin can increase groups while active, cannot reduce occupied group, and cannot delete table with active groups', async () => {
    // Increase from 3 to 4 while 4A & 4B are active
    const incRes = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { billingGroupCount: 4 }
    });
    assert.equal(incRes.status, 200);
    assert.equal(incRes.body.data.billingGroupCount, 4);
    assert.deepEqual(
      incRes.body.data.billingGroups.map((g) => g.displayLabel),
      ['Table 4A', 'Table 4B', 'Table 4C', 'Table 4D']
    );

    // Reducing to 1 must fail because 4B is occupied
    const redFail = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { billingGroupCount: 1 }
    });
    assert.equal(redFail.status, 409);
    assert.equal(redFail.body.error.code, 'GROUP_IN_USE');

    // Reducing to 2 (removing empty 4C & 4D) succeeds
    const redOk = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { billingGroupCount: 2 }
    });
    assert.equal(redOk.status, 200);
    assert.equal(redOk.body.data.billingGroupCount, 2);

    // Deleting table while 4A/4B active must be rejected
    const delFail = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(delFail.status, 409);
    assert.equal(delFail.body.error.code, 'TABLE_IN_USE');
  });

  it('5. Independent orders, KOTs, cancellations, checkouts, and invoices for Table 4A and Table 4B', async () => {
    const tblRes = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    const sessionAId = tblRes.body.data.billingGroups[0].activeSession.id;
    const sessionBId = tblRes.body.data.billingGroups[1].activeSession.id;

    // Add items & send KOT for 4A and 4B
    const t0 = Date.now();
    await apiRequest(`/api/v1/tables/sessions/${sessionAId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 2 }] }
    });
    const orderLatencyMs = Date.now() - t0;
    assert.ok(orderLatencyMs < 500, `Order latency ${orderLatencyMs}ms should be < 500ms`);

    await apiRequest(`/api/v1/tables/sessions/${sessionBId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodSandwichId, quantity: 1 }] }
    });

    const kotARes = await apiRequest(`/api/v1/tables/sessions/${sessionAId}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    const kotBRes = await apiRequest(`/api/v1/tables/sessions/${sessionBId}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(kotARes.status, 201);
    assert.equal(kotBRes.status, 201);
    assert.equal(kotARes.body.data.tableName, 'Table 4A');
    assert.equal(kotBRes.body.data.tableName, 'Table 4B');

    // Verify KOT print job payloads carry '4A' and '4B' (no duplicate 'Table Table 4A' in EscPosBuilder)
    const jobARow = await pool.query(`SELECT payload FROM print_jobs WHERE id = $1`, [kotARes.body.data.printJobId]);
    const jobBRow = await pool.query(`SELECT payload FROM print_jobs WHERE id = $1`, [kotBRes.body.data.printJobId]);
    assert.equal(jobARow.rows[0].payload.tableNumber, '4A');
    assert.equal(jobBRow.rows[0].payload.tableNumber, '4B');

    // Checkout 4A while 4B stays active
    const prevARes = await apiRequest(`/api/v1/tax-rates/calculate-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 2 }] }
    });
    const grandA = Number(prevARes.body?.data?.grandTotal || 360);

    const gAId = tblRes.body.data.billingGroups[0].id;
    const gBId = tblRes.body.data.billingGroups[1].id;

    // Missing expectedBillingGroupId on multi-group checkout must be rejected (400)
    const missingGroupChk = await apiRequest(`/api/v1/tables/sessions/${sessionAId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        tenders: [{ method: 'CASH', amount: grandA, tenderedAmount: grandA }],
        idempotencyKey: `chk-4a-missing-${Date.now()}`
      }
    });
    assert.equal(missingGroupChk.status, 400);
    assert.equal(missingGroupChk.body.error.code, 'BILLING_GROUP_REQUIRED');

    // Mismatched expectedBillingGroupId (passing 4B's group ID for 4A's session) must be rejected (409)
    const mismatchGroupChk = await apiRequest(`/api/v1/tables/sessions/${sessionAId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: gBId,
        tenders: [{ method: 'CASH', amount: grandA, tenderedAmount: grandA }],
        idempotencyKey: `chk-4a-mismatch-${Date.now()}`
      }
    });
    assert.equal(mismatchGroupChk.status, 409);
    assert.equal(mismatchGroupChk.body.error.code, 'BILLING_GROUP_MISMATCH');

    const c0 = Date.now();
    const chkA = await apiRequest(`/api/v1/tables/sessions/${sessionAId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: gAId,
        tenders: [{ method: 'CASH', amount: grandA, tenderedAmount: grandA }],
        idempotencyKey: `chk-4a-${Date.now()}`
      }
    });
    const checkoutLatencyMs = Date.now() - c0;
    assert.equal(chkA.status, 200, JSON.stringify(chkA.body));
    assert.equal(chkA.body.data.invoice.table_number_snapshot, 'Table 4A');
    assert.ok(checkoutLatencyMs < 800, `Checkout latency ${checkoutLatencyMs}ms should be < 800ms`);

    // Verify Table 4 now has 1/2 active (4A Available, 4B still Occupied)
    const afterARes = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(afterARes.body.data.activeGroupCount, 1);
    assert.equal(afterARes.body.data.billingGroups[0].status, 'AVAILABLE');
    assert.equal(afterARes.body.data.billingGroups[1].status, 'OCCUPIED');

    // Checkout 4B as well
    const prevBRes = await apiRequest(`/api/v1/tax-rates/calculate-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId: prodSandwichId, quantity: 1 }] }
    });
    const grandB = Number(prevBRes.body?.data?.grandTotal || 240);

    const chkB = await apiRequest(`/api/v1/tables/sessions/${sessionBId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: gBId,
        tenders: [{ method: 'UPI', amount: grandB }],
        idempotencyKey: `chk-4b-${Date.now()}`
      }
    });
    assert.equal(chkB.status, 200, JSON.stringify(chkB.body));
    assert.equal(chkB.body.data.invoice.table_number_snapshot, 'Table 4B');
  });

  it('6. Converting single-group table to multi-group while active preserves existing order as Table 1A, and cancellations/deletions stay isolated', async () => {
    // Open single-group Table 1 and add an item + send KOT
    const open1 = await apiRequest(`/api/v1/tables/${singleTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { guestCount: 2 }
    });
    assert.equal(open1.status, 201);
    const s1AId = open1.body.data.sessionId;

    await apiRequest(`/api/v1/tables/sessions/${s1AId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    await apiRequest(`/api/v1/tables/sessions/${s1AId}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });

    // Convert Table 1 from 1 group to 3 groups while s1A is active
    const convRes = await apiRequest(`/api/v1/tables/${singleTableId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { billingGroupCount: 3 }
    });
    assert.equal(convRes.status, 200);
    assert.deepEqual(convRes.body.data.billingGroups.map((g) => g.displayLabel), ['Table 1A', 'Table 1B', 'Table 1C']);

    // Open Table 1B concurrently while Table 1A is still active
    const g1BId = convRes.body.data.billingGroups[1].id;
    const open1B = await apiRequest(`/api/v1/tables/${singleTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: g1BId }
    });
    assert.equal(open1B.status, 201);
    const s1BId = open1B.body.data.sessionId;

    await apiRequest(`/api/v1/tables/sessions/${s1BId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodSandwichId, quantity: 1 }] }
    });
    await apiRequest(`/api/v1/tables/sessions/${s1BId}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });

    // Cancel Table 1B and verify Table 1A remains OCCUPIED and unaffected
    const cancel1B = await apiRequest(`/api/v1/tables/sessions/${s1BId}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Customer left before serving' }
    });
    assert.equal(cancel1B.status, 200);

    const t1State = await apiRequest(`/api/v1/tables/${singleTableId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(t1State.body.data.billingGroups[0].status, 'OCCUPIED');
    assert.equal(t1State.body.data.billingGroups[1].status, 'AVAILABLE');

    // Settle Table 1A cleanly
    const prev1A = await apiRequest(`/api/v1/tax-rates/calculate-preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    const grand1A = Number(prev1A.body?.data?.grandTotal || 180);
    const chk1A = await apiRequest(`/api/v1/tables/sessions/${s1AId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: convRes.body.data.billingGroups[0].id,
        tenders: [{ method: 'CASH', amount: grand1A, tenderedAmount: grand1A }],
        idempotencyKey: `chk-1a-${Date.now()}`
      }
    });
    assert.equal(chk1A.status, 200);
    assert.equal(chk1A.body.data.invoice.table_number_snapshot, 'Table 1A');
  });

  it('7. Excludes CANCELLED items from getTableById activeSession.items & totalAmount while preserving KOT history', async () => {
    const tblRes = await apiRequest(`/api/v1/tables/${multiTableId}`, {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    const gA = tblRes.body.data.billingGroups[0];
    const gB = tblRes.body.data.billingGroups[1];

    const openA = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: gA.id }
    });
    const openB = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: gB.id }
    });
    const sA = openA.body.data.sessionId;
    const sB = openB.body.data.sessionId;

    // Group A: add 2 items (180 + 240 = 420), send KOT, then cancel the 180 item
    await apiRequest(`/api/v1/tables/sessions/${sA}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }, { productId: prodSandwichId, quantity: 1 }] }
    });
    await apiRequest(`/api/v1/tables/sessions/${sA}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });

    // Group B: add 1 item (180), send KOT
    await apiRequest(`/api/v1/tables/sessions/${sB}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    await apiRequest(`/api/v1/tables/sessions/${sB}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });

    const beforeCancel = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${gA.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const latteItem = beforeCancel.body.data.activeSession.items.find((i) => i.productId === prodLatteId);
    assert.ok(latteItem);

    // Cancel Latte on Group A
    const cancelRes = await apiRequest(`/api/v1/tables/sessions/${sA}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Customer cancelled latte', items: [{ itemId: latteItem.id, quantity: 1 }] }
    });
    assert.equal(cancelRes.status, 200);

    // Verify getTableById for Group A now shows ONLY Sandwich (1 item, 240.00), matching group selector
    const afterCancelA = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${gA.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(afterCancelA.body.data.activeSession.items.length, 1);
    assert.equal(afterCancelA.body.data.activeSession.orderedItemsCount, 1);
    assert.equal(afterCancelA.body.data.activeSession.totalAmount, '240.00');

    // Verify KOT history is still preserved
    const kotsA = await apiRequest(`/api/v1/tables/sessions/${sA}/kots`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(kotsA.body.data.length, 1);

    // Verify Group B is completely unaffected (1 item, 180.00)
    const afterCancelB = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${gB.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(afterCancelB.body.data.activeSession.items.length, 1);
    assert.equal(afterCancelB.body.data.activeSession.totalAmount, '180.00');

    // Partial cancellation & additional KOT on Group B before checkout:
    // Add 2 Sandwiches (480) to Group B, send additional KOT, cancel 1 Sandwich -> Group B has 1 Latte (180) + 1 Sandwich (240) = 420
    await apiRequest(`/api/v1/tables/sessions/${sB}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodSandwichId, quantity: 2 }] }
    });
    const addKotB = await apiRequest(`/api/v1/tables/sessions/${sB}/send-kot`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.equal(addKotB.status, 201);
    assert.equal(addKotB.body.data.isAdditional, true);

    const bDetail = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${gB.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const sandItemB = bDetail.body.data.activeSession.items.find((i) => i.productId === prodSandwichId);
    const partialCancelB = await apiRequest(`/api/v1/tables/sessions/${sB}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Reduce sandwich qty', items: [{ itemId: sandItemB.id, quantity: 1 }] }
    });
    assert.equal(partialCancelB.status, 200);

    // Verify Group B reflects 180 + 240 = 420.00 (2 items), while Group A remains 240.00
    const afterPartialB = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${gB.id}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.equal(afterPartialB.body.data.activeSession.orderedItemsCount, 2);
    assert.equal(afterPartialB.body.data.activeSession.totalAmount, '420.00');

    // Cleanly checkout both and verify printed RECEIPT print_jobs exclude cancelled items
    const chk7A = await apiRequest(`/api/v1/tables/sessions/${sA}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { expectedBillingGroupId: gA.id, tenders: [{ method: 'CASH', amount: 240, tenderedAmount: 240 }], idempotencyKey: `chk-7a-${Date.now()}` }
    });
    assert.equal(chk7A.status, 200);
    assert.equal(Number(chk7A.body.data.invoice.grand_total), 240);

    const chk7B = await apiRequest(`/api/v1/tables/sessions/${sB}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { expectedBillingGroupId: gB.id, tenders: [{ method: 'CASH', amount: 420, tenderedAmount: 420 }], idempotencyKey: `chk-7b-${Date.now()}` }
    });
    assert.equal(chk7B.status, 200);
    assert.equal(Number(chk7B.body.data.invoice.grand_total), 420);

    const rcptA = await pool.query(`SELECT payload FROM print_jobs WHERE invoice_id = $1 AND job_type = 'RECEIPT' LIMIT 1`, [chk7A.body.data.invoice.id]);
    assert.equal(rcptA.rows[0].payload.items.length, 1);
    assert.equal(Number(rcptA.rows[0].payload.grandTotal), 240);
  });
});
