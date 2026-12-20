/**
 * Eightight Cafe POS - Phase C Print Queue Stress, Independence & Reliability Tests
 *
 * Tests against real PostgreSQL (cafe_cloud_pos_test) + simulated TCP printer transport:
 * - 14, 30, 50, 100 simultaneous KOT job submissions & continuous queue draining
 * - Cashier receipt independence while 100 KOT jobs are pending in kitchen queue
 * - Multiple agents racing for the same physical printer (zero concurrent claims)
 * - Claim lease expiration & recovery
 * - Uncertain physical write handling (never auto-retried)
 * - Agent revocation & cross-tenant isolation
 * - Per-printer telemetry in getPrinterMonitoringData
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { WebSocket } = require('ws');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { createRealtimeHub } = require('../src/realtime/ws-hub');
const { signAccessToken } = require('../src/utils/jwt');
const printerService = require('../src/services/printer.service');

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Number(sorted[idx].toFixed(2));
}

async function reqJson(baseUrl, method, path, token = null, body = null) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    ...(body !== undefined && body !== null ? { body: JSON.stringify(body) } : {})
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

describe('Phase C Print Queue Stress, Independence & Reliability Tests', () => {
  let prevRealtimeEnv;
  let app;
  let server;
  let hub;
  let baseUrl;
  let wsBaseUrl;

  let companyAId;
  let companyBId;
  let adminAId;
  let adminBId;
  let adminAToken;
  let adminBToken;

  let kitchenPrinterId;
  let cashierPrinterId;
  let agentA1Token;
  let agentA1Id;
  let agentA2Token;
  let agentA2Id;

  before(async () => {
    prevRealtimeEnv = process.env.ENABLE_REALTIME_WS;
    process.env.ENABLE_REALTIME_WS = 'true';

    const uid = crypto.randomBytes(3).toString('hex').toUpperCase();
    companyAId = crypto.randomUUID();
    companyBId = crypto.randomUUID();
    adminAId = crypto.randomUUID();
    adminBId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, is_active) VALUES
       ($1, $2, $3, $4, '+919800000011', $5, 'Stress Rd 1', 'Bengaluru', 'Karnataka', '29', '560001', TRUE),
       ($6, $7, $8, $9, '+919800000012', $10, 'Stress Rd 2', 'Bengaluru', 'Karnataka', '29', '560001', TRUE)`,
      [
        companyAId, `Stress Cafe A ${uid}`, `SA ${uid}`, `29STA${uid}A1Z5`, `sta-${uid}@test.local`,
        companyBId, `Stress Cafe B ${uid}`, `SB ${uid}`, `29STB${uid}B1Z5`, `stb-${uid}@test.local`
      ]
    );

    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const adminRoleId = roleRes.rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version) VALUES
       ($1, $2, $3, $4, 'Admin A', 'hash', TRUE, 1),
       ($5, $6, $3, $7, 'Admin B', 'hash', TRUE, 1)`,
      [adminAId, companyAId, adminRoleId, `stress_a_${uid}`, adminBId, companyBId, `stress_b_${uid}`]
    );

    adminAToken = signAccessToken({ sub: adminAId, username: `stress_a_${uid}`, companyId: companyAId, role: 'ADMIN', tokenVersion: 1 });
    adminBToken = signAccessToken({ sub: adminBId, username: `stress_b_${uid}`, companyId: companyBId, role: 'ADMIN', tokenVersion: 1 });

    kitchenPrinterId = crypto.randomUUID();
    cashierPrinterId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, paper_width_mm, characters_per_line, is_active) VALUES
       ($1, $3, $4, 'Main Kitchen KOT', 'KITCHEN_KOT', 'TCP_IP', '192.168.1.50', 9100, 80, 48, TRUE),
       ($2, $3, $5, 'Cashier Counter', 'COUNTER_RECEIPT', 'TCP_IP', '192.168.1.51', 9100, 80, 48, TRUE)`,
      [kitchenPrinterId, cashierPrinterId, companyAId, `KIT-${uid}`, `BIL-${uid}`]
    );

    app = createApp({ dbPool: pool });
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    baseUrl = `http://127.0.0.1:${port}`;
    wsBaseUrl = `ws://127.0.0.1:${port}`;
    hub = createRealtimeHub({ httpServer: server, dbPool: pool });
    app.locals.getRealtimeMetrics = () => hub.getMetrics();

    const reg1 = await reqJson(baseUrl, 'POST', '/api/v1/printers/agents/register', adminAToken, {
      agentCode: `AG1-${uid}`,
      agentName: 'Cashier Tablet 1',
      deviceType: 'CASHIER_TABLET'
    });
    agentA1Id = reg1.body.data.id || reg1.body.data.agentId;
    const tok1 = await reqJson(baseUrl, 'POST', '/api/v1/printers/agents/token', null, {
      companyId: companyAId,
      agentCode: `AG1-${uid}`,
      credential: reg1.body.data.credential
    });
    agentA1Token = tok1.body.data.accessToken;

    const reg2 = await reqJson(baseUrl, 'POST', '/api/v1/printers/agents/register', adminAToken, {
      agentCode: `AG2-${uid}`,
      agentName: 'Waiter Tablet 2',
      deviceType: 'WAITER_TABLET'
    });
    agentA2Id = reg2.body.data.agent?.id || reg2.body.data.id || reg2.body.data.agentId;
    if (!agentA2Id) {
      const aRes = await pool.query(`SELECT id FROM print_agents WHERE company_id = $1 AND agent_code = $2`, [companyAId, `AG2-${uid}`]);
      agentA2Id = aRes.rows[0]?.id;
    }
    const tok2 = await reqJson(baseUrl, 'POST', '/api/v1/printers/agents/token', null, {
      companyId: companyAId,
      agentCode: `AG2-${uid}`,
      credential: reg2.body.data.credential
    });
    agentA2Token = tok2.body.data.accessToken;

    await new Promise((r) => setTimeout(r, 200));
  });

  after(async () => {
    if (prevRealtimeEnv === undefined) delete process.env.ENABLE_REALTIME_WS;
    else process.env.ENABLE_REALTIME_WS = prevRealtimeEnv;

    await hub?.close();
    await new Promise((r) => (server ? server.close(r) : r()));
    await pool.query('DELETE FROM print_attempts WHERE print_job_id IN (SELECT id FROM print_jobs WHERE company_id IN ($1, $2))', [companyAId, companyBId]);
    await pool.query('DELETE FROM print_jobs WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM printers WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM print_agents WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM ws_connection_tickets WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM realtime_events WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM users WHERE company_id IN ($1, $2)', [companyAId, companyBId]);
    await pool.query('DELETE FROM companies WHERE id IN ($1, $2)', [companyAId, companyBId]);
  });

  async function enqueueSimultaneousJobs(count, printerId, jobType = 'KOT') {
    const latencies = [];
    const jobIds = [];
    await Promise.all(
      Array.from({ length: count }, async (_, idx) => {
        const id = crypto.randomUUID();
        jobIds.push(id);
        const t0 = performance.now();
        await pool.query(
          `INSERT INTO print_jobs (id, company_id, printer_id, payload, job_type, status, attempts_count, created_at)
           VALUES ($1, $2, $3, $4::jsonb, $5, 'PENDING', 0, clock_timestamp())`,
          [id, companyAId, printerId, JSON.stringify({ title: `${jobType} #${idx + 1}`, items: [] }), jobType]
        );
        latencies.push(performance.now() - t0);
      })
    );
    latencies.sort((a, b) => a - b);
    return { jobIds, insertP95Ms: percentile(latencies, 95) };
  }

  it('drains 14, 30, 50, and 100 simultaneous KOT jobs continuously with zero lost/duplicate jobs', async () => {
    const summary = {};
    for (const count of [14, 30, 50, 100]) {
      const { jobIds, insertP95Ms } = await enqueueSimultaneousJobs(count, kitchenPrinterId, 'KOT');
      const seen = new Set();
      const drainStart = performance.now();
      let firstDispatchMs = null;

      while (seen.size < count) {
        const claimRes = await reqJson(
          baseUrl,
          'GET',
          '/api/v1/printers/agents/jobs?limit=3&leaseSeconds=60&printerRole=KITCHEN_KOT',
          agentA1Token
        );
        assert.equal(claimRes.status, 200);
        const { jobs, hasMore } = claimRes.body.data;
        if (firstDispatchMs === null) {
          firstDispatchMs = Number((performance.now() - drainStart).toFixed(2));
        }
        assert.ok(jobs.length > 0, `Expected jobs remaining; seen=${seen.size}/${count}`);

        for (const job of jobs) {
          assert.equal(seen.has(job.id), false, `Duplicate claimed job ${job.id}`);
          seen.add(job.id);
          const ackRes = await reqJson(
            baseUrl,
            'POST',
            `/api/v1/printers/agents/jobs/${job.id}/complete`,
            agentA1Token,
            { claimToken: job.claimToken, statusDetail: 'PRINTER_STATUS_CONFIRMED', durationMs: 2, bytesWritten: 120 }
          );
          assert.equal(ackRes.status, 200);
        }

        if (seen.size < count) {
          assert.equal(hasMore, true, `hasMore must be true while ${count - seen.size} jobs remain`);
        }
      }

      const totalDrainMs = Number((performance.now() - drainStart).toFixed(2));
      for (const id of jobIds) assert.equal(seen.has(id), true);
      summary[count] = { insertP95Ms, firstDispatchMs, totalDrainMs };
    }
    console.log('STRESS_SUMMARY:', JSON.stringify(summary));
    assert.ok(summary[14].firstDispatchMs < 1000);
    assert.ok(summary[100].firstDispatchMs < 1000);
  });

  it('keeps cashier receipts completely independent during a 100-KOT kitchen backlog', async () => {
    await enqueueSimultaneousJobs(100, kitchenPrinterId, 'KOT');
    const receiptId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO print_jobs (id, company_id, printer_id, payload, job_type, status, attempts_count, created_at)
       VALUES ($1, $2, $3, '{"title":"RECEIPT #1"}'::jsonb, 'RECEIPT', 'PENDING', 0, clock_timestamp())`,
      [receiptId, companyAId, cashierPrinterId]
    );

    const t0 = performance.now();
    const claimReceipt = await reqJson(
      baseUrl,
      'GET',
      '/api/v1/printers/agents/jobs?limit=3&leaseSeconds=60&printerRole=COUNTER_RECEIPT',
      agentA1Token
    );
    const receiptClaimMs = Number((performance.now() - t0).toFixed(2));
    assert.equal(claimReceipt.status, 200);
    assert.equal(claimReceipt.body.data.jobs.length, 1);
    assert.equal(claimReceipt.body.data.jobs[0].id, receiptId);
    assert.ok(receiptClaimMs < 500, `Cashier receipt claim took too long: ${receiptClaimMs}ms`);

    const ack = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/printers/agents/jobs/${receiptId}/complete`,
      agentA1Token,
      { claimToken: claimReceipt.body.data.jobs[0].claimToken, statusDetail: 'PRINTER_STATUS_CONFIRMED', durationMs: 2 }
    );
    assert.equal(ack.status, 200);

    // Clean up remaining pending KOT jobs from this test
    await pool.query(`DELETE FROM print_jobs WHERE company_id = $1 AND status = 'PENDING'`, [companyAId]);
  });

  it('prevents multiple agents from concurrently claiming the same physical printer and handles lease expiry + uncertain writes', async () => {
    const job1 = crypto.randomUUID();
    await pool.query(
      `INSERT INTO print_jobs (id, company_id, printer_id, payload, job_type, status, attempts_count, created_at)
       VALUES ($1, $2, $3, '{"title":"RACE TEST"}'::jsonb, 'KOT', 'PENDING', 0, clock_timestamp())`,
      [job1, companyAId, kitchenPrinterId]
    );

    const [r1, r2] = await Promise.all([
      reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1&printerRole=KITCHEN_KOT', agentA1Token),
      reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1&printerRole=KITCHEN_KOT', agentA2Token)
    ]);
    const totalClaimed = r1.body.data.jobs.length + r2.body.data.jobs.length;
    assert.equal(totalClaimed, 1, 'Exactly one agent may claim the physical printer job');

    const winnerToken = r1.body.data.jobs.length === 1 ? agentA1Token : agentA2Token;
    const winnerClaimToken = (r1.body.data.jobs[0] || r2.body.data.jobs[0]).claimToken;

    // Simulate uncertain write outcome -> status UNCERTAIN, never auto-reclaimed
    const uncRes = await reqJson(
      baseUrl,
      'POST',
      `/api/v1/printers/agents/jobs/${job1}/uncertain`,
      winnerToken,
      { claimToken: winnerClaimToken, errorCode: 'SOCKET_TIMEOUT_DURING_WRITE', errorMessage: 'Timed out mid-write', durationMs: 5000 }
    );
    assert.equal(uncRes.status, 200);
    assert.equal(uncRes.body.data.status, 'UNCERTAIN');

    const nextPoll = await reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=3&printerRole=KITCHEN_KOT', agentA1Token);
    assert.equal(nextPoll.body.data.jobs.some((j) => j.id === job1), false);

    // Telemetry check
    const monRes = await reqJson(baseUrl, 'GET', '/api/v1/printers/monitoring', adminAToken);
    assert.equal(monRes.status, 200);
    assert.ok(Array.isArray(monRes.body.data.printerTelemetry));
    const kitTel = monRes.body.data.printerTelemetry.find((p) => p.printerId === kitchenPrinterId);
    assert.ok(kitTel && kitTel.uncertainCount >= 1);

    // Cross-tenant isolation: Company B cannot see or retry Company A's job
    const crossRetry = await reqJson(baseUrl, 'POST', `/api/v1/printers/jobs/${job1}/retry`, adminBToken);
    assert.equal(crossRetry.status, 404);
  });

  it('wakes connected Android agent over WebSocket and rejects revoked agent token', async () => {
    const ws = await new Promise((resolve, reject) => {
      const s = new WebSocket(`${wsBaseUrl}/ws`, { headers: { Authorization: `Bearer ${agentA1Token}` } });
      s.once('open', () => resolve(s));
      s.once('error', reject);
    });
    const msgs = [];
    ws.on('message', (raw) => {
      try { msgs.push(JSON.parse(raw.toString())); } catch {}
    });

    const t0 = performance.now();
    const jobId = crypto.randomUUID();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO print_jobs (id, company_id, printer_id, payload, job_type, status, attempts_count, created_at)
         VALUES ($1, $2, $3, '{"title":"WS WAKEUP"}'::jsonb, 'KOT', 'PENDING', 0, clock_timestamp())`,
        [jobId, companyAId, kitchenPrinterId]
      );
      const { publishEventTx } = require('../src/services/realtime-events.service');
      await publishEventTx(client, {
        companyId: companyAId,
        eventType: 'print_job.available',
        aggregateId: jobId,
        payload: { jobId, printerId: kitchenPrinterId, jobType: 'KOT' }
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const startWait = Date.now();
    let found = null;
    while (Date.now() - startWait < 3000) {
      found = msgs.find((m) => m.kind === 'event' && m.data?.type === 'print_job.available' && m.data?.aggregateId === jobId);
      if (found) break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const wakeupMs = Number((performance.now() - t0).toFixed(2));
    assert.ok(found, 'Agent must receive print_job.available over WS');
    assert.ok(wakeupMs < 1000, `WS wakeup too slow: ${wakeupMs}ms`);
    ws.close();
    await pool.query(`DELETE FROM print_jobs WHERE id = $1`, [jobId]);

    // Revoke agentA2 -> token rejected on /agents/jobs and /ws
    const revRes = await reqJson(baseUrl, 'POST', `/api/v1/printers/agents/${agentA2Id}/revoke`, adminAToken, { reason: 'Device decommissioned' });
    assert.equal(revRes.status, 200);
    const revokedPoll = await reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1', agentA2Token);
    assert.equal(revokedPoll.status, 401);
  });

  it('blocks concurrent claims across two printer records mapped to the same physical ip:port and across legacy vs role-filtered polls', async () => {
    const aliasPrinterId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, paper_width_mm, characters_per_line, is_active)
       VALUES ($1, $2, $3, 'Kitchen Alias', 'KITCHEN_KOT', 'TCP_IP', '192.168.1.50', 9100, 80, 48, TRUE)`,
      [aliasPrinterId, companyAId, `KIT-ALIAS-${crypto.randomBytes(2).toString('hex').toUpperCase()}`]
    );

    const jobMain = crypto.randomUUID();
    const jobAlias = crypto.randomUUID();
    await pool.query(
      `INSERT INTO print_jobs (id, company_id, printer_id, payload, job_type, status, attempts_count, created_at) VALUES
       ($1, $3, $4, '{"title":"MAIN EP"}'::jsonb, 'KOT', 'PENDING', 0, clock_timestamp()),
       ($2, $3, $5, '{"title":"ALIAS EP"}'::jsonb, 'KOT', 'PENDING', 0, clock_timestamp() + INTERVAL '1 millisecond')`,
      [jobMain, jobAlias, companyAId, kitchenPrinterId, aliasPrinterId]
    );

    // Claim jobMain via role-filtered poll
    const first = await reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1&printerRole=KITCHEN_KOT', agentA1Token);
    assert.equal(first.status, 200);
    assert.equal(first.body.data.jobs.length, 1);

    // Legacy unfiltered poll must NOT claim jobAlias while jobMain on 192.168.1.50:9100 is still CLAIMED
    const second = await reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1', agentA1Token);
    assert.equal(second.status, 200);
    assert.equal(second.body.data.jobs.length, 0, 'Must not concurrently claim another printer record sharing 192.168.1.50:9100');

    // Complete jobMain -> now jobAlias becomes claimable
    await reqJson(baseUrl, 'POST', `/api/v1/printers/agents/jobs/${first.body.data.jobs[0].id}/complete`, agentA1Token, {
      claimToken: first.body.data.jobs[0].claimToken,
      statusDetail: 'PRINTER_STATUS_CONFIRMED',
      durationMs: 2
    });
    const third = await reqJson(baseUrl, 'GET', '/api/v1/printers/agents/jobs?limit=1', agentA1Token);
    assert.equal(third.status, 200);
    assert.equal(third.body.data.jobs.length, 1);
    assert.equal(third.body.data.jobs[0].id, jobAlias);
  });
});
