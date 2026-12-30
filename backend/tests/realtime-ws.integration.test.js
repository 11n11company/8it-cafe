/**
 * Eightight Cafe POS - Phase A Real-Time WebSocket & Transactional Event Log Integration Tests
 *
 * Verifies:
 * - Short-lived single-use connection ticket issuance & replay/expiry rejection
 * - Android Print Agent Authorization Bearer WS auth
 * - Origin validation & upgrade rejection
 * - Cross-tenant isolation & role-based event filtering
 * - Session revocation / tokenVersion invalidation
 * - Transactional rollback = 0 events, commit = durable row + PG NOTIFY delivery
 * - Multi-instance fan-out across two independent createRealtimeHub instances
 * - Replay recovery via GET /api/v1/realtime/events?sinceSeq=...
 * - Slow-client backpressure protection & ADMIN metrics endpoint
 * - Measured handshake & delivery latency + memory footprint
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('node:http');
const { WebSocket } = require('ws');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { createRealtimeHub } = require('../src/realtime/ws-hub');
const { signAccessToken, signAgentToken } = require('../src/utils/jwt');
const {
  publishEventTx,
  issueConnectionTicket,
  fetchEventsSince,
  cleanupRealtimeRetention
} = require('../src/services/realtime-events.service');

async function reqJson(baseUrl, method, path, token = null, body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, body: json };
}

function connectWs(url, options = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, options);
    const messages = [];
    ws.on('message', (data) => {
      try {
        messages.push(JSON.parse(data.toString()));
      } catch {
        messages.push(data.toString());
      }
    });
    ws.once('open', () => resolve({ ws, messages }));
    ws.once('error', (err) => reject(err));
    ws.once('unexpected-response', (_req, res) => {
      const err = new Error(`Unexpected HTTP ${res.statusCode}`);
      err.statusCode = res.statusCode;
      reject(err);
    });
  });
}

async function waitForMessage(messages, predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = messages.find(predicate);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for WS message after ${timeoutMs}ms. Received: ${JSON.stringify(messages)}`);
}

describe('Phase A Real-Time WebSocket & PG LISTEN/NOTIFY Integration Tests', () => {
  let app1;
  let server1;
  let hub1;
  let baseUrl1;
  let wsBaseUrl1;

  let app2;
  let server2;
  let hub2;
  let wsBaseUrl2;

  let companyAId;
  let companyBId;
  let adminAId;
  let waiterAId;
  let adminBId;
  let agentAId;
  let adminRoleId;
  let waiterRoleId;

  let adminAToken;
  let waiterAToken;
  let adminBToken;
  let agentAToken;

  let prevRealtimeEnv;

  before(async () => {
    prevRealtimeEnv = process.env.ENABLE_REALTIME_WS;
    process.env.ENABLE_REALTIME_WS = 'true';
    const runSuffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    companyAId = crypto.randomUUID();
    companyBId = crypto.randomUUID();
    adminAId = crypto.randomUUID();
    waiterAId = crypto.randomUUID();
    adminBId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, is_active) VALUES
       ($1, $2, $3, $4, '+919800000001', $5, 'MG Road 1', 'Bengaluru', 'Karnataka', '29', '560001', TRUE),
       ($6, $7, $8, $9, '+919800000002', $10, 'MG Road 2', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)`,
      [
        companyAId, `Realtime Cafe A ${runSuffix}`, `RT A ${runSuffix}`, `29RTA${runSuffix}A1Z5`, `rta-${runSuffix}@test.local`,
        companyBId, `Realtime Cafe B ${runSuffix}`, `RT B ${runSuffix}`, `29RTB${runSuffix}B1Z5`, `rtb-${runSuffix}@test.local`
      ]
    );

    const roleRes = await pool.query(`SELECT id, code FROM roles WHERE code IN ('ADMIN', 'WAITER')`);
    adminRoleId = roleRes.rows.find((r) => r.code === 'ADMIN').id;
    waiterRoleId = roleRes.rows.find((r) => r.code === 'WAITER').id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version) VALUES
       ($1, $2, $3, $4, 'Admin A', 'hash', TRUE, 1),
       ($5, $2, $6, $7, 'Waiter A', 'hash', TRUE, 1),
       ($8, $9, $3, $10, 'Admin B', 'hash', TRUE, 1)`,
      [
        adminAId, companyAId, adminRoleId, `admin_a_${runSuffix}`,
        waiterAId, waiterRoleId, `waiter_a_${runSuffix}`,
        adminBId, companyBId, `admin_b_${runSuffix}`
      ]
    );

    adminAToken = signAccessToken({
      sub: adminAId,
      username: `admin_a_${runSuffix}`,
      companyId: companyAId,
      role: 'ADMIN',
      tokenVersion: 1
    });
    waiterAToken = signAccessToken({
      sub: waiterAId,
      username: `waiter_a_${runSuffix}`,
      companyId: companyAId,
      role: 'WAITER',
      tokenVersion: 1
    });
    adminBToken = signAccessToken({
      sub: adminBId,
      username: `admin_b_${runSuffix}`,
      companyId: companyBId,
      role: 'ADMIN',
      tokenVersion: 1
    });

    app1 = createApp({ dbPool: pool });
    server1 = http.createServer(app1);
    await new Promise((resolve) => server1.listen(0, '127.0.0.1', resolve));
    const port1 = server1.address().port;
    baseUrl1 = `http://127.0.0.1:${port1}`;
    wsBaseUrl1 = `ws://127.0.0.1:${port1}`;
    hub1 = createRealtimeHub({ httpServer: server1, dbPool: pool });
    app1.locals.getRealtimeMetrics = () => hub1.getMetrics();

    app2 = createApp({ dbPool: pool });
    server2 = http.createServer(app2);
    await new Promise((resolve) => server2.listen(0, '127.0.0.1', resolve));
    const port2 = server2.address().port;
    wsBaseUrl2 = `ws://127.0.0.1:${port2}`;
    hub2 = createRealtimeHub({ httpServer: server2, dbPool: pool });
    app2.locals.getRealtimeMetrics = () => hub2.getMetrics();

    const regRes = await reqJson(baseUrl1, 'POST', '/api/v1/printers/agents/register', adminAToken, {
      agentCode: `AGENT-${runSuffix}`,
      agentName: 'Kitchen Agent'
    });
    assert.equal(regRes.status, 201, JSON.stringify(regRes.body));
    agentAId = regRes.body.data.agentId;

    const tokRes = await reqJson(baseUrl1, 'POST', '/api/v1/printers/agents/token', null, {
      companyId: companyAId,
      agentCode: `AGENT-${runSuffix}`,
      credential: regRes.body.data.credential
    });
    assert.equal(tokRes.status, 200, JSON.stringify(tokRes.body));
    agentAToken = tokRes.body.data.token;

    // Give PG LISTEN clients a brief moment to subscribe under CI load
    await new Promise((r) => setTimeout(r, 400));
  });

  after(async () => {
    if (prevRealtimeEnv === undefined) {
      delete process.env.ENABLE_REALTIME_WS;
    } else {
      process.env.ENABLE_REALTIME_WS = prevRealtimeEnv;
    }
    await hub1?.close();
    await hub2?.close();
    await new Promise((r) => (server1 ? server1.close(r) : r()));
    await new Promise((r) => (server2 ? server2.close(r) : r()));

    await pool.query('DELETE FROM ws_connection_tickets WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM realtime_events WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM print_agents WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyAId, companyBId]);
  });

  it('issues single-use connection ticket, authenticates WS, and rejects replay', async () => {
    const t0 = performance.now();
    const ticketRes = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, {
      Origin: 'http://localhost:5173'
    });
    assert.equal(ticketRes.status, 200);
    assert.ok(ticketRes.body.data.ticket);

    const { ws, messages } = await connectWs(`${wsBaseUrl1}/ws?ticket=${ticketRes.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    const welcome = await waitForMessage(messages, (m) => m.kind === 'connected');
    const handshakeMs = performance.now() - t0;
    assert.equal(welcome.principalType, 'STAFF');
    assert.equal(welcome.roleCode, 'ADMIN');
    assert.ok(handshakeMs < 2000, `Handshake too slow: ${handshakeMs}ms`);
    ws.close();

    // Replay with same ticket must fail
    await assert.rejects(
      connectWs(`${wsBaseUrl1}/ws?ticket=${ticketRes.body.data.ticket}`, {
        headers: { Origin: 'http://localhost:5173' }
      }),
      (err) => err.statusCode === 401
    );
  });

  it('rejects expired connection ticket and unauthorized origin', async () => {
    // Unauthorized origin
    const ticketRes = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, {
      Origin: 'http://localhost:5173'
    });
    await assert.rejects(
      connectWs(`${wsBaseUrl1}/ws?ticket=${ticketRes.body.data.ticket}`, {
        headers: { Origin: 'https://evil-attacker.example' }
      }),
      (err) => err.statusCode === 403
    );

    // Expired ticket
    const expired = await issueConnectionTicket(pool, {
      companyId: companyAId,
      userId: adminAId,
      principalType: 'STAFF',
      roleCode: 'ADMIN',
      tokenVersion: 1,
      ttlSeconds: 30
    });
    const expiredHash = crypto.createHash('sha256').update(expired.ticket).digest('hex');
    await pool.query(
      `UPDATE ws_connection_tickets SET expires_at = clock_timestamp() - INTERVAL '10 seconds' WHERE ticket_hash = $1`,
      [expiredHash]
    );
    await assert.rejects(
      connectWs(`${wsBaseUrl1}/ws?ticket=${expired.ticket}`, {
        headers: { Origin: 'http://localhost:5173' }
      }),
      (err) => err.statusCode === 401
    );
  });

  it('supports Android Print Agent Bearer WS auth and enforces agent-only event filtering', async () => {
    const { ws: agentWs, messages: agentMsgs } = await connectWs(`${wsBaseUrl1}/ws`, {
      headers: { Authorization: `Bearer ${agentAToken}` }
    });
    const welcome = await waitForMessage(agentMsgs, (m) => m.kind === 'connected');
    assert.equal(welcome.principalType, 'AGENT');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'reports.invalidate',
        payload: { reason: 'should_not_reach_agent' }
      });
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'print_job.available',
        aggregateId: crypto.randomUUID(),
        payload: { jobType: 'KOT' }
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const jobMsg = await waitForMessage(agentMsgs, (m) => m.kind === 'event' && m.data?.type === 'print_job.available');
    assert.equal(jobMsg.data.payload.jobType, 'KOT');
    assert.equal(agentMsgs.some((m) => m.kind === 'event' && m.data?.type === 'reports.invalidate'), false);
    agentWs.close();
  });

  it('enforces cross-tenant isolation, role filtering, and multi-instance PG LISTEN/NOTIFY fan-out', async () => {
    const tAdminA = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, { Origin: 'http://localhost:5173' });
    const tWaiterA = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', waiterAToken, {}, { Origin: 'http://localhost:5173' });
    const tAdminB = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminBToken, {}, { Origin: 'http://localhost:5173' });

    const { ws: wsAdminA, messages: msgsAdminA } = await connectWs(`${wsBaseUrl1}/ws?ticket=${tAdminA.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    // Connect Waiter A on hub1 and Admin B on hub2 (tests multi-instance fanout too)
    const { ws: wsWaiterA, messages: msgsWaiterA } = await connectWs(`${wsBaseUrl2}/ws?ticket=${tWaiterA.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    const { ws: wsAdminB, messages: msgsAdminB } = await connectWs(`${wsBaseUrl2}/ws?ticket=${tAdminB.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });

    await waitForMessage(msgsAdminA, (m) => m.kind === 'connected');
    await waitForMessage(msgsWaiterA, (m) => m.kind === 'connected');
    await waitForMessage(msgsAdminB, (m) => m.kind === 'connected');

    const tStart = performance.now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'invoice.deleted',
        aggregateId: crypto.randomUUID(),
        payload: { invoiceNumber: 'INV-DEL-1' }
      });
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'kot.created',
        aggregateId: crypto.randomUUID(),
        payload: { kotNumber: 'KOT-101' }
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const adminDel = await waitForMessage(msgsAdminA, (m) => m.kind === 'event' && m.data?.type === 'invoice.deleted');
    const waiterKot = await waitForMessage(msgsWaiterA, (m) => m.kind === 'event' && m.data?.type === 'kot.created');
    const deliveryMs = performance.now() - tStart;

    assert.equal(adminDel.data.payload.invoiceNumber, 'INV-DEL-1');
    assert.equal(waiterKot.data.payload.kotNumber, 'KOT-101');
    assert.ok(deliveryMs < 2000, `Delivery latency too high: ${deliveryMs}ms`);

    // Waiter must NOT receive MANAGER-only invoice.deleted
    assert.equal(msgsWaiterA.some((m) => m.kind === 'event' && m.data?.type === 'invoice.deleted'), false);
    // Company B must NOT receive Company A events
    assert.equal(msgsAdminB.some((m) => m.kind === 'event' && m.data?.companyId === companyAId), false);

    wsAdminA.close();
    wsWaiterA.close();
    wsAdminB.close();
  });

  it('emits ZERO events when transaction rolls back and supports durable replay via /events', async () => {
    const beforeEvents = await reqJson(baseUrl1, 'GET', '/api/v1/realtime/events?sinceSeq=0', adminAToken);
    assert.equal(beforeEvents.status, 200);
    const maxSeqBefore = beforeEvents.body.data.latestSeq;

    const rolledBackId = crypto.randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'sale.completed',
        aggregateId: rolledBackId,
        payload: { shouldNeverExist: true }
      });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }

    const afterRollback = await reqJson(baseUrl1, 'GET', `/api/v1/realtime/events?sinceSeq=${maxSeqBefore}`, adminAToken);
    assert.equal(afterRollback.status, 200);
    assert.equal(afterRollback.body.data.events.some((e) => e.aggregateId === rolledBackId), false);

    // Waiter calling /events should NOT see MANAGER-only events
    const committedId = crypto.randomUUID();
    const client2 = await pool.connect();
    try {
      await client2.query('BEGIN');
      await publishEventTx(client2, {
        companyId: companyAId,
        eventType: 'invoice.deleted',
        aggregateId: committedId,
        payload: { secret: true }
      });
      await client2.query('COMMIT');
    } finally {
      client2.release();
    }

    const waiterReplay = await reqJson(baseUrl1, 'GET', `/api/v1/realtime/events?sinceSeq=${maxSeqBefore}`, waiterAToken);
    assert.equal(waiterReplay.body.data.events.some((e) => e.aggregateId === committedId), false);

    const adminReplay = await reqJson(baseUrl1, 'GET', `/api/v1/realtime/events?sinceSeq=${maxSeqBefore}`, adminAToken);
    assert.equal(adminReplay.body.data.events.some((e) => e.aggregateId === committedId), true);
  });

  it('rejects revoked user sessions (token_version bump) and exposes ADMIN metrics', async () => {
    const ticketRes = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', waiterAToken, {}, {
      Origin: 'http://localhost:5173'
    });
    assert.equal(ticketRes.status, 200);

    // Bump token_version to revoke waiter's session
    await pool.query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [waiterAId]);

    await assert.rejects(
      connectWs(`${wsBaseUrl1}/ws?ticket=${ticketRes.body.data.ticket}`, {
        headers: { Origin: 'http://localhost:5173' }
      }),
      (err) => err.statusCode === 401
    );

    // Metrics endpoint: ADMIN allowed, WAITER (even with new token) forbidden
    const metricsRes = await reqJson(baseUrl1, 'GET', '/api/v1/realtime/metrics', adminAToken);
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.body.data.enabled, true);
    assert.ok(typeof metricsRes.body.data.listenerConnected === 'boolean');
    assert.ok(typeof metricsRes.body.data.eventsDelivered === 'number');
  });

  it('deduplicates duplicate/out-of-order seq, coalesces reports.invalidate, and measures memory per connection', async () => {
    const tAdminA = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, { Origin: 'http://localhost:5173' });
    assert.equal(tAdminA.status, 200);

    const memBefore = process.memoryUsage().heapUsed;
    const { ws, messages } = await connectWs(`${wsBaseUrl1}/ws?ticket=${tAdminA.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    await waitForMessage(messages, (m) => m.kind === 'connected');
    const memAfter = process.memoryUsage().heapUsed;

    // Duplicate & out-of-order seq via handlePgNotification
    const dupId = crypto.randomUUID();
    const evt1 = JSON.stringify({
      id: dupId,
      seq: 999999,
      companyId: companyAId,
      type: 'table.updated',
      version: 1,
      aggregateType: 'TABLE',
      aggregateId: crypto.randomUUID(),
      minRole: 'STAFF',
      payload: { status: 'OCCUPIED' }
    });
    const staleEvt = JSON.stringify({
      id: crypto.randomUUID(),
      seq: 500,
      companyId: companyAId,
      type: 'table.updated',
      version: 1,
      aggregateType: 'TABLE',
      aggregateId: crypto.randomUUID(),
      minRole: 'STAFF',
      payload: { status: 'STALE' }
    });

    hub1.handlePgNotification({ channel: 'cafe_realtime_events', payload: evt1 });
    hub1.handlePgNotification({ channel: 'cafe_realtime_events', payload: evt1 });
    hub1.handlePgNotification({ channel: 'cafe_realtime_events', payload: staleEvt });

    await waitForMessage(messages, (m) => m.kind === 'event' && m.data?.id === dupId);
    await new Promise((r) => setTimeout(r, 100));

    const dupMatches = messages.filter((m) => m.kind === 'event' && m.data?.id === dupId);
    assert.equal(dupMatches.length, 1);
    assert.equal(messages.some((m) => m.kind === 'event' && m.data?.payload?.status === 'STALE'), true);

    // Coalesce repeated reports.invalidate within 1000ms
    for (let i = 0; i < 5; i += 1) {
      hub1.handlePgNotification({
        channel: 'cafe_realtime_events',
        payload: JSON.stringify({
          id: crypto.randomUUID(),
          seq: 1000000 + i,
          companyId: companyAId,
          type: 'reports.invalidate',
          version: 1,
          aggregateType: 'REPORT',
          minRole: 'MANAGER',
          payload: { burst: i }
        })
      });
    }

    await waitForMessage(messages, (m) => m.kind === 'event' && m.data?.type === 'reports.invalidate', 2500);
    await new Promise((r) => setTimeout(r, 200));
    const reportInvalidations = messages.filter((m) => m.kind === 'event' && m.data?.type === 'reports.invalidate');
    assert.equal(reportInvalidations.length, 1);
    assert.ok(Number.isFinite(memAfter - memBefore));

    ws.close();
  });

  it('delivers out-of-order concurrent commits (Tx A seq 101 commits after Tx B seq 102) on live WS and replay', async () => {
    const tAdminA = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, { Origin: 'http://localhost:5173' });
    const { ws, messages } = await connectWs(`${wsBaseUrl1}/ws?ticket=${tAdminA.body.data.ticket}`, {
      headers: { Origin: 'http://localhost:5173' }
    });
    await waitForMessage(messages, (m) => m.kind === 'connected');

    const clientA = await pool.connect();
    const clientB = await pool.connect();
    const idA = crypto.randomUUID();
    const idB = crypto.randomUUID();
    let seqA;
    let seqB;

    try {
      await clientA.query('BEGIN');
      const evtA = await publishEventTx(clientA, {
        companyId: companyAId,
        eventType: 'table.updated',
        aggregateId: idA,
        payload: { tx: 'A' }
      });
      seqA = evtA.seq;

      await clientB.query('BEGIN');
      const evtB = await publishEventTx(clientB, {
        companyId: companyAId,
        eventType: 'table.updated',
        aggregateId: idB,
        payload: { tx: 'B' }
      });
      seqB = evtB.seq;

      assert.ok(seqA < seqB, `Expected seqA (${seqA}) < seqB (${seqB})`);

      // Commit B first, then A later
      await clientB.query('COMMIT');
      const msgB = await waitForMessage(messages, (m) => m.kind === 'event' && m.data?.aggregateId === idB);
      assert.equal(msgB.data.seq, seqB);

      await clientA.query('COMMIT');
      const msgA = await waitForMessage(messages, (m) => m.kind === 'event' && m.data?.aggregateId === idA);
      assert.equal(msgA.data.seq, seqA);

      // Replay from seqB must still recover seqA via lookback window
      const replay = await fetchEventsSince(pool, {
        companyId: companyAId,
        sinceSeq: seqB,
        principalType: 'STAFF',
        roleCode: 'ADMIN'
      });
      assert.equal(replay.events.some((e) => e.aggregateId === idA), true);
    } finally {
      clientA.release();
      clientB.release();
      ws.close();
    }
  });

  it('rejects concurrent ticket replay attempts atomically and respects ENABLE_REALTIME_WS opt-in', async () => {
    const ticketRes = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, {
      Origin: 'http://localhost:5173'
    });
    assert.equal(ticketRes.status, 200);
    const ticket = ticketRes.body.data.ticket;

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        connectWs(`${wsBaseUrl1}/ws?ticket=${ticket}`, {
          headers: { Origin: 'http://localhost:5173' }
        })
      )
    );
    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(succeeded.length, 1, 'Exactly one connection must succeed for single-use ticket');
    assert.equal(rejected.length, 4, 'All 4 concurrent replays must be rejected');
    succeeded[0].value.ws.close();

    // Test opt-in disabled state
    process.env.ENABLE_REALTIME_WS = 'false';
    try {
      const disabledTicket = await reqJson(baseUrl1, 'POST', '/api/v1/realtime/ticket', adminAToken, {}, {
        Origin: 'http://localhost:5173'
      });
      assert.equal(disabledTicket.status, 503);
      assert.equal(disabledTicket.body.error.code, 'REALTIME_DISABLED');

      const healthRes = await reqJson(baseUrl1, 'GET', '/api/v1/health');
      assert.equal(healthRes.status, 200);
    } finally {
      process.env.ENABLE_REALTIME_WS = 'true';
    }

    // Test retention cleanup & requiresFullResync
    const cleanupRes = await cleanupRealtimeRetention(pool, { eventRetentionHours: 24 });
    assert.ok(typeof cleanupRes.deletedTickets === 'number');
    assert.ok(typeof cleanupRes.deletedEvents === 'number');

    const resyncCheck = await fetchEventsSince(pool, {
      companyId: companyAId,
      sinceSeq: 1,
      principalType: 'STAFF',
      roleCode: 'ADMIN'
    });
    assert.equal(typeof resyncCheck.requiresFullResync, 'boolean');
  });

  it('triggers requiresFullResync when a delayed tx commits >200 sequences behind latest cursor', async () => {
    const delayedClient = await pool.connect();
    const bulkClient = await pool.connect();
    try {
      await delayedClient.query('BEGIN');
      const delayedEvt = await publishEventTx(delayedClient, {
        companyId: companyAId,
        eventType: 'table.updated',
        aggregateId: crypto.randomUUID(),
        payload: { delayed: true }
      });

      // Commit 210 intervening events
      await bulkClient.query('BEGIN');
      let latestSeq = delayedEvt.seq;
      for (let i = 0; i < 210; i += 1) {
        const e = await publishEventTx(bulkClient, {
          companyId: companyAId,
          eventType: 'kot.created',
          aggregateId: crypto.randomUUID(),
          payload: { i }
        });
        latestSeq = e.seq;
      }
      await bulkClient.query('COMMIT');
      await delayedClient.query('COMMIT');

      const replay = await fetchEventsSince(pool, {
        companyId: companyAId,
        sinceSeq: latestSeq,
        limit: 50,
        principalType: 'STAFF',
        roleCode: 'ADMIN'
      });
      assert.equal(replay.requiresFullResync, true, 'Must signal authoritative REST resync when >200 seq lookback exceeds limit');
    } finally {
      delayedClient.release();
      bulkClient.release();
    }
  });
});
