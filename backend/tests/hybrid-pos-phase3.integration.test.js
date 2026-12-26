/**
 * 8it Cafe Hybrid Offline POS — Phase 3 Dual-Database Integration & Outage Tests
 * Uses two independent PostgreSQL databases (cloudPool + localPool), two independent HTTP/WS
 * servers, deliberate cloud outage (stopping cloudServer), and real local WebSocket/HTTP checks.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const WebSocket = require('ws');
const { Pool } = require('pg');
const { config } = require('../src/config/env');
const { createApp } = require('../src/app');
const { createLocalGatewayApp } = require('../src/gateway/local-gateway.server');
const { GatewaySyncWorker } = require('../src/gateway/sync-worker');
const { createRealtimeHub } = require('../src/realtime/ws-hub');
const { signAccessToken } = require('../src/utils/jwt');
const { assertLocalGatewayDatabaseSafety } = require('../src/config/runtime-mode');
const { issueOfflineStaffAuthorization } = require('../src/services/hybrid-gateway.service');
const { applyProvisioningSnapshotToLocalDb } = require('../src/services/hybrid-provisioning.service');
const { enqueueOutboxOperationTx } = require('../src/services/hybrid-sync.service');
const { generateInvoiceNumber } = require('../src/services/billing.service');

describe('Phase 3 — Local Gateway, Provisioning, Split-Brain Guard & Outage Sync Tests', () => {
  let cloudPool;
  let localPool;
  let cloudApp;
  let cloudServer;
  let cloudBaseUrl;

  let localApp;
  let localServer;
  let localBaseUrl;
  let localWsHub;
  let syncWorker;

  let companyId;
  let outletId;
  let adminUserId;
  let cashierUserId;
  let adminToken;
  let gateway;
  let gatewayCred;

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
    return { status: res.status, data, text };
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_REALTIME_WS = 'true';
    const { connectionString: _omitConn, ...baseDb } = config.db;
    cloudPool = new Pool({ ...baseDb, database: process.env.HYBRID_CLOUD_DB || 'cafe_cloud_pos_test' });
    localPool = new Pool({ ...baseDb, database: process.env.HYBRID_LOCAL_DB || 'cafe_local_gateway_test' });

    // Start Cloud Server
    cloudApp = createApp({ dbPool: cloudPool });
    cloudServer = cloudApp.listen(0);
    await new Promise((r) => cloudServer.once('listening', r));
    cloudBaseUrl = `http://127.0.0.1:${cloudServer.address().port}`;

    // Start Local Gateway Server (wired to localPool + syncWorker)
    syncWorker = new GatewaySyncWorker({ dbPool: localPool, cloudBaseUrl, pollIntervalMs: 60000 });
    const built = createLocalGatewayApp({
      dbPool: localPool,
      getWorkerStatus: () => syncWorker.getStatus()
    });
    localApp = built.app;
    localServer = localApp.listen(0);
    await new Promise((r) => localServer.once('listening', r));
    localBaseUrl = `http://127.0.0.1:${localServer.address().port}`;
    localWsHub = createRealtimeHub({ httpServer: localServer, dbPool: localPool });
    built.baseApp.locals.getRealtimeMetrics = () => localWsHub.getMetrics();

    // Seed cloud company, outlet, multiple inventory locations, admin, cashier
    companyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();

    await cloudPool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, 'Phase3 Cafe Co', 'Phase3 Cafe', $2, '29', 'Karnataka', '9999999910', '100 MG Rd', 'Bengaluru', '560001', TRUE)`,
      [companyId, `29PH3${companyId.slice(0, 6).toUpperCase()}1Z5`]
    );
    await cloudPool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
       VALUES ($1, $2, 'MAIN', 'Main Cafe Outlet', TRUE, TRUE)`,
      [outletId, companyId]
    );
    // Multiple inventory stock_locations belonging to the SAME outlet
    await cloudPool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, name, code, is_default, is_active)
       VALUES
         (gen_random_uuid(), $1, $2, 'Main Kitchen Store', 'KITCHEN_STORE', TRUE, TRUE),
         (gen_random_uuid(), $1, $2, 'Beverage Bar Store', 'BAR_STORE', FALSE, TRUE)`,
      [companyId, outletId]
    );

    const adminRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cashierRole = (await cloudPool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    await cloudPool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $3, $4, $5, '$2b$10$dummy', 'P3 Admin', TRUE, 1),
         ($2, $3, $6, $7, '$2b$10$dummy', 'P3 Cashier', TRUE, 1)`,
      [adminUserId, cashierUserId, companyId, adminRole, `p3_admin_${companyId.slice(0, 6)}`, cashierRole, `p3_cashier_${companyId.slice(0, 6)}`]
    );

    adminToken = signAccessToken({
      sub: adminUserId,
      username: `p3_admin_${companyId.slice(0, 6)}`,
      role: 'ADMIN',
      companyId,
      tokenVersion: 1
    });
  });

  after(async () => {
    syncWorker?.stop();
    await localWsHub?.close().catch(() => {});
    if (localServer?.listening) await new Promise((r) => localServer.close(r));
    if (cloudServer?.listening) await new Promise((r) => cloudServer.close(r));

    for (const p of [localPool, cloudPool]) {
      if (!p) continue;
      await p.query(`DELETE FROM local_gateway_state`).catch(() => {});
      await p.query(`DELETE FROM sync_conflicts WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM sync_applied_operations WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM sync_outbox WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM audit_logs WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM users WHERE company_id = $1`, [companyId]).catch(() => {});
      await p.query(`DELETE FROM companies WHERE id = $1`, [companyId]).catch(() => {});
      await p.end();
    }
  });

  it('1. Runtime mode guard blocks LOCAL_GATEWAY from connecting to Railway/cloud PostgreSQL', () => {
    assert.throws(
      () => assertLocalGatewayDatabaseSafety({ host: 'postgres.railway.internal' }, { RUNTIME_MODE: 'LOCAL_GATEWAY' }),
      /prohibited from connecting to cloud\/production PostgreSQL/
    );
    assert.doesNotThrow(
      () => assertLocalGatewayDatabaseSafety({ host: '127.0.0.1' }, { RUNTIME_MODE: 'LOCAL_GATEWAY' })
    );
  });

  it('2. Gateway enrollment + scoped offline staff issuance + provisioning snapshot & incomplete checksum rejection', async () => {
    const enr = await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/enrollments`, {
      token: adminToken,
      body: { gatewayName: 'Phase3 MiniPC', ttlMinutes: 30 }
    });
    assert.equal(enr.status, 201);

    const reg = await req(cloudBaseUrl, 'POST', '/api/v1/sync/enroll', {
      body: {
        enrollmentToken: enr.data.data.enrollmentToken,
        companyId,
        outletId,
        deviceIdentity: 'P3-MINIPC-01'
      }
    });
    assert.equal(reg.status, 201);
    gateway = reg.data.data.gateway;
    gatewayCred = reg.data.data.credential;
    syncWorker.gatewayId = gateway.id;
    syncWorker.gatewayCredential = gatewayCred;

    await issueOfflineStaffAuthorization({
      companyId,
      outletId,
      gatewayId: gateway.id,
      userId: cashierUserId,
      roleCode: 'CASHIER',
      rawPin: '4321',
      maxOfflineHours: 24
    }, cloudPool);

    // Fetch provisioning snapshot from cloud
    const provRes = await req(cloudBaseUrl, 'GET', '/api/v1/sync/provision', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    assert.equal(provRes.status, 200);
    const envelope = provRes.data.data;
    assert.equal(envelope.snapshot.stockLocations.length, 2);

    // Tampered/incomplete snapshot checksum must be rejected safely without partial write
    await assert.rejects(
      applyProvisioningSnapshotToLocalDb({
        cloudBaseUrl,
        gateway,
        snapshotEnvelope: { ...envelope, snapshotSha256: 'deadbeef' }
      }, localPool),
      (err) => err.code === 'SNAPSHOT_CHECKSUM_MISMATCH'
    );

    // Valid snapshot applies atomically into localPool
    const applied = await applyProvisioningSnapshotToLocalDb({
      cloudBaseUrl,
      gateway,
      snapshotEnvelope: envelope
    }, localPool);
    assert.equal(applied.applied, true);
  });

  it('3. Controlled authority activation (PROVISIONING -> HYBRID_ACTIVE) & cloud split-brain rejection', async () => {
    // Heartbeat required before activation
    const hb = await req(cloudBaseUrl, 'POST', '/api/v1/sync/heartbeat', {
      headers: { 'x-gateway-id': gateway.id, Authorization: `Bearer ${gatewayCred}` }
    });
    assert.equal(hb.status, 200);

    const act = await req(cloudBaseUrl, 'POST', `/api/v1/hybrid/outlets/${outletId}/activate`, {
      token: adminToken
    });
    assert.equal(act.status, 200);
    assert.equal(act.data.data.authorityMode, 'HYBRID_ACTIVE');

    // Cloud operational write must be rejected with 409 HYBRID_LOCAL_AUTHORITY_ACTIVE
    const cloudWrite = await req(cloudBaseUrl, 'POST', '/api/v1/billing/invoices', {
      token: adminToken,
      body: { items: [] }
    });
    assert.equal(cloudWrite.status, 409);
    assert.equal(cloudWrite.data.error.code, 'HYBRID_LOCAL_AUTHORITY_ACTIVE');
  });

  it('4. Local invoice numbering generates collision-free gateway-prefixed references', async () => {
    const client = await localPool.connect();
    try {
      await client.query('BEGIN');
      const inv1 = await generateInvoiceNumber(client, companyId, new Date('2026-12-25T10:00:00Z'), { invoiceSeriesPrefix: 'L01' });
      assert.match(inv1, /^INV-\d{8}-L01-00001$/);
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('5. Deliberate cloud outage: local frontend, diagnostics, offline login & local WS stay operational', async () => {
    // STOP cloud server completely to simulate full internet/Railway outage
    await new Promise((r) => cloudServer.close(r));

    // Sync worker detects cloud loss
    const st = await syncWorker.runOnce();
    assert.equal(st.cloudOnline, false);

    // Local frontend HTML injects sameOrigin runtime flag
    const htmlRes = await req(localBaseUrl, 'GET', '/cashier/tables');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('window.__8IT_GATEWAY_RUNTIME__'));

    // Offline staff PIN login succeeds locally
    const loginRes = await req(localBaseUrl, 'POST', '/api/v1/auth/offline-login', {
      body: { username: `p3_cashier_${companyId.slice(0, 6)}`, pin: '4321' }
    });
    assert.equal(loginRes.status, 200, JSON.stringify(loginRes.data));
    const offlineToken = loginRes.data.data.token;
    assert.equal(loginRes.data.data.offlineMode, true);

    // Local WebSocket connects & authenticates without cloud
    const ticketRes = await req(localBaseUrl, 'POST', '/api/v1/realtime/ticket', { token: offlineToken });
    assert.equal(ticketRes.status, 200);
    const wsUrl = `${localBaseUrl.replace('http://', 'ws://')}/ws?ticket=${ticketRes.data.data.ticket}`;
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    ws.close();

    // Diagnostics API works offline without exposing credentials
    const diag = await req(localBaseUrl, 'GET', '/api/v1/gateway/diagnostics');
    assert.equal(diag.status, 200);
    assert.equal(diag.data.data.localDatabaseAvailable, true);
    assert.equal(diag.data.data.cloudConnectivity, false);
    assert.equal(diag.data.data.credential, undefined);

    // Enqueue outbox operation while cloud is offline
    const client = await localPool.connect();
    try {
      await client.query('BEGIN');
      await enqueueOutboxOperationTx(client, {
        companyId,
        outletId,
        gatewayId: gateway.id,
        authorityGeneration: 1,
        aggregateType: 'TEST_ENTITY',
        aggregateId: crypto.randomUUID(),
        operationType: 'NOOP_TEST_ENTITY',
        payload: { marker: 'created-during-outage' }
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('6. Cloud reconnection: gateway sync worker automatically pushes outbox & acknowledges', async () => {
    // Restart cloud server on the SAME port so gateway reconnects automatically
    const port = Number(new URL(cloudBaseUrl).port);
    cloudServer = cloudApp.listen(port);
    await new Promise((r) => cloudServer.once('listening', r));

    const st = await syncWorker.runOnce();
    assert.equal(st.cloudOnline, true);
    assert.equal(st.lastAcknowledgedSeq, 1);

    // Verify local outbox is ACKNOWLEDGED and cloud sync_applied_operations has 1 row
    const localOb = await localPool.query(`SELECT status FROM sync_outbox WHERE gateway_id = $1`, [gateway.id]);
    assert.equal(localOb.rows[0].status, 'ACKNOWLEDGED');

    const cloudApplied = await cloudPool.query(`SELECT COUNT(*)::int AS c FROM sync_applied_operations WHERE gateway_id = $1`, [gateway.id]);
    assert.equal(cloudApplied.rows[0].c, 1);
  });
});
