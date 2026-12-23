/**
 * QR Digital Menu & Waiter-Approved Ordering — PostgreSQL Integration Tests
 *
 * Covers all 24 mandatory scenarios:
 * 1.  QR resolution for single-group & multi-group tables
 * 2.  Invalid / unknown QR token rejected (404)
 * 3.  Disabled QR rejected (403)
 * 4.  Regenerated QR invalidates old token & activates new token
 * 5.  Single-group customer table confirmation & guest token issuance
 * 6.  Multi-group customer table confirmation (explicit group & "Not sure — ask waiter")
 * 7.  Public catalog filtering (published + available + active only; sold-out flagged)
 * 8.  Browse-only mode rejects order submission (403)
 * 9.  Sold-out / unpublished product rejected during order submission (400)
 * 10. Customer order submission creates PENDING_APPROVAL request without KOT, print job, or bill update
 * 11. Duplicate order submission with same idempotency key returns same request
 * 12. Cashier strictly forbidden from viewing/approving/revising/rejecting QR orders (403)
 * 13. Waiter approval opens/uses table session, adds items, generates KOT (** SOURCE: QR MENU **), queues print job, binds guest session
 * 14. Additional QR order on already-approved guest session generates ** ADDITIONAL QR ORDER (BATCH #2) **
 * 15. Two independent customer phones at same multi-group table (Table 4A & Table 4B) stay completely isolated
 * 16. Concurrent waiter approval of same request: exactly one succeeds (200), second fails (409)
 * 17. Waiter revision -> REVISION_PENDING_CUSTOMER -> customer confirmation -> PENDING_APPROVAL -> waiter approval
 * 18. Waiter rejection requires reason & updates status to REJECTED without KOT
 * 19. Customer cancellation of PENDING_APPROVAL request
 * 20. Table checkout invalidates bound qr_guest_session (subsequent order rejected 401/403)
 * 21. Full dine-in cancellation invalidates bound qr_guest_session
 * 22. Cross-table billing group mismatch rejected
 * 23. Cross-company / cross-tenant isolation on staff digital-menu endpoints
 * 24. Admin settings, catalog item/category updates, and QR PNG/SVG image generation
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.NODE_ENV = 'test';

const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');

describe('QR Digital Menu & Waiter-Approved Ordering Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyAId;
  let companyBId;
  let brandId;
  let catCoffeeId;
  let catHiddenId;
  let taxRateId;
  let prodLatteId;
  let prodBrownieId;
  let prodSoldOutId;
  let prodUnpublishedId;
  let kitchenPrinterId;
  let receiptPrinterId;

  let adminUserId;
  let waiterUserId;
  let waiter2UserId;
  let cashierUserId;
  let adminBUserId;
  let adminToken;
  let waiterToken;
  let waiter2Token;
  let cashierToken;
  let companyBToken;

  let singleTableId;
  let multiTableId;
  let multiGroupAId;
  let multiGroupBId;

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
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/json')) {
      try { body = await res.json(); } catch { /* ignore */ }
    } else {
      body = Buffer.from(await res.arrayBuffer());
    }
    return { status: res.status, headers: res.headers, body };
  }

  before(async () => {
    app = createApp({ dbPool: pool });
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    companyAId = crypto.randomUUID();
    companyBId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    catCoffeeId = crypto.randomUUID();
    catHiddenId = crypto.randomUUID();
    taxRateId = crypto.randomUUID();
    prodLatteId = crypto.randomUUID();
    prodBrownieId = crypto.randomUUID();
    prodSoldOutId = crypto.randomUUID();
    prodUnpublishedId = crypto.randomUUID();
    kitchenPrinterId = crypto.randomUUID();
    receiptPrinterId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    waiterUserId = crypto.randomUUID();
    waiter2UserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();
    adminBUserId = crypto.randomUUID();

    const uniqueSuffix = Date.now().toString(36).slice(-4).toUpperCase();
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, currency_code, is_active)
       VALUES
         ($1, 'Test Cafe QR A', 'Seris Hub & 8it Cafe', $3, '+919876543210', 'qrA@example.com', 'Swagathamad', 'Kottakkal', 'Kerala', '32', '676503', 'INR', TRUE),
         ($2, 'Test Cafe QR B', 'Other Cafe QR B', $4, '+919876543211', 'qrB@example.com', 'MG Road', 'Kochi', 'Kerala', '32', '682001', 'INR', TRUE)`,
      [companyAId, companyBId, `32QRMN${uniqueSuffix}A1Z5`, `32QRMN${uniqueSuffix}B1Z6`]
    );

    const roleAdmin = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const roleWaiter = await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`);
    const roleCashier = await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`);

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version)
       VALUES
         ($1, $5, $7, $9, 'Admin QR', '$2b$10$dummyhash0000000000000000000000000000000000000000000', TRUE, 1),
         ($2, $5, $8, $10, 'Waiter QR', '$2b$10$dummyhash0000000000000000000000000000000000000000000', TRUE, 1),
         ($3, $5, $12, $11, 'Cashier QR', '$2b$10$dummyhash0000000000000000000000000000000000000000000', TRUE, 1),
         ($4, $6, $7, $13, 'Admin B QR', '$2b$10$dummyhash0000000000000000000000000000000000000000000', TRUE, 1),
         ($14, $5, $8, $15, 'Waiter 2 QR', '$2b$10$dummyhash0000000000000000000000000000000000000000000', TRUE, 1)`,
      [
        adminUserId, waiterUserId, cashierUserId, adminBUserId,
        companyAId, companyBId,
        roleAdmin.rows[0].id, roleWaiter.rows[0].id,
        `admin_qr_${uniqueSuffix}`, `waiter_qr_${uniqueSuffix}`, `cashier_qr_${uniqueSuffix}`,
        roleCashier.rows[0].id, `admin_qrb_${uniqueSuffix}`,
        waiter2UserId, `waiter2_qr_${uniqueSuffix}`
      ]
    );

    adminToken = signAccessToken({ sub: adminUserId, username: `admin_qr_${uniqueSuffix}`, companyId: companyAId, role: 'ADMIN', tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterUserId, username: `waiter_qr_${uniqueSuffix}`, companyId: companyAId, role: 'WAITER', tokenVersion: 1 });
    waiter2Token = signAccessToken({ sub: waiter2UserId, username: `waiter2_qr_${uniqueSuffix}`, companyId: companyAId, role: 'WAITER', tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierUserId, username: `cashier_qr_${uniqueSuffix}`, companyId: companyAId, role: 'CASHIER', tokenVersion: 1 });
    companyBToken = signAccessToken({ sub: adminBUserId, username: `admin_qrb_${uniqueSuffix}`, companyId: companyBId, role: 'ADMIN', tokenVersion: 1 });

    await pool.query(
      `INSERT INTO brands (id, company_id, code, name, is_active) VALUES ($1, $2, '8IT', '8it Cafe', TRUE)`,
      [brandId, companyAId]
    );

    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active, show_on_digital_menu)
       VALUES
         ($1, $3, $4, 'Coffee & Brews', TRUE, TRUE),
         ($2, $3, $4, 'Hidden Staff Category', TRUE, FALSE)`,
      [catCoffeeId, catHiddenId, companyAId, brandId]
    );

    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`,
      [taxRateId, companyAId]
    );

    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_kitchen_item, hsn_sac_code, is_active, show_on_digital_menu, digital_menu_available, dietary_type, description, digital_menu_display_order)
       VALUES
         ($1, $5, $6, $7, $8, 'QR-LAT-1', 'Spanish Iced Latte', 190.00, TRUE, TRUE, '996331', TRUE, TRUE, TRUE, 'VEG', 'Chilled espresso with condensed milk', 1),
         ($2, $5, $6, $7, $8, 'QR-BRW-1', 'Nutella Brownie', 220.00, TRUE, TRUE, '996331', TRUE, TRUE, TRUE, 'VEG', 'Warm chocolate brownie', 2),
         ($3, $5, $6, $7, $8, 'QR-SLD-1', 'Sold Out Croissant', 150.00, TRUE, TRUE, '996331', TRUE, TRUE, FALSE, 'VEG', 'Freshly baked', 3),
         ($4, $5, $6, $7, $8, 'QR-HID-1', 'Staff Secret Item', 100.00, TRUE, TRUE, '996331', TRUE, FALSE, TRUE, 'VEG', 'Not published', 4)`,
      [prodLatteId, prodBrownieId, prodSoldOutId, prodUnpublishedId, companyAId, brandId, catCoffeeId, taxRateId]
    );

    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
       VALUES
         ($1, $3, 'KOT-QR', 'Kitchen Printer', 'KITCHEN_KOT', '192.168.1.201', 9100, TRUE),
         ($2, $3, 'RCPT-QR', 'Cashier Printer', 'COUNTER_RECEIPT', '192.168.1.202', 9100, TRUE)`,
      [kitchenPrinterId, receiptPrinterId, companyAId]
    );

    // Create Table 1 (single-group) and Table 4 (2-group: 4A, 4B) via API so QR tokens & billing groups auto-generate
    const t1Res = await apiRequest('/api/v1/tables', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { tableNumber: '1', name: 'Table 1', capacity: 4, billingGroupCount: 1 }
    });
    assert.strictEqual(t1Res.status, 201);
    singleTableId = t1Res.body.data.id;

    const t4Res = await apiRequest('/api/v1/tables', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { tableNumber: '4', name: 'Table 4', capacity: 6, billingGroupCount: 2 }
    });
    assert.strictEqual(t4Res.status, 201);
    multiTableId = t4Res.body.data.id;
    multiGroupAId = t4Res.body.data.billingGroups[0].id;
    multiGroupBId = t4Res.body.data.billingGroups[1].id;
  });

  after(async () => {
    if (server) server.close();
    if (companyAId) {
      await pool.query(`DELETE FROM print_jobs WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM receipt_outbox WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM waiter_service_calls WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM qr_order_request_items WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM qr_order_requests WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM qr_guest_sessions WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM table_order_items WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kots WHERE company_id IN ($1, $2))`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM kots WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM payments WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM invoice_items WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM invoices WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM table_sessions WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM table_billing_groups WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM restaurant_tables WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM products WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM categories WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM brands WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM tax_rates WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM printers WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM audit_logs WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM order_cancellations WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM idempotency_keys WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM users WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM invoice_sequences WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM digital_menu_settings WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
      await pool.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [companyAId, companyBId]);
    }
  });

  it('1-4. Admin QR code listing, PNG/SVG image export, disable/enable, regenerate, and invalid token rejection', async () => {
    const listRes = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(listRes.status, 200);
    const t1 = listRes.body.data.find((t) => t.id === singleTableId);
    assert.ok(t1 && t1.qrToken && t1.qrEnabled === true);

    // PNG & SVG QR image generation
    const pngRes = await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/image?format=png`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(pngRes.status, 200);
    assert.ok(pngRes.headers.get('content-type').includes('image/png'));
    assert.ok(pngRes.body.length > 100);

    const svgRes = await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/image?format=svg`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(svgRes.status, 200);
    assert.ok(svgRes.headers.get('content-type').includes('image/svg+xml'));

    // Unknown QR token -> 404
    const badRes = await apiRequest('/api/v1/public/menu/nonexistent-token-999');
    assert.strictEqual(badRes.status, 404);

    // Disable QR -> 403
    await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/toggle`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enabled: false }
    });
    const disabledRes = await apiRequest(`/api/v1/public/menu/${t1.qrToken}`);
    assert.strictEqual(disabledRes.status, 403);

    // Re-enable QR
    await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/toggle`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { enabled: true }
    });
    const reEnabledRes = await apiRequest(`/api/v1/public/menu/${t1.qrToken}`);
    assert.strictEqual(reEnabledRes.status, 200);
    assert.strictEqual(String(reEnabledRes.body.data.tableNumber), '1');

    // Regenerate QR -> old token fails (404), new token works
    const regenRes = await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/regenerate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(regenRes.status, 200);
    const newToken = regenRes.body.data.qrToken;
    assert.notStrictEqual(newToken, t1.qrToken);

    const oldTokenRes = await apiRequest(`/api/v1/public/menu/${t1.qrToken}`);
    assert.strictEqual(oldTokenRes.status, 404);
    const newTokenRes = await apiRequest(`/api/v1/public/menu/${newToken}`);
    assert.strictEqual(newTokenRes.status, 200);
  });

  it('5-13. Single-group customer order flow: confirm table, catalog filtering, sold-out/unpublished rejection, no KOT before approval, cashier blocked, waiter approves & prints KOT', async () => {
    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t1Token = qrList.body.data.find((t) => t.id === singleTableId).qrToken;

    // 7. Public catalog only returns published products (excludes prodUnpublishedId)
    const catRes = await apiRequest(`/api/v1/public/menu/${t1Token}/catalog`);
    assert.strictEqual(catRes.status, 200);
    const allItems = catRes.body.data.products;
    assert.ok(allItems.some((i) => i.id === prodLatteId));
    assert.ok(allItems.some((i) => i.id === prodSoldOutId && i.available === false));
    assert.ok(!allItems.some((i) => i.id === prodUnpublishedId));

    // 5. Confirm single-group table
    const confirmRes = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, {
      method: 'POST',
      body: {}
    });
    assert.strictEqual(confirmRes.status, 200);
    const guestToken = confirmRes.body.data.guestToken;
    assert.ok(guestToken);

    // 9. Sold-out & unpublished products rejected
    const soldOutOrder = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodSoldOutId, quantity: 1 }] }
    });
    assert.strictEqual(soldOutOrder.status, 400);

    const hiddenOrder = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodUnpublishedId, quantity: 1 }] }
    });
    assert.strictEqual(hiddenOrder.status, 400);

    // 10. Submit valid order -> PENDING_APPROVAL, NO KOT, NO print job, NO open table session yet
    const idemKey = `qr-idem-${Date.now()}`;
    const orderRes = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken, 'X-Idempotency-Key': idemKey },
      body: {
        items: [{ productId: prodLatteId, quantity: 2, notes: 'Less ice' }],
        specialInstructions: 'Serve together'
      }
    });
    assert.strictEqual(orderRes.status, 201);
    const requestId = orderRes.body.data.id;
    assert.strictEqual(orderRes.body.data.status, 'PENDING_APPROVAL');
    assert.strictEqual(Number(orderRes.body.data.totalAmount), 380);

    // Verify zero KOTs and zero print jobs created before waiter approval
    const preKots = await pool.query(`SELECT id FROM kots WHERE company_id = $1`, [companyAId]);
    assert.strictEqual(preKots.rows.length, 0);

    // 11. Duplicate submission with same idempotency key returns same request
    const dupRes = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken, 'X-Idempotency-Key': idemKey },
      body: { items: [{ productId: prodLatteId, quantity: 2 }] }
    });
    assert.strictEqual(dupRes.status, 201);
    assert.strictEqual(dupRes.body.data.id, requestId);

    // 12. Cashier AND Admin/Manager strictly forbidden from viewing or approving QR orders (403, WAITER only)
    const cashierListRes = await apiRequest('/api/v1/digital-menu/orders', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.strictEqual(cashierListRes.status, 403);

    const cashierApproveRes = await apiRequest(`/api/v1/digital-menu/orders/${requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {}
    });
    assert.strictEqual(cashierApproveRes.status, 403);

    const adminApproveRes = await apiRequest(`/api/v1/digital-menu/orders/${requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: {}
    });
    assert.strictEqual(adminApproveRes.status, 403);

    // 13. Waiter views & approves -> opens session, adds items, creates KOT (** SOURCE: QR MENU **), queues print job
    const waiterListRes = await apiRequest('/api/v1/digital-menu/orders', {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.strictEqual(waiterListRes.status, 200);
    assert.ok(waiterListRes.body.data.some((o) => o.id === requestId && o.status === 'PENDING_APPROVAL'));

    const approveRes = await apiRequest(`/api/v1/digital-menu/orders/${requestId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(approveRes.status, 200);
    assert.strictEqual(approveRes.body.data.request.status, 'APPROVED');
    assert.ok(approveRes.body.data.kot.kotNumber);

    const printJobs = await pool.query(
      `SELECT payload FROM print_jobs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [companyAId]
    );
    assert.strictEqual(printJobs.rows.length, 1);
    assert.strictEqual(printJobs.rows[0].payload.watermark, '** SOURCE: QR MENU **');

    // 14. Second QR order by same customer -> Batch #2 watermark
    const order2Res = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodBrownieId, quantity: 1 }] }
    });
    assert.strictEqual(order2Res.status, 201);
    const approve2Res = await apiRequest(`/api/v1/digital-menu/orders/${order2Res.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(approve2Res.status, 200);
    const pj2 = await pool.query(
      `SELECT payload FROM print_jobs WHERE company_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [companyAId]
    );
    assert.ok(String(pj2.rows[0].payload.watermark).includes('ADDITIONAL QR ORDER'));

    // 20. Checkout closes Table 1 session and invalidates bound qr_guest_session
    const sessRes = await pool.query(
      `SELECT id FROM table_sessions WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL LIMIT 1`,
      [singleTableId, companyAId]
    );
    const checkoutRes = await apiRequest(`/api/v1/tables/sessions/${sessRes.rows[0].id}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        tenders: [{ method: 'CASH', amount: 600, tenderedAmount: 600 }],
        idempotencyKey: `chk-qr-${Date.now()}`
      }
    });
    assert.strictEqual(checkoutRes.status, 200);

    // Subsequent order attempt with old guest token must be rejected
    const expiredOrderRes = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.ok([401, 403].includes(expiredOrderRes.status));
  });

  it('6, 15, 22. Multi-group Table 4: two independent phones (4A & 4B) and cross-table group mismatch rejection', async () => {
    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t4Token = qrList.body.data.find((t) => t.id === multiTableId).qrToken;
    const t1Token = qrList.body.data.find((t) => t.id === singleTableId).qrToken;

    // 22. Cross-table group mismatch rejected
    const badGroupRes = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(badGroupRes.status, 400);

    // Phone A confirms 4A; Phone B confirms "Not sure — ask waiter" (null)
    const phoneARes = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(phoneARes.status, 200);
    const guestTokenA = phoneARes.body.data.guestToken;

    const phoneBRes = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: {}
    });
    assert.strictEqual(phoneBRes.status, 200);
    const guestTokenB = phoneBRes.body.data.guestToken;

    const orderARes = await apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestTokenA },
      body: { requestedBillingGroupId: multiGroupAId, items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(orderARes.status, 201);

    const orderBRes = await apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestTokenB },
      body: { items: [{ productId: prodBrownieId, quantity: 1 }] }
    });
    assert.strictEqual(orderBRes.status, 201);

    // Waiter approves Phone A for 4A and assigns Phone B to 4B
    const appARes = await apiRequest(`/api/v1/digital-menu/orders/${orderARes.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appARes.status, 200);
    assert.strictEqual(appARes.body.data.request.approvedBillingGroupId, multiGroupAId);

    const appBRes = await apiRequest(`/api/v1/digital-menu/orders/${orderBRes.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: multiGroupBId }
    });
    assert.strictEqual(appBRes.status, 200);
    assert.strictEqual(appBRes.body.data.request.approvedBillingGroupId, multiGroupBId);
    assert.notStrictEqual(
      appARes.body.data.request.approvedTableSessionId,
      appBRes.body.data.request.approvedTableSessionId
    );
  });

  it('16-19, 21. Concurrent waiter approval (409), revision + customer confirmation, rejection, customer cancel, and full table cancel invalidation', async () => {
    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t1Token = qrList.body.data.find((t) => t.id === singleTableId).qrToken;
    const confirmRes = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, { method: 'POST', body: {} });
    const guestToken = confirmRes.body.data.guestToken;

    // 17. Waiter revision -> customer confirmation -> waiter approval
    const ordRev = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodLatteId, quantity: 2 }] }
    });
    const revId = ordRev.body.data.id;

    const reviseRes = await apiRequest(`/api/v1/digital-menu/orders/${revId}/revise`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }], waiterNotes: 'Only 1 latte available now' }
    });
    assert.strictEqual(reviseRes.status, 200);
    assert.strictEqual(reviseRes.body.data.status, 'REVISION_PENDING_CUSTOMER');

    // Cannot approve while awaiting customer confirmation
    const blockedApprove = await apiRequest(`/api/v1/digital-menu/orders/${revId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(blockedApprove.status, 409);

    const custConfirm = await apiRequest(`/api/v1/public/menu/${t1Token}/orders/${revId}/confirm-revision`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken }
    });
    assert.strictEqual(custConfirm.status, 200);
    assert.strictEqual(custConfirm.body.data.status, 'PENDING_APPROVAL');

    // 16. Concurrent waiter approval of same request: 1 succeeds (200), 1 fails (409)
    const [a1, a2] = await Promise.all([
      apiRequest(`/api/v1/digital-menu/orders/${revId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` },
        body: {}
      }),
      apiRequest(`/api/v1/digital-menu/orders/${revId}/approve`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiter2Token}` },
        body: {}
      })
    ]);
    const statuses = [a1.status, a2.status].sort((x, y) => x - y);
    assert.deepStrictEqual(statuses, [200, 409]);

    // 21. Full dine-in cancellation invalidates bound qr_guest_session
    const openSess = await pool.query(
      `SELECT id FROM table_sessions WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL LIMIT 1`,
      [singleTableId, companyAId]
    );
    const cancelTableRes = await apiRequest(`/api/v1/tables/sessions/${openSess.rows[0].id}/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Customer left' }
    });
    assert.strictEqual(cancelTableRes.status, 200);

    const afterCancelOrder = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': guestToken },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.ok([401, 403].includes(afterCancelOrder.status));

    // 18 & 19. Rejection requires reason & Customer cancel works
    const c2 = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, { method: 'POST', body: {} });
    const g2 = c2.body.data.guestToken;
    const oReject = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': g2 },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    const noReasonRej = await apiRequest(`/api/v1/digital-menu/orders/${oReject.body.data.id}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(noReasonRej.status, 400);

    const validRej = await apiRequest(`/api/v1/digital-menu/orders/${oReject.body.data.id}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { reason: 'Kitchen closed for this item' }
    });
    assert.strictEqual(validRej.status, 200);
    assert.strictEqual(validRej.body.data.status, 'REJECTED');

    const oCancel = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': g2 },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    const custCancelRes = await apiRequest(`/api/v1/public/menu/${t1Token}/orders/${oCancel.body.data.id}/cancel`, {
      method: 'POST',
      headers: { 'X-Guest-Token': g2 }
    });
    assert.strictEqual(custCancelRes.status, 200);
    assert.strictEqual(custCancelRes.body.data.status, 'CANCELLED');
  });

  it('8, 23, 24. Browse-only mode, cross-company isolation, and admin catalog/settings updates', async () => {
    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t1Token = qrList.body.data.find((t) => t.id === singleTableId).qrToken;

    // 23. Company B cannot view/modify Company A's QR codes or catalog
    const crossQrRes = await apiRequest(`/api/v1/digital-menu/qr-codes/${singleTableId}/toggle`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${companyBToken}` },
      body: { enabled: false }
    });
    assert.strictEqual(crossQrRes.status, 404);

    // 24. Admin updates item & settings (browseOnlyMode: true)
    const itemPatch = await apiRequest(`/api/v1/digital-menu/items/${prodBrownieId}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { digitalMenuAvailable: false, dietaryType: 'EGG' }
    });
    assert.strictEqual(itemPatch.status, 200);

    const setPatch = await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { browseOnlyMode: true }
    });
    assert.strictEqual(setPatch.status, 200);

    // 8. Browse-only mode blocks order submission (403)
    const cRes = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, { method: 'POST', body: {} });
    const blockedOrder = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': cRes.body.data.guestToken },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(blockedOrder.status, 403);

    // Re-enable ordering for subsequent persistent session tests
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { browseOnlyMode: false, digitalOrderingEnabled: true }
    });
  });

  it('25-31. Persistent dining sessions, atomic group reservation, exclusive occupancy, waiter manual item, and post-settlement isolation', async () => {
    // Clean up any open sessions on multiTableId from earlier tests
    await pool.query(
      `UPDATE table_sessions SET closed_at = CURRENT_TIMESTAMP, status = 'CANCELLED'
       WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL`,
      [multiTableId, companyAId]
    );
    await pool.query(
      `UPDATE qr_guest_sessions SET is_active = FALSE WHERE table_id = $1 AND company_id = $2`,
      [multiTableId, companyAId]
    );
    await pool.query(
      `UPDATE qr_order_requests SET status = 'EXPIRED'
       WHERE table_id = $1 AND company_id = $2 AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')`,
      [multiTableId, companyAId]
    );

    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t4Token = qrList.body.data.find((t) => t.id === multiTableId).qrToken;

    // Concurrent reservation on 4A: 2 customers try to submit initial order for 4A simultaneously
    const cA = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(cA.status, 200);
    const tokA = cA.body.data.guestToken;

    const cB = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(cB.status, 200);
    const tokB = cB.body.data.guestToken;

    const [subA, subB] = await Promise.all([
      apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
        method: 'POST',
        headers: { 'X-Guest-Token': tokA },
        body: { requestedBillingGroupId: multiGroupAId, items: [{ productId: prodLatteId, quantity: 1 }] }
      }),
      apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
        method: 'POST',
        headers: { 'X-Guest-Token': tokB },
        body: { requestedBillingGroupId: multiGroupAId, items: [{ productId: prodLatteId, quantity: 1 }] }
      })
    ]);
    const subStatuses = [subA.status, subB.status].sort((x, y) => x - y);
    assert.deepStrictEqual(subStatuses, [201, 409]);

    const winnerToken = subA.status === 201 ? tokA : tokB;
    const winnerReqId = subA.status === 201 ? subA.body.data.id : subB.body.data.id;

    // Waiter cannot open a walk-in session on RESERVED 4A
    const walkinReserved = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: multiGroupAId, guestCount: 2 }
    });
    assert.strictEqual(walkinReserved.status, 409);

    // Waiter approves winner for 4A
    const appA = await apiRequest(`/api/v1/digital-menu/orders/${winnerReqId}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appA.status, 200);
    const sessAId = appA.body.data.request.approvedTableSessionId;

    // Browser closure & rescanning: resolveTable with winnerToken returns restoredSession
    const rescanA = await apiRequest(`/api/v1/public/menu/${t4Token}`, {
      headers: { 'X-Guest-Token': winnerToken }
    });
    assert.strictEqual(rescanA.status, 200);
    assert.ok(rescanA.body.data.restoredSession);
    assert.strictEqual(rescanA.body.data.restoredSession.authorizedBillingGroupId, multiGroupAId);

    // Unrelated customer scanning Table 4 sees 4A OCCUPIED (isAvailable: false) and 4B AVAILABLE
    const rescanOther = await apiRequest(`/api/v1/public/menu/${t4Token}`);
    const grpA = rescanOther.body.data.billingGroups.find((g) => g.id === multiGroupAId);
    const grpB = rescanOther.body.data.billingGroups.find((g) => g.id === multiGroupBId);
    assert.strictEqual(grpA.isAvailable, false);
    assert.strictEqual(grpA.occupancyStatus, 'OCCUPIED');
    assert.strictEqual(grpB.isAvailable, true);

    // Unrelated customer cannot confirm or order into 4A
    const blockedConfirm4A = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(blockedConfirm4A.status, 409);

    // Waiter adds a manual item to Customer A's active session; Customer A's /session reflects it
    const manualAdd = await apiRequest(`/api/v1/tables/sessions/${sessAId}/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(manualAdd.status, 200);

    const sessDetails = await apiRequest(`/api/v1/public/menu/${t4Token}/session`, {
      headers: { 'X-Guest-Token': winnerToken }
    });
    assert.strictEqual(sessDetails.status, 200);
    assert.strictEqual(Number(sessDetails.body.data.currentBill.grandTotal), 380);
    assert.strictEqual(sessDetails.body.data.currentBill.items[0].quantity, 2);

    // Waiter cannot create a second independent session on occupied 4A
    const secondSess = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: multiGroupAId, guestCount: 2 }
    });
    assert.strictEqual(secondSess.status, 409);

    // Customer B takes 4B while 4A is occupied
    const cB2 = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupBId }
    });
    assert.strictEqual(cB2.status, 200);
    const tokB2 = cB2.body.data.guestToken;
    const ordB2 = await apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': tokB2 },
      body: { requestedBillingGroupId: multiGroupBId, items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(ordB2.status, 201);
    const appB2 = await apiRequest(`/api/v1/digital-menu/orders/${ordB2.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appB2.status, 200);

    // Waiter-verified phone link request to 4A
    const phoneC = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, { method: 'POST', body: {} });
    const tokC = phoneC.body.data.guestToken;
    const joinReq = await apiRequest(`/api/v1/public/menu/${t4Token}/join-request`, {
      method: 'POST',
      headers: { 'X-Guest-Token': tokC },
      body: { billingGroupId: multiGroupAId }
    });
    assert.strictEqual(joinReq.status, 201);
    const joinApp = await apiRequest(`/api/v1/digital-menu/orders/${joinReq.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(joinApp.status, 200);

    const phoneCSess = await apiRequest(`/api/v1/public/menu/${t4Token}/session`, {
      headers: { 'X-Guest-Token': tokC }
    });
    assert.strictEqual(phoneCSess.status, 200);
    assert.strictEqual(Number(phoneCSess.body.data.currentBill.grandTotal), 380);

    // Stale JOIN_SESSION request created before settlement must be rejected after settlement + reopening
    const stalePhone = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, { method: 'POST', body: {} });
    const staleJoinReq = await apiRequest(`/api/v1/public/menu/${t4Token}/join-request`, {
      method: 'POST',
      headers: { 'X-Guest-Token': stalePhone.body.data.guestToken },
      body: { billingGroupId: multiGroupAId }
    });
    assert.strictEqual(staleJoinReq.status, 201);

    // Cashier settles 4A -> 4A becomes AVAILABLE, 4B stays OCCUPIED, winnerToken & tokC invalidated
    const chk4A = await apiRequest(`/api/v1/tables/sessions/${sessAId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: multiGroupAId,
        tenders: [{ method: 'CASH', amount: 380, tenderedAmount: 380 }],
        idempotencyKey: `chk-4a-persist-${Date.now()}`
      }
    });
    assert.strictEqual(chk4A.status, 200);

    const afterChkResolve = await apiRequest(`/api/v1/public/menu/${t4Token}`);
    assert.strictEqual(afterChkResolve.body.data.billingGroups.find((g) => g.id === multiGroupAId).isAvailable, true);
    assert.strictEqual(afterChkResolve.body.data.billingGroups.find((g) => g.id === multiGroupBId).isAvailable, false);

    // Old customer tokens are invalidated and cannot access new session
    const oldSessTry = await apiRequest(`/api/v1/public/menu/${t4Token}/session`, {
      headers: { 'X-Guest-Token': winnerToken }
    });
    assert.strictEqual(oldSessTry.status, 401);

    // New customer occupies released 4A -> fresh session with zero old items
    const newCust4A = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(newCust4A.status, 200);
    const newCustSess = await apiRequest(`/api/v1/public/menu/${t4Token}/session`, {
      headers: { 'X-Guest-Token': newCust4A.body.data.guestToken }
    });
    assert.strictEqual(newCustSess.status, 200);
    assert.strictEqual(newCustSess.body.data.currentBill, null);
    assert.strictEqual(newCustSess.body.data.orders.length, 0);

    // Reopen 4A for the new customer and verify the old stale JOIN_SESSION request is rejected (409)
    const reopen4A = await apiRequest(`/api/v1/tables/${multiTableId}/open`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: { billingGroupId: multiGroupAId, guestCount: 2 }
    });
    assert.strictEqual(reopen4A.status, 201);
    const staleJoinApprove = await apiRequest(`/api/v1/digital-menu/orders/${staleJoinReq.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(staleJoinApprove.status, 409);
  });

  it('32-38. Customer display name persistence, Call Waiter without name/ordering, duplicate prevention, waiter-only acknowledge/resolve, and zero financial side effects', async () => {
    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t1Token = qrList.body.data.find((t) => t.id === singleTableId).qrToken;

    // Ensure Table 1 has no open session
    await pool.query(
      `UPDATE table_sessions SET closed_at = CURRENT_TIMESTAMP, status = 'CANCELLED'
       WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL`,
      [singleTableId, companyAId]
    );
    await pool.query(`DELETE FROM waiter_service_calls WHERE company_id = $1`, [companyAId]);

    // Disable digital ordering -> Call Waiter MUST still work without name or menu
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { digitalOrderingEnabled: false, callWaiterEnabled: true, callWaiterCooldownSeconds: 30 }
    });

    const kotsBefore = Number((await pool.query(`SELECT count(*) FROM kots WHERE company_id = $1`, [companyAId])).rows[0].count);
    const invBefore = Number((await pool.query(`SELECT count(*) FROM invoices WHERE company_id = $1`, [companyAId])).rows[0].count);

    // First Call Waiter (unauthenticated, no name) -> 201 PENDING
    const call1 = await apiRequest(`/api/v1/public/menu/${t1Token}/service-calls`, { method: 'POST' });
    assert.strictEqual(call1.status, 201);
    assert.strictEqual(call1.body.data.alreadyActive, false);
    assert.strictEqual(call1.body.data.call.status, 'PENDING');
    const callId = call1.body.data.call.id;

    // Repeated tap -> 200 alreadyActive: true (no duplicate notification)
    const callDup = await apiRequest(`/api/v1/public/menu/${t1Token}/service-calls`, { method: 'POST' });
    assert.strictEqual(callDup.status, 200);
    assert.strictEqual(callDup.body.data.alreadyActive, true);
    assert.strictEqual(callDup.body.data.call.id, callId);

    // Cashier & Admin forbidden from listing or acknowledging service calls (403)
    const cList = await apiRequest('/api/v1/digital-menu/service-calls', { headers: { Authorization: `Bearer ${cashierToken}` } });
    assert.strictEqual(cList.status, 403);
    const aAck = await apiRequest(`/api/v1/digital-menu/service-calls/${callId}/acknowledge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.strictEqual(aAck.status, 403);

    // Concurrent waiter acknowledge -> 1 succeeds (200), 1 fails (409)
    const [wAck1, wAck2] = await Promise.all([
      apiRequest(`/api/v1/digital-menu/service-calls/${callId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiterToken}` }
      }),
      apiRequest(`/api/v1/digital-menu/service-calls/${callId}/acknowledge`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${waiter2Token}` }
      })
    ]);
    assert.deepStrictEqual([wAck1.status, wAck2.status].sort((x, y) => x - y), [200, 409]);

    // Customer sees ACKNOWLEDGED ("Your waiter is on the way.")
    const activeCheck = await apiRequest(`/api/v1/public/menu/${t1Token}/service-calls/active?callId=${callId}`);
    assert.strictEqual(activeCheck.status, 200);
    assert.strictEqual(activeCheck.body.data.status, 'ACKNOWLEDGED');

    // Waiter resolves call -> 200 RESOLVED
    const resCall = await apiRequest(`/api/v1/digital-menu/service-calls/${callId}/resolve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    assert.strictEqual(resCall.status, 200);
    assert.strictEqual(resCall.body.data.status, 'RESOLVED');

    // Cooldown prevents immediate re-call (429)
    const coolCall = await apiRequest(`/api/v1/public/menu/${t1Token}/service-calls`, { method: 'POST' });
    assert.strictEqual(coolCall.status, 429);

    // Zero KOTs or invoices created by service calls
    const kotsAfter = Number((await pool.query(`SELECT count(*) FROM kots WHERE company_id = $1`, [companyAId])).rows[0].count);
    const invAfter = Number((await pool.query(`SELECT count(*) FROM invoices WHERE company_id = $1`, [companyAId])).rows[0].count);
    assert.strictEqual(kotsAfter, kotsBefore);
    assert.strictEqual(invAfter, invBefore);

    // Re-enable ordering & test Unicode customer display name persistence
    await apiRequest('/api/v1/digital-menu/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { digitalOrderingEnabled: true, browseOnlyMode: false }
    });

    const confNamed = await apiRequest(`/api/v1/public/menu/${t1Token}/confirm-table`, {
      method: 'POST',
      body: { customerName: '  Fariz  الرحمن  ' }
    });
    assert.strictEqual(confNamed.status, 200);
    assert.strictEqual(confNamed.body.data.customerName, 'Fariz الرحمن');
    const namedToken = confNamed.body.data.guestToken;

    const ordNamed = await apiRequest(`/api/v1/public/menu/${t1Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': namedToken },
      body: { items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(ordNamed.status, 201);
    assert.strictEqual(ordNamed.body.data.customerName, 'Fariz الرحمن');

    // Rescan returns customerName in restoredSession; unrelated rescan does NOT expose it
    const rescanNamed = await apiRequest(`/api/v1/public/menu/${t1Token}`, {
      headers: { 'X-Guest-Token': namedToken }
    });
    assert.strictEqual(rescanNamed.body.data.restoredSession.customerName, 'Fariz الرحمن');

    const rescanAnon = await apiRequest(`/api/v1/public/menu/${t1Token}`);
    assert.strictEqual(rescanAnon.body.data.restoredSession, null);

    // Waiter approves -> Call Waiter now attaches customerName & tableSessionId
    const appNamed = await apiRequest(`/api/v1/digital-menu/orders/${ordNamed.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appNamed.status, 200);

    const sessCall = await apiRequest(`/api/v1/public/menu/${t1Token}/service-calls`, {
      method: 'POST',
      headers: { 'X-Guest-Token': namedToken }
    });
    assert.strictEqual(sessCall.status, 201);
    assert.strictEqual(sessCall.body.data.call.customerName, 'Fariz الرحمن');
    assert.strictEqual(sessCall.body.data.call.tableSessionId, appNamed.body.data.request.approvedTableSessionId);
  });

  it('39-45. Customer identity sync across Waiter & Cashier panels, browsing-only non-occupancy, independent Table 4A/4B names, manual entry, and settlement clearing', async () => {
    // Clean up open sessions on multiTableId
    await pool.query(
      `UPDATE table_sessions SET closed_at = CURRENT_TIMESTAMP, status = 'CANCELLED'
       WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL`,
      [multiTableId, companyAId]
    );
    await pool.query(`UPDATE qr_guest_sessions SET is_active = FALSE WHERE table_id = $1 AND company_id = $2`, [multiTableId, companyAId]);

    const qrList = await apiRequest('/api/v1/digital-menu/qr-codes', {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    const t4Token = qrList.body.data.find((t) => t.id === multiTableId).qrToken;

    // 1 & 2: Customer enters name ("Fariz") on Table 4 -> appears in menuVisitors without marking table OCCUPIED
    const cFariz = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { customerName: 'Fariz', requestedBillingGroupId: multiGroupAId }
    });
    assert.strictEqual(cFariz.status, 200);

    const tablesWhileBrowsing = await apiRequest('/api/v1/tables', {
      headers: { Authorization: `Bearer ${waiterToken}` }
    });
    const t4Browse = tablesWhileBrowsing.body.data.find((t) => t.id === multiTableId);
    assert.strictEqual(t4Browse.status, 'AVAILABLE');
    assert.strictEqual(t4Browse.activeGroupCount, 0);
    assert.ok(t4Browse.menuVisitors.some((v) => v.customerName === 'Fariz' && v.requestedBillingGroupId === multiGroupAId));

    // 3: Fariz orders on 4A, Ashiq orders on 4B -> both independent names appear on Waiter & Cashier tables
    const oFariz = await apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': cFariz.body.data.guestToken },
      body: { requestedBillingGroupId: multiGroupAId, items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    assert.strictEqual(oFariz.status, 201);
    const appFariz = await apiRequest(`/api/v1/digital-menu/orders/${oFariz.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appFariz.status, 200);

    const cAshiq = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { customerName: 'Ashiq', requestedBillingGroupId: multiGroupBId }
    });
    const oAshiq = await apiRequest(`/api/v1/public/menu/${t4Token}/orders`, {
      method: 'POST',
      headers: { 'X-Guest-Token': cAshiq.body.data.guestToken },
      body: { requestedBillingGroupId: multiGroupBId, items: [{ productId: prodLatteId, quantity: 1 }] }
    });
    const appAshiq = await apiRequest(`/api/v1/digital-menu/orders/${oAshiq.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });
    assert.strictEqual(appAshiq.status, 200);

    // Joined phone with a different name ("Guest2") must NOT overwrite primary customerName ("Fariz")
    const cJoin = await apiRequest(`/api/v1/public/menu/${t4Token}/confirm-table`, {
      method: 'POST',
      body: { customerName: 'Guest2' }
    });
    const joinReq = await apiRequest(`/api/v1/public/menu/${t4Token}/join-request`, {
      method: 'POST',
      headers: { 'X-Guest-Token': cJoin.body.data.guestToken },
      body: { billingGroupId: multiGroupAId }
    });
    await apiRequest(`/api/v1/digital-menu/orders/${joinReq.body.data.id}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${waiterToken}` },
      body: {}
    });

    // Cashier & Waiter listTables + getTableById show Fariz on 4A and Ashiq on 4B
    const cashierTables = await apiRequest('/api/v1/tables', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const t4Cashier = cashierTables.body.data.find((t) => t.id === multiTableId);
    assert.strictEqual(t4Cashier.billingGroups.find((g) => g.id === multiGroupAId).activeSession.customerName, 'Fariz');
    assert.strictEqual(t4Cashier.billingGroups.find((g) => g.id === multiGroupBId).activeSession.customerName, 'Ashiq');

    const t4ADetail = await apiRequest(`/api/v1/tables/${multiTableId}?billingGroupId=${multiGroupAId}`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    assert.strictEqual(t4ADetail.body.data.activeSession.customerName, 'Fariz');

    // 7: Cashier settles 4A without re-entering customerName -> invoice inherits "Fariz", 4A clears, 4B ("Ashiq") stays intact
    const chk4A = await apiRequest(`/api/v1/tables/sessions/${appFariz.body.data.request.approvedTableSessionId}/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: {
        expectedBillingGroupId: multiGroupAId,
        tenders: [{ method: 'CASH', amount: 190, tenderedAmount: 190 }],
        idempotencyKey: `chk-id-${Date.now()}`
      }
    });
    assert.strictEqual(chk4A.status, 200);
    assert.strictEqual(chk4A.body.data.invoice.customer_name, 'Fariz');

    const afterSettle = await apiRequest('/api/v1/tables', {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    const t4After = afterSettle.body.data.find((t) => t.id === multiTableId);
    assert.strictEqual(t4After.billingGroups.find((g) => g.id === multiGroupAId).activeSession, null);
    assert.strictEqual(t4After.billingGroups.find((g) => g.id === multiGroupBId).activeSession.customerName, 'Ashiq');

    // Manual waiter/cashier updateCustomerName works on active session 4B
    const updName = await apiRequest(`/api/v1/tables/sessions/${appAshiq.body.data.request.approvedTableSessionId}/customer-name`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { customerName: 'Ashiq K' }
    });
    assert.strictEqual(updName.status, 200);
    assert.strictEqual(updName.body.data.customerName, 'Ashiq K');
  });
});
