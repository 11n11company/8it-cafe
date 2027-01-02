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

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, 'OnlineFirst Test Co', 'OnlineFirst Cafe', $2, '32', 'Kerala', '9999999911', 'Test Road', 'Kottakkal', '676503', TRUE)`,
      [companyId, `32OF${companyId.slice(0, 7).toUpperCase()}1Z5`]
    );
    await pool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
       VALUES ($1, $2, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [outletId, companyId]
    );
    await pool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active)
       VALUES ($1, $2, $3, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [crypto.randomUUID(), companyId, outletId]
    );

    const adminRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const waiterRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
    const cashierRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;

    const adminUname = `of_admin_${companyId.slice(0, 6)}`;
    const waiterUname = `of_waiter_${companyId.slice(0, 6)}`;
    const cashierUname = `of_cashier_${companyId.slice(0, 6)}`;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $4, $5, $8, '$2b$10$dummy', 'OF Admin', TRUE, 1),
         ($2, $4, $6, $9, '$2b$10$dummy', 'OF Waiter', TRUE, 1),
         ($3, $4, $7, $10, '$2b$10$dummy', 'OF Cashier', TRUE, 1)`,
      [adminUserId, waiterUserId, cashierUserId, companyId, adminRole, waiterRole, cashierRole, adminUname, waiterUname, cashierUname]
    );

    adminToken = signAccessToken({ sub: adminUserId, username: adminUname, role: 'ADMIN', companyId, tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterUserId, username: waiterUname, role: 'WAITER', companyId, tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierUserId, username: cashierUname, role: 'CASHIER', companyId, tokenVersion: 1 });

    await pool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Beverages', TRUE)`, [categoryId, companyId, brandId]);
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`,
      [taxRateId, companyId]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'Cold Coffee', 120.00, TRUE, TRUE)`,
      [productId, companyId, brandId, categoryId, taxRateId, `SKU-${productId.slice(0, 6)}`]
    );
    await pool.query(
      `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, billing_group_count, is_active)
       VALUES ($1, $2, 10, 'Table 10', 4, 1, TRUE)`,
      [tableId, companyId]
    );
    const bgRes = await pool.query(
      `INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label, is_active)
       VALUES ($1, $2, 1, 'A', 'Table 10A', TRUE)
       ON CONFLICT (table_id, group_index) DO UPDATE SET display_label = EXCLUDED.display_label
       RETURNING id`,
      [companyId, tableId]
    );
    billingGroupId = bgRes.rows[0].id;

    // Enroll gateway via real API and configure CLOUD_PRIMARY
    const enr = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/enrollments`, {
      token: adminToken,
      body: { gatewayName: '8ITCAFETAB', ttlMinutes: 30 }
    });
    assert.equal(enr.status, 201, JSON.stringify(enr.json));

    const reg = await apiJson('POST', '/api/v1/sync/enroll', {
      body: { enrollmentToken: enr.json.data.enrollmentToken, companyId, outletId, deviceIdentity: 'OF-GW' }
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    gatewayId = reg.json.data.gateway.id;
    gatewayCred = reg.json.data.credential;

    await pool.query(
      `UPDATE outlet_hybrid_configs
       SET hybrid_mode_enabled = TRUE, authority_mode = 'CLOUD_PRIMARY',
           failover_lease_enabled = FALSE, failover_lease_seconds = 120
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId]
    );
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) {
      await pool.query('DELETE FROM hybrid_replica_changes WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM payments WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE company_id = $1)', [companyId]).catch(() => {});
      await pool.query('DELETE FROM invoices WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM kots WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM table_sessions WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM restaurant_tables WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM products WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM tax_rates WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM categories WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM brands WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM audit_logs WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM users WHERE company_id = $1', [companyId]).catch(() => {});
      await pool.query('DELETE FROM companies WHERE id = $1', [companyId]).catch(() => {});
      await pool.end();
    }
  });

  it('1. Allows direct cloud Waiter->KOT->Cashier billing under CLOUD_PRIMARY and emits ordered replica deltas', async () => {
    const gwHeaders = { 'x-gateway-id': gatewayId, Authorization: `Bearer ${gatewayCred}` };

    const openRes = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId, customerName: 'Walk-in Guest' }
    });
    assert.equal(openRes.status, 201, JSON.stringify(openRes.json));
    const sessionId = openRes.json.data.sessionId;

    const addRes = await apiJson('POST', `/api/v1/tables/sessions/${sessionId}/items`, {
      token: waiterToken,
      body: { items: [{ productId, quantity: 2, notes: 'Less ice' }] }
    });
    assert.equal(addRes.status, 200, JSON.stringify(addRes.json));

    const kotRes = await apiJson('POST', `/api/v1/tables/sessions/${sessionId}/send-kot`, {
      token: waiterToken,
      headers: { 'x-idempotency-key': `kot-${sessionId}` },
      body: {}
    });
    assert.equal(kotRes.status, 201, JSON.stringify(kotRes.json));

    const settleRes = await apiJson('POST', `/api/v1/tables/sessions/${sessionId}/checkout`, {
      token: cashierToken,
      headers: { 'x-idempotency-key': `chk-${sessionId}` },
      body: {
        tenders: [{ paymentMethod: 'CASH', amount: 240, tenderedAmount: 240 }],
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
    const gwHeaders = { 'x-gateway-id': gatewayId, Authorization: `Bearer ${gatewayCred}` };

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
    const gwHeaders = { 'x-gateway-id': gatewayId, Authorization: `Bearer ${gatewayCred}` };

    const failRes = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/failover-local`, {
      token: adminToken,
      body: { reason: 'INTERNET_OUTAGE_DRILL' }
    });
    assert.equal(failRes.status, 200, JSON.stringify(failRes.json));
    assert.equal(failRes.json.data.authority_mode, 'LOCAL_FAILOVER');
    const genAfterFailover = Number(failRes.json.data.active_authority_generation);
    assert.ok(genAfterFailover >= 2);

    const blockedDuringFailover = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId }
    });
    assert.equal(blockedDuringFailover.status, 409);
    assert.equal(blockedDuringFailover.json?.error?.code, 'HYBRID_LOCAL_AUTHORITY_ACTIVE');

    const stalePush = await apiJson('POST', '/api/v1/sync/push', {
      headers: gwHeaders,
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: []
      }
    });
    assert.equal(stalePush.status, 409, JSON.stringify(stalePush.json));

    const restoreRes = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/restore-cloud`, {
      token: adminToken,
      body: {}
    });
    assert.equal(restoreRes.status, 200, JSON.stringify(restoreRes.json));
    assert.equal(restoreRes.json.data.authority_mode, 'CLOUD_PRIMARY');
    assert.ok(Number(restoreRes.json.data.active_authority_generation) > genAfterFailover);

    const reopened = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId, customerName: 'Post-Restore Guest' }
    });
    assert.equal(reopened.status, 201, JSON.stringify(reopened.json));

    // Verify gateway-authenticated automatic recovery endpoint (LOCAL_FAILOVER -> POST /api/v1/sync/restore-cloud)
    const fail2 = await apiJson('POST', `/api/v1/hybrid/outlets/${outletId}/failover-local`, {
      token: adminToken,
      body: { reason: 'AUTO_RECOVERY_TEST' }
    });
    assert.equal(fail2.status, 200);
    const autoRestore = await apiJson('POST', '/api/v1/sync/restore-cloud', {
      headers: gwHeaders,
      body: { pendingOutboxCount: 0 }
    });
    assert.equal(autoRestore.status, 200, JSON.stringify(autoRestore.json));
    assert.equal(autoRestore.json.data.authority_mode, 'CLOUD_PRIMARY');

    // Verify 20-second lease configuration (Migration 067) never retroactively shortens an active longer lease
    const lease120 = await apiJson('PATCH', `/api/v1/hybrid/outlets/${outletId}/failover-lease`, {
      token: adminToken,
      body: { enabled: true, leaseSeconds: 120 }
    });
    assert.equal(lease120.status, 200, JSON.stringify(lease120.json));
    const until120 = new Date(lease120.json.data.cloud_writer_lease_until).getTime();

    const lease20 = await apiJson('PATCH', `/api/v1/hybrid/outlets/${outletId}/failover-lease`, {
      token: adminToken,
      body: { enabled: true, leaseSeconds: 20 }
    });
    assert.equal(lease20.status, 200, JSON.stringify(lease20.json));
    assert.equal(Number(lease20.json.data.failover_lease_seconds), 20);
    const until20 = new Date(lease20.json.data.cloud_writer_lease_until).getTime();
    assert.ok(until20 >= until120, 'Shortening leaseSeconds to 20 must not retroactively shorten active lease deadline');

    // Verify gateway-authenticated acknowledged Cloud-to-Local handover (POST /api/v1/sync/failover-local)
    const gwFailover = await apiJson('POST', '/api/v1/sync/failover-local', {
      headers: gwHeaders,
      body: { reason: 'ACKNOWLEDGED_HANDOVER_TEST' }
    });
    assert.equal(gwFailover.status, 200, JSON.stringify(gwFailover.json));
    assert.equal(gwFailover.json.data.authority_mode, 'LOCAL_FAILOVER');

    const blockedCloud = await apiJson('POST', `/api/v1/tables/${tableId}/open`, {
      token: waiterToken,
      body: { billingGroupId, customerName: 'Blocked During Handover' }
    });
    assert.equal(blockedCloud.status, 409);
    assert.equal(blockedCloud.json.error.code, 'HYBRID_LOCAL_AUTHORITY_ACTIVE');

    const gwRestore = await apiJson('POST', '/api/v1/sync/restore-cloud', {
      headers: gwHeaders,
      body: { pendingOutboxCount: 0 }
    });
    assert.equal(gwRestore.status, 200, JSON.stringify(gwRestore.json));
    assert.equal(gwRestore.json.data.authority_mode, 'CLOUD_PRIMARY');
  });
});
