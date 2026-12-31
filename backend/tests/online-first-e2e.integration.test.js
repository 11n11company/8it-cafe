/**
 * 8it Cafe — Online-First with Local Offline Backup PostgreSQL Integration E2E Test
 *
 * Verifies against real PostgreSQL (16 & 18):
 *  1. Direct cloud writes under CLOUD_PRIMARY (Table Open -> Add Items -> KOT -> Settle)
 *     and transactional hybrid_replica_changes delta emission + HTTP latency measurement.
 *  2. REPEATABLE READ incremental replica delta pull (GET /api/v1/sync/replica-delta)
 *     and ack (POST /api/v1/sync/replica-ack).
 *  3. Expiring cloud writer lease renewal (POST /api/v1/sync/heartbeat) and
 *     exclusive writer fencing (409 CLOUD_LEASE_EXPIRED_FAILOVER_ACTIVE when expired).
 *  4. Safe CLOUD_PRIMARY <-> LOCAL_FAILOVER authority transitions, authority_generation
 *     fencing on stale pushes, and restored CLOUD_PRIMARY writes.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Pool } = require('pg');
const { config } = require('../src/config/env');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const { hashAgentCredential } = require('../src/services/printer.service');

describe('Online-First with Local Offline Backup — PostgreSQL Integration & Failover Safety', () => {
  let pool;
  let server;
  let baseUrl;

  let companyId;
  let outletId;
  let brandId;
  let categoryId;
  let taxRateId;
  let productId;
  let tableId;
  let billingGroupId;
  let adminUserId;
  let waiterUserId;
  let cashierUserId;
  let adminToken;
  let waiterToken;
  let cashierToken;
  let gatewayId;
  let gatewayCred;
  let lastReplicaSeq = 0;

  async function apiJson(method, path, { token, headers = {}, body } = {}) {
    const start = performance.now();
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
    return { status: res.status, json, durationMs: Math.round((performance.now() - start) * 100) / 100 };
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.ENABLE_HYBRID_ACTIVATION = 'true';
    process.env.ENABLE_REALTIME_WS = 'true';

    pool = new Pool(config.db);
    const app = createApp({ dbPool: pool });
    server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    companyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    brandId = crypto.randomUUID();
    categoryId = crypto.randomUUID();
    taxRateId = crypto.randomUUID();
    productId = crypto.randomUUID();
    tableId = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    waiterUserId = crypto.randomUUID();
    cashierUserId = crypto.randomUUID();
    gatewayId = crypto.randomUUID();
    gatewayCred = `gw-secret-${crypto.randomUUID()}`;

    await pool.query(
      `INSERT INTO companies (id, name, code, gstin, address_line1, is_active)
       VALUES ($1, 'OnlineFirst Test Cafe', $2, '32AAAAA0000A1Z5', 'Test Road', TRUE)`,
      [companyId, `OF-${companyId.slice(0, 8)}`]
    );
    await pool.query(
      `INSERT INTO outlets (id, company_id, name, code, is_active)
       VALUES ($1, $2, 'Main Store', 'MAIN', TRUE)`,
      [outletId, companyId]
    );
    await pool.query(
      `INSERT INTO brands (id, company_id, name, code, is_active)
       VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`,
      [brandId, companyId]
    );
    await pool.query(
      `INSERT INTO categories (id, company_id, brand_id, name, is_active)
       VALUES ($1, $2, $3, 'Beverages', TRUE)`,
      [categoryId, companyId, brandId]
    );
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, cgst_rate, sgst_rate, igst_rate, total_rate, is_active)
       VALUES ($1, $2, 'GST 5%', 2.50, 2.50, 0.00, 5.00, TRUE)`,
      [taxRateId, companyId]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Cold Coffee', $6, 120.00, TRUE, TRUE)`,
      [productId, companyId, brandId, categoryId, taxRateId, `SKU-${productId.slice(0, 8)}`]
    );

    for (const [uid, uname, role] of [
      [adminUserId, `admin_${companyId.slice(0, 6)}`, 'ADMIN'],
      [waiterUserId, `waiter_${companyId.slice(0, 6)}`, 'WAITER'],
      [cashierUserId, `cashier_${companyId.slice(0, 6)}`, 'CASHIER']
    ]) {
      await pool.query(
        `INSERT INTO users (id, company_id, outlet_id, username, full_name, role_code, password_hash, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, 'unused-test-hash', TRUE)`,
        [uid, companyId, outletId, uname, uname, role]
      );
    }

    adminToken = signAccessToken({ userId: adminUserId, companyId, outletId, roleCode: 'ADMIN', tokenVersion: 1 });
    waiterToken = signAccessToken({ userId: waiterUserId, companyId, outletId, roleCode: 'WAITER', tokenVersion: 1 });
    cashierToken = signAccessToken({ userId: cashierUserId, companyId, outletId, roleCode: 'CASHIER', tokenVersion: 1 });

    await pool.query(
      `INSERT INTO restaurant_tables (id, company_id, outlet_id, table_number, name, capacity, billing_group_count, is_active)
       VALUES ($1, $2, $3, '10', 'Table 10', 4, 1, TRUE)`,
      [tableId, companyId, outletId]
    );
    const bgRes = await pool.query(
      `INSERT INTO table_billing_groups (company_id, table_id, group_code, display_label, sort_order, is_active)
       VALUES ($1, $2, 'A', 'Table 10A', 1, TRUE)
       RETURNING id`,
      [companyId, tableId]
    );
    billingGroupId = bgRes.rows[0].id;

    // Enroll active gateway in CLOUD_PRIMARY mode with failover lease disabled initially
    const credHash = hashAgentCredential(gatewayCred);
    await pool.query(
      `INSERT INTO hybrid_gateways (
         id, company_id, outlet_id, gateway_name, gateway_series, credential_hash,
         status, authority_generation, last_heartbeat_at
       ) VALUES ($1, $2, $3, '8ITCAFETAB', 'G1', $4, 'ACTIVE', 1, NOW())`,
      [gatewayId, companyId, outletId, credHash]
    );
    await pool.query(
      `INSERT INTO outlet_hybrid_configs (
         company_id, outlet_id, hybrid_mode_enabled, authority_mode,
         active_gateway_id, active_authority_generation, failover_lease_enabled, failover_lease_seconds
       ) VALUES ($1, $2, TRUE, 'CLOUD_PRIMARY', $3, 1, FALSE, 120)`,
      [companyId, outletId, gatewayId]
    );
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) {
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]).catch(() => {});
      await pool.end();
    }
  });

  it('1. Allows direct cloud Waiter->KOT->Cashier billing under CLOUD_PRIMARY and emits ordered replica deltas', async () => {
    const gwHeaders = { 'x-gateway-id': gatewayId, 'x-gateway-credential': gatewayCred };

    const openRes = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId, customerName: 'Walk-in Guest' }
    });
    assert.equal(openRes.status, 201, JSON.stringify(openRes.json));
    const sessionId = openRes.json.data.sessionId;

    const addRes = await apiJson('PUT', `/api/v1/tables/sessions/${sessionId}/items`, {
      token: waiterToken,
      body: { items: [{ productId, quantity: 2, notes: 'Less ice' }] }
    });
    assert.equal(addRes.status, 200, JSON.stringify(addRes.json));

    const kotRes = await apiJson('POST', `/api/v1/tables/sessions/${sessionId}/kot`, {
      token: waiterToken,
      body: {}
    });
    assert.equal(kotRes.status, 201, JSON.stringify(kotRes.json));

    const settleRes = await apiJson('POST', `/api/v1/tables/sessions/${sessionId}/settle`, {
      token: cashierToken,
      body: {
        payments: [{ method: 'CASH', amount: 240, tenderedAmount: 240 }],
        customerName: 'Walk-in Guest'
      }
    });
    assert.equal(settleRes.status, 200, JSON.stringify(settleRes.json));

    console.log(
      `[ONLINE-FIRST LATENCY] open=${openRes.durationMs}ms add=${addRes.durationMs}ms kot=${kotRes.durationMs}ms settle=${settleRes.durationMs}ms`
    );

    const deltaRes = await apiJson('GET', '/api/v1/sync/replica-delta?since_seq=0&limit=50', {
      headers: gwHeaders
    });
    assert.equal(deltaRes.status, 200, JSON.stringify(deltaRes.json));
    const changes = deltaRes.json.data.changes;
    assert.ok(changes.length >= 4, `Expected >=4 replica deltas, got ${changes.length}`);

    const types = changes.map((c) => c.entity_type);
    assert.ok(types.includes('TABLE_SESSION'));
    assert.ok(types.includes('KOT'));
    assert.ok(types.includes('INVOICE_BUNDLE'));

    // Strictly monotonic sequence check
    for (let i = 1; i < changes.length; i++) {
      assert.ok(Number(changes[i].replica_seq) > Number(changes[i - 1].replica_seq));
    }
    lastReplicaSeq = Number(changes[changes.length - 1].replica_seq);

    const ackRes = await apiJson('POST', '/api/v1/sync/replica-ack', {
      headers: gwHeaders,
      body: { lastAppliedSeq: lastReplicaSeq }
    });
    assert.equal(ackRes.status, 200, JSON.stringify(ackRes.json));
    assert.equal(Number(ackRes.json.data.lastReplicaSeq), lastReplicaSeq);
  });

  it('2. Renews failover lease on heartbeat and fences cloud writes once lease expires', async () => {
    const gwHeaders = { 'x-gateway-id': gatewayId, 'x-gateway-credential': gatewayCred };

    const cfgRes = await apiJson('PATCH', `/api/v1/hybrid/outlets/${outletId}/failover-lease`, {
      token: adminToken,
      body: { failoverLeaseEnabled: true, failoverLeaseSeconds: 90 }
    });
    assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));
    assert.equal(cfgRes.json.data.failover_lease_enabled, true);

    const hbRes = await apiJson('POST', '/api/v1/sync/heartbeat', {
      headers: gwHeaders,
      body: { lanBaseUrl: 'https://192.168.1.55:8444' }
    });
    assert.equal(hbRes.status, 200, JSON.stringify(hbRes.json));
    assert.ok(hbRes.json.data.cloudWriterLeaseUntil, 'Heartbeat must return cloudWriterLeaseUntil');
    assert.ok(Number(hbRes.json.data.latestReplicaSeq) >= lastReplicaSeq);

    // Expire cloud_writer_lease_until in PostgreSQL to simulate tablet outage past lease boundary
    await pool.query(
      `UPDATE outlet_hybrid_configs
       SET cloud_writer_lease_until = NOW() - INTERVAL '15 seconds'
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId]
    );

    const blockedOpen = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId }
    });
    assert.equal(blockedOpen.status, 409, JSON.stringify(blockedOpen.json));
    assert.equal(blockedOpen.json?.error?.code, 'CLOUD_LEASE_EXPIRED_FAILOVER_ACTIVE');
  });

  it('3. Executes safe CLOUD_PRIMARY <-> LOCAL_FAILOVER transitions and rejects stale authorityGeneration', async () => {
    const gwHeaders = { 'x-gateway-id': gatewayId, 'x-gateway-credential': gatewayCred };

    const failRes = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/failover-local`, {
      token: adminToken,
      body: { reason: 'INTERNET_OUTAGE_DRILL' }
    });
    assert.equal(failRes.status, 200, JSON.stringify(failRes.json));
    assert.equal(failRes.json.data.authority_mode, 'LOCAL_FAILOVER');
    const genAfterFailover = Number(failRes.json.data.active_authority_generation);
    assert.ok(genAfterFailover >= 2);

    // Cloud writes blocked while LOCAL_FAILOVER holds exclusive authority
    const blockedDuringFailover = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId }
    });
    assert.equal(blockedDuringFailover.status, 409);
    assert.equal(blockedDuringFailover.json?.error?.code, 'HYBRID_LOCAL_AUTHORITY_ACTIVE');

    // Stale authorityGeneration push rejected
    const stalePush = await apiJson('POST', '/api/v1/sync/push', {
      headers: gwHeaders,
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: []
      }
    });
    assert.equal(stalePush.status, 409, JSON.stringify(stalePush.json));

    // Restore cloud primary authority
    const restoreRes = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/restore-cloud`, {
      token: adminToken,
      body: {}
    });
    assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.json));
    assert.equal(restoreRes.json.data.authority_mode, 'CLOUD_PRIMARY');
    assert.ok(Number(restoreRes.json.data.active_authority_generation) > genAfterFailover);

    // Direct cloud write succeeds again immediately
    const reopened = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId, customerName: 'Post-Restore Guest' }
    });
    assert.equal(reopened.status, 201, JSON.stringify(reopened.json));
  });
});
