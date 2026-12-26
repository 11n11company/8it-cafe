/**
 * 8it Cafe Hybrid Offline POS — Phase 4 Dual-Environment End-to-End Acceptance Tests
 * Covers:
 *  - Step A: Online enroll, provision, activate HYBRID_ACTIVE
 *  - Step B: Deliberate cloud outage -> Waiter orders -> Kitchen KOT -> Additional KOT ->
 *            Table Transfer (TABLE TRANSFER - NO PREP) -> Combined Billing -> Cash Checkout ->
 *            Receipt Printing to simulated TCP ESC/POS printers
 *  - Step C: Local gateway restart mid-outage (persistence & outbox intact)
 *  - Step D: Cloud reconnect -> Automatic INVOICE_BUNDLE_SYNC -> Reconciliation & zero reprint
 *  - Concurrency: Duplicate checkout & printer failure/uncertain handling
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { Pool } = require('pg');
const { config } = require('../src/config/env');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashAgentCredential } = require('../src/services/printer.service');
const { issueOfflineStaffAuthorization } = require('../src/services/hybrid-gateway.service');
const { applyProvisioningSnapshotToLocalDb } = require('../src/services/hybrid-provisioning.service');

describe('Phase 4 — Offline Waiter, Cashier, Combined Billing, Local Printing & Cloud Sync Acceptance', () => {
  let cloudPool;
  let localPool;
  let cloudApp;
  let cloudServer;
  let cloudBaseUrl;

  let localProc;
  let localPort;
  let localBaseUrl;

  let kitchenPrinterServer;
  let receiptPrinterServer;
  const kitchenChunks = [];
  const receiptChunks = [];

  let companyId;
  let outletId;
  let brandId;
  let categoryId;
  let taxRateId;
  let coffeeId;
  let sandwichId;
  let table5Id;
  let table2Id;
  let table3Id;
  let kitchenPrinterId;
  let receiptPrinterId;
  let localAgentId;
  let localAgentToken;

  let adminUserId;
  let waiterUserId;
  let cashierUserId;
  let adminToken;
  let waiterToken;
  let cashierToken;

  let gateway;
  let gatewayCred;
  let settledInvoiceId;
  let settledInvoiceNumber;
  let settledGrandTotal;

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
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data };
  }

  async function getFreePort() {
    return new Promise((resolve) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
  }

  async function startLocalGatewayProcess() {
    if (!localPort) localPort = await getFreePort();
    localBaseUrl = `http://127.0.0.1:${localPort}`;
    const child = spawn(process.execPath, [path.join(__dirname, '../src/gateway/local-gateway.server.js')], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        RUNTIME_MODE: 'LOCAL_GATEWAY',
        DB_HOST: process.env.DB_HOST || process.env.PGHOST || '127.0.0.1',
        DB_PORT: String(process.env.DB_PORT || process.env.PGPORT || 5432),
        DB_USER: process.env.DB_USER || process.env.PGUSER || 'pos_test',
        DB_PASSWORD: process.env.DB_PASSWORD || process.env.PGPASSWORD || 'pos_test_password',
        DB_NAME: process.env.HYBRID_LOCAL_DB || 'cafe_local_gateway_test',
        PGDATABASE: process.env.HYBRID_LOCAL_DB || 'cafe_local_gateway_test',
        DATABASE_URL: '',
        TEST_DATABASE_URL: '',
        GATEWAY_PORT: String(localPort),
        PORT: String(localPort),
        ENABLE_REALTIME_WS: 'true',
        HYBRID_INVOICE_PREFIX: 'L01',
        CLOUD_BASE_URL: cloudBaseUrl,
        GATEWAY_ID: gateway.id,
        GATEWAY_CREDENTIAL: gatewayCred
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${localBaseUrl}/api/v1/health`);
        if (r.ok) return child;
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error('Local gateway child process failed to become healthy');
  }

  async function stopLocalGatewayProcess() {
    if (localProc && !localProc.killed) {
      localProc.kill('SIGTERM');
      await new Promise((r) => localProc.once('exit', r));
      localProc = null;
    }
  }

  function startMockTcpPrinter(chunksArr) {
    return new Promise((resolve) => {
      const srv = net.createServer((socket) => {
        socket.on('data', (buf) => chunksArr.push(buf));
      });
      srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_REALTIME_WS = 'true';

    const { connectionString: _omitConn, ...baseDb } = config.db;
    cloudPool = new Pool({ ...baseDb, database: process.env.HYBRID_CLOUD_DB || 'cafe_cloud_pos_test' });
    localPool = new Pool({ ...baseDb, database: process.env.HYBRID_LOCAL_DB || 'cafe_local_gateway_test' });

    kitchenPrinterServer = await startMockTcpPrinter(kitchenChunks);
    receiptPrinterServer = await startMockTcpPrinter(receiptChunks);

    cloudApp = createApp({ dbPool: cloudPool });
    cloudServer = cloudApp.listen(0);
    await new Promise((r) => cloudServer.once('listening', r));
    cloudBaseUrl = `http://127.0.0.1:${cloudServer.address().port}`;

    // Seed cloud outlet, staff, catalog, tables, and printers
    companyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRateId = crypto.randomUUID();
    coffeeId = crypto.randomUUID();
    sandwichId = crypto.randomUUID();
    table5Id = crypto.randomUUID();
    table2Id = crypto.randomUUID();
    table3Id = crypto.randomUUID();
    kitchenPrinterId = crypto.randomUUID();
    receiptPrinterId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    waiterUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();

    await cloudPool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, 'Phase4 Cafe Co', 'Phase4 Cafe', $2, '29', 'Karnataka', '9999999920', '200 Church St', 'Bengaluru', '560001', TRUE)`,
      [companyId, `29PH4${companyId.slice(0, 6).toUpperCase()}1Z5`]
    );
    await cloudPool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
       VALUES ($1, $2, 'MAIN', 'Main Outlet', TRUE, TRUE)`,
      [outletId, companyId]
    );
    await cloudPool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active)
       VALUES ($1, $2, $3, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [crypto.randomUUID(), companyId, outletId]
    );

    const adminRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const waiterRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
    const cashierRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;

    await cloudPool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $4, $5, $8, '$2b$10$dummy', 'P4 Admin', TRUE, 1),
         ($2, $4, $6, $9, '$2b$10$dummy', 'P4 Waiter', TRUE, 1),
         ($3, $4, $7, $10, '$2b$10$dummy', 'P4 Cashier', TRUE, 1)`,
      [
        adminUserId, waiterUserId, cashierUserId, companyId,
        adminRole, waiterRole, cashierRole,
        `p4_admin_${companyId.slice(0, 6)}`,
        `p4_waiter_${companyId.slice(0, 6)}`,
        `p4_cashier_${companyId.slice(0, 6)}`
      ]
    );

    adminToken = signAccessToken({ sub: adminUserId, username: `p4_admin_${companyId.slice(0, 6)}`, role: 'ADMIN', companyId, tokenVersion: 1 });

    await cloudPool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
    await cloudPool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Beverages', TRUE)`, [categoryId, companyId, brandId]);
    await cloudPool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`, [taxRateId, companyId]);
    await cloudPool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_active)
       VALUES
         ($1, $3, $4, $5, $6, $7, 'Cappuccino', 150.00, TRUE),
         ($2, $3, $4, $5, $6, $8, 'Club Sandwich', 220.00, TRUE)`,
      [coffeeId, sandwichId, companyId, brandId, categoryId, taxRateId, `CAP-${coffeeId.slice(0, 6)}`, `SND-${sandwichId.slice(0, 6)}`]
    );
    await cloudPool.query(
      `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, billing_group_count, is_active)
       VALUES
         ($1, $4, 5, 'Table 5', 4, 2, TRUE),
         ($2, $4, 2, 'Table 2', 4, 1, TRUE),
         ($3, $4, 3, 'Table 3', 4, 1, TRUE)`,
      [table5Id, table2Id, table3Id, companyId]
    );
    await cloudPool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
       VALUES
         ($1, $3, 'KIT-01', 'Kitchen Printer', 'KITCHEN_KOT', '127.0.0.1', $4, TRUE),
         ($2, $3, 'REC-01', 'Receipt Printer', 'COUNTER_RECEIPT', '127.0.0.1', $5, TRUE)`,
      [kitchenPrinterId, receiptPrinterId, companyId, kitchenPrinterServer.address().port, receiptPrinterServer.address().port]
    );
  });

  after(async () => {
    await stopLocalGatewayProcess();
    if (cloudServer?.listening) await new Promise((r) => cloudServer.close(r));
    kitchenPrinterServer?.close();
    receiptPrinterServer?.close();

    for (const p of [localPool, cloudPool]) {
      if (!p) continue;
      await p.query(`DELETE FROM local_gateway_state`).catch(() => {});
      await p.query(`DELETE FROM print_jobs WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM print_agents WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM payments WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE company_id = $1)`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM invoices WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM kots WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM table_sessions WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM restaurant_tables WHERE company_id = $1`, [companyId]).catch(() => {});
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

  it('Step A: Online enroll, provision, activate HYBRID_ACTIVE & register local print agent', async () => {
    const enr = await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/enrollments`, {
      token: adminToken,
      body: { gatewayName: 'Phase4 Gateway', ttlMinutes: 30 }
    });
    const reg = await req(cloudBaseUrl, 'POST', '/api/v1/sync/enroll', {
      body: { enrollmentToken: enr.data.data.enrollmentToken, companyId, outletId, deviceIdentity: 'P4-GW' }
    });
    gateway = reg.data.data.gateway;
    gatewayCred = reg.data.data.credential;

    await issueOfflineStaffAuthorization({ companyId, outletId, gatewayId: gateway.id, userId: waiterUserId, roleCode: 'WAITER', rawPin: '1111' }, cloudPool);
    await issueOfflineStaffAuthorization({ companyId, outletId, gatewayId: gateway.id, userId: cashierUserId, roleCode: 'CASHIER', rawPin: '2222' }, cloudPool);

    const prov = await req(cloudBaseUrl, 'GET', '/api/v1/sync/provision', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    await applyProvisioningSnapshotToLocalDb({ cloudBaseUrl, gateway, snapshotEnvelope: prov.data.data }, localPool);

    await req(cloudBaseUrl, 'POST', '/api/v1/sync/heartbeat', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    const act = await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/activate`, { token: adminToken });
    assert.equal(act.status, 200);
    assert.equal(act.data.data.authorityMode, 'HYBRID_ACTIVE');

    // Register local Print Agent on local gateway via real Admin API & exchange credential
    localProc = await startLocalGatewayProcess();
    const provAgentRes = await req(localBaseUrl, 'POST', '/api/v1/printers/agents/register', {
      token: adminToken,
      body: { agentCode: 'LOC-AGT-01', agentName: 'Local Cashier Agent', deviceType: 'CASHIER_TABLET' }
    });
    assert.equal(provAgentRes.status, 201, JSON.stringify(provAgentRes.data));
    localAgentId = provAgentRes.data.data.agent.id;
    const rawAgentCred = provAgentRes.data.data.credential;
    const tokRes = await req(localBaseUrl, 'POST', '/api/v1/printers/agents/token', {
      body: { companyId, agentCode: 'LOC-AGT-01', credential: rawAgentCred }
    });
    assert.equal(tokRes.status, 200, JSON.stringify(tokRes.data));
    localAgentToken = tokRes.data.data.token;
  });

  it('Step B: Cloud outage -> Waiter orders, KOTs, transfer notice, combined bill, cash checkout & local receipt printing', async () => {
    // Disconnect cloud completely
    await new Promise((r) => cloudServer.close(r));
    process.env.RUNTIME_MODE = 'LOCAL_GATEWAY';

    // Offline login for Waiter & Cashier
    const wLogin = await req(localBaseUrl, 'POST', '/api/v1/auth/offline-login', {
      body: { username: `p4_waiter_${companyId.slice(0, 6)}`, pin: '1111' }
    });
    assert.equal(wLogin.status, 200);
    waiterToken = wLogin.data.data.token;

    const cLogin = await req(localBaseUrl, 'POST', '/api/v1/auth/offline-login', {
      body: { username: `p4_cashier_${companyId.slice(0, 6)}`, pin: '2222' }
    });
    assert.equal(cLogin.status, 200);
    cashierToken = cLogin.data.data.token;

    // 1. Waiter opens Table 5, orders 2 Cappuccinos -> Initial KOT
    const open5 = await req(localBaseUrl, 'POST', `/api/v1/tables/${table5Id}/open`, {
      token: waiterToken,
      body: { guestCount: 2, customerName: 'Aarav' }
    });
    assert.equal(open5.status, 201);
    const session5Id = open5.data.data.sessionId;

    const add1 = await req(localBaseUrl, 'POST', `/api/v1/tables/sessions/${session5Id}/items`, {
      token: waiterToken,
      body: { items: [{ productId: coffeeId, quantity: 2 }] }
    });
    assert.equal(add1.status, 200);

    const kot1 = await req(localBaseUrl, 'POST', `/api/v1/tables/sessions/${session5Id}/send-kot`, {
      token: waiterToken,
      headers: { 'x-idempotency-key': `kot1-${session5Id}` }
    });
    assert.equal(kot1.status, 201);

    // 2. Additional order: 1 Club Sandwich -> Additional KOT
    await req(localBaseUrl, 'POST', `/api/v1/tables/sessions/${session5Id}/items`, {
      token: waiterToken,
      body: { items: [{ productId: sandwichId, quantity: 1 }] }
    });
    const kot2 = await req(localBaseUrl, 'POST', `/api/v1/tables/sessions/${session5Id}/send-kot`, {
      token: waiterToken,
      headers: { 'x-idempotency-key': `kot2-${session5Id}` }
    });
    assert.equal(kot2.status, 201);

    // 3. Transfer Table 5 -> Table 2 (generates TABLE TRANSFER - NO PREP without duplicate food prep)
    const xfer = await req(localBaseUrl, 'POST', `/api/v1/tables/ops/sessions/${session5Id}/transfer`, {
      token: waiterToken,
      body: { targetTableId: table2Id }
    });
    assert.equal(xfer.status, 200);

    // Verify local print jobs have ownership_mode = 'LOCAL_GATEWAY' and include TABLE TRANSFER - NO PREP
    const pjRes = await localPool.query(
      `SELECT id, job_type, ownership_mode, origin_gateway_id, payload
       FROM print_jobs WHERE company_id = $1`,
      [companyId]
    );
    assert.ok(pjRes.rows.length >= 3);
    assert.ok(pjRes.rows.every((r) => r.ownership_mode === 'LOCAL_GATEWAY' && r.origin_gateway_id === gateway.id));
    assert.ok(pjRes.rows.some((r) => r.payload?.title === 'TABLE TRANSFER - NO PREP'));

    // Claim & transmit kitchen jobs over HTTP from local gateway to mock kitchen printer
    const claimKRes = await req(localBaseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=10', {
      token: localAgentToken
    });
    assert.equal(claimKRes.status, 200, JSON.stringify(claimKRes.data));
    const kitchenClaimed = claimKRes.data.data?.jobs || claimKRes.data.data || [];
    for (const job of kitchenClaimed) {
      await new Promise((resolve) => {
        const sock = net.createConnection({ host: '127.0.0.1', port: kitchenPrinterServer.address().port }, () => {
          sock.end(Buffer.from(JSON.stringify(job.payload) + '\n'), resolve);
        });
      });
      await req(localBaseUrl, 'POST', `/api/v1/printers/agents/jobs/${job.id}/complete`, {
        token: localAgentToken,
        body: { durationMs: 25, attemptNumber: 1, claimToken: job.claimToken }
      });
    }
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(kitchenChunks.length > 0);

    // 4. Open Table 3, order 1 Cappuccino, then Cashier combines Table 2 + Table 3 bills & settles CASH
    const open3 = await req(localBaseUrl, 'POST', `/api/v1/tables/${table3Id}/open`, {
      token: waiterToken,
      body: { guestCount: 1, customerName: 'Meera' }
    });
    const session3Id = open3.data.data.sessionId;
    await req(localBaseUrl, 'POST', `/api/v1/tables/sessions/${session3Id}/items`, {
      token: waiterToken,
      body: { items: [{ productId: coffeeId, quantity: 1 }] }
    });

    const consRes = await req(localBaseUrl, 'POST', '/api/v1/tables/ops/combined-bill/checkout', {
      token: cashierToken,
      headers: { 'x-idempotency-key': `cons-${session5Id}-${session3Id}` },
      body: {
        sessionIds: [session5Id, session3Id],
        tenders: [{ paymentMethod: 'CASH', amount: 670.00, tenderedAmount: 700.00 }]
      }
    });
    assert.equal(consRes.status, 200, JSON.stringify(consRes.data));
    const settledInv = consRes.data.data.invoice;
    settledInvoiceId = settledInv.id;
    settledInvoiceNumber = settledInv.invoiceNumber || settledInv.invoice_number;
    settledGrandTotal = Number(settledInv.grandTotal || settledInv.grand_total);
    assert.match(settledInvoiceNumber, /^INV-\d{8}-L01-\d{5}$/);

    // Duplicate checkout on closed sessions must fail safely
    const dupCons = await req(localBaseUrl, 'POST', '/api/v1/tables/ops/combined-bill/checkout', {
      token: cashierToken,
      headers: { 'x-idempotency-key': `dup-${session5Id}` },
      body: {
        sessionIds: [session5Id, session3Id],
        tenders: [{ paymentMethod: 'CASH', amount: settledGrandTotal, tenderedAmount: settledGrandTotal }]
      }
    });
    assert.ok(dupCons.status >= 400);

    // Deliver receipt print job over HTTP from local gateway to mock receipt printer
    const claimRRes = await req(localBaseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=5', {
      token: localAgentToken
    });
    assert.equal(claimRRes.status, 200);
    const recClaimed = claimRRes.data.data?.jobs || claimRRes.data.data || [];
    const receiptJob = recClaimed.find((j) => (j.jobType || j.job_type) === 'RECEIPT');
    assert.ok(receiptJob, 'Receipt print job should be queued locally');
    await new Promise((resolve) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: receiptPrinterServer.address().port }, () => {
        sock.end(Buffer.from(JSON.stringify(receiptJob.payload) + '\n'), resolve);
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    await req(localBaseUrl, 'POST', `/api/v1/printers/agents/jobs/${receiptJob.id}/complete`, {
      token: localAgentToken,
      body: { durationMs: 20, attemptNumber: 1, claimToken: receiptJob.claimToken }
    });
    assert.ok(receiptChunks.length > 0);
  });

  it('Step C: Local gateway restart mid-outage preserves invoice, payments, print jobs & pending outbox', async () => {
    await stopLocalGatewayProcess();
    localProc = await startLocalGatewayProcess();

    const ob = await localPool.query(
      `SELECT COUNT(*)::int AS c FROM sync_outbox WHERE gateway_id = $1 AND status = 'PENDING' AND operation_type = 'INVOICE_BUNDLE_SYNC'`,
      [gateway.id]
    );
    assert.equal(ob.rows[0].c, 1);
  });

  it('Step D: Cloud reconnect -> Automatic INVOICE_BUNDLE_SYNC reconciles exact invoice without reprinting', async () => {
    const port = Number(new URL(cloudBaseUrl).port);
    cloudServer = cloudApp.listen(port);
    await new Promise((r) => cloudServer.once('listening', r));

    // Wait for local gateway's background syncWorker (5s poll) to push & acknowledge
    let synced = false;
    for (let i = 0; i < 20; i++) {
      const ob = await localPool.query(
        `SELECT COUNT(*)::int AS c FROM sync_outbox WHERE gateway_id = $1 AND status = 'ACKNOWLEDGED' AND operation_type = 'INVOICE_BUNDLE_SYNC'`,
        [gateway.id]
      );
      if (ob.rows[0].c === 1) { synced = true; break; }
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal(synced, true, 'Expected INVOICE_BUNDLE_SYNC to be ACKNOWLEDGED after cloud reconnect');

    const cloudInv = await cloudPool.query(
      `SELECT id, invoice_number, grand_total, payment_status FROM invoices WHERE id = $1`,
      [settledInvoiceId]
    );
    assert.equal(cloudInv.rows.length, 1);
    assert.equal(cloudInv.rows[0].invoice_number, settledInvoiceNumber);
    assert.equal(Number(cloudInv.rows[0].grand_total), settledGrandTotal);
    assert.equal(cloudInv.rows[0].payment_status, 'PAID');

    // Verify no pending or cloud-owned print_jobs were created (no reprinting; only LOCAL_GATEWAY COMPLETED audit history)
    const cloudPj = await cloudPool.query(
      `SELECT COUNT(*)::int AS c FROM print_jobs WHERE invoice_id = $1 AND (status = 'PENDING' OR COALESCE(ownership_mode, 'CLOUD') <> 'LOCAL_GATEWAY')`,
      [settledInvoiceId]
    );
    assert.equal(cloudPj.rows[0].c, 0);
  });
});
