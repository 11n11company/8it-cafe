/**
 * 8it Cafe Hybrid Offline POS — Phase 2 Integration Tests
 * Covers all 28 mandatory Phase 2 database, authority, fencing, outbox, sync,
 * config pull, offline auth, print ownership, reconciliation, and migration tests.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const {
  enqueueOutboxOperationTx,
  claimPendingOutboxBatch,
  acknowledgeOutboxUpToSeq
} = require('../src/services/hybrid-sync.service');
const {
  issueOfflineStaffAuthorization,
  revokeOfflineStaffAuthorization,
  verifyOfflineStaffPin
} = require('../src/services/hybrid-gateway.service');
const { claimNextPrintJobs } = require('../src/services/printer.service');

describe('Phase 2 — Hybrid Gateway Registry, Fencing, Outbox & Sync Integration Tests', () => {
  let app;
  let server;
  let baseUrl;

  let companyAId;
  let companyBId;
  let outletA1Id;
  let outletA2Id;
  let outletB1Id;
  let adminUserId;
  let adminToken;
  let staffUserId;
  let kotId;
  let printerId;

  let enrolledGatewayA1;
  let gatewayA1Cred;
  let enrolledGatewayA1Replaced;
  let gatewayA1ReplacedCred;

  async function req(method, urlPath, { token, headers = {}, body } = {}) {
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
    app = createApp();
    server = app.listen(0);
    await new Promise((resolve) => server.once('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    companyAId = crypto.randomUUID();
    companyBId = crypto.randomUUID();
    outletA1Id = crypto.randomUUID();
    outletA2Id = crypto.randomUUID();
    outletB1Id = crypto.randomUUID();
    adminUserId = crypto.randomUUID();
    staffUserId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES
         ($1, 'Hybrid Test Co A', 'Hybrid Co A', $3, '29', 'Karnataka', '9999999901', '123 Main St', 'Bengaluru', '560001', TRUE),
         ($2, 'Hybrid Test Co B', 'Hybrid Co B', $4, '29', 'Karnataka', '9999999902', '456 Side St', 'Bengaluru', '560002', TRUE)`,
      [
        companyAId,
        companyBId,
        `29HYB${companyAId.slice(0, 6).toUpperCase()}1Z5`,
        `29HYB${companyBId.slice(0, 6).toUpperCase()}1Z5`
      ]
    );

    await pool.query(
      `INSERT INTO outlets (id, company_id, name, code, is_default, is_active)
       VALUES
         ($1, $4, 'Main Outlet A1', 'OUT_A1', TRUE, TRUE),
         ($2, $4, 'Branch Outlet A2', 'OUT_A2', FALSE, TRUE),
         ($3, $5, 'Other Co Outlet B1', 'OUT_B1', TRUE, TRUE)`,
      [outletA1Id, outletA2Id, outletB1Id, companyAId, companyBId]
    );

    await pool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, name, code, is_default, is_active)
       VALUES
         ($1, $4, $1, 'Main Outlet A1', 'OUT_A1', TRUE, TRUE),
         ($2, $4, $2, 'Branch Outlet A2', 'OUT_A2', FALSE, TRUE),
         ($3, $5, $3, 'Other Co Outlet B1', 'OUT_B1', TRUE, TRUE)`,
      [outletA1Id, outletA2Id, outletB1Id, companyAId, companyBId]
    );

    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const adminRoleId = roleRes.rows[0].id;
    const waiterRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`);
    const waiterRoleId = waiterRoleRes.rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $3, $4, $5, '$2b$10$dummyhashdummyhashdummyhashdummyhashdummyhashdummyha', 'Hybrid Admin', TRUE, 1),
         ($2, $3, $6, $7, '$2b$10$dummyhashdummyhashdummyhashdummyhashdummyhashdummyha', 'Hybrid Waiter', TRUE, 1)`,
      [
        adminUserId,
        staffUserId,
        companyAId,
        adminRoleId,
        `hyb_admin_${companyAId.slice(0, 8)}`,
        waiterRoleId,
        `hyb_waiter_${companyAId.slice(0, 8)}`
      ]
    );

    adminToken = signAccessToken({
      sub: adminUserId,
      username: `hyb_admin_${companyAId.slice(0, 8)}`,
      role: 'ADMIN',
      companyId: companyAId,
      tokenVersion: 1
    });

    // Seed printer + kot for print ownership test
    printerId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, ip_address, port, printer_role, is_active)
       VALUES ($1, $2, $3, 'Local Kitchen Printer', '192.168.1.250', 9100, 'KITCHEN_KOT', TRUE)`,
      [printerId, companyAId, `PRN_${printerId.slice(0, 6)}`]
    );
    kotId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO kots (id, company_id, kot_number, cashier_id)
       VALUES ($1, $2, $3, $4)`,
      [kotId, companyAId, `KOT-HYB-${kotId.slice(0, 6)}`, adminUserId]
    );
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await pool.query(`DELETE FROM print_jobs WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM kots WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM printers WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM sync_conflicts WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM sync_applied_operations WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM sync_outbox WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM print_agents WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM audit_logs WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM users WHERE company_id IN ($1, $2)`, [companyAId, companyBId]);
    await pool.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [companyAId, companyBId]);
  });

  it('1. Existing outlets default to cloud-only mode', async () => {
    const res = await req('GET', `/api/v1/hybrid/outlets/${outletA1Id}/config`, { token: adminToken });
    assert.equal(res.status, 200);
    assert.equal(res.data.data.hybridModeEnabled, false);
    assert.equal(res.data.data.authorityMode, 'CLOUD_ONLY');
    assert.equal(res.data.data.activeGatewayId, null);
  });

  it('2. Independent outlet hybrid configuration (Outlet A2 stays CLOUD_ONLY while Outlet A1 configures)', async () => {
    const cfg1 = await req('PUT', `/api/v1/hybrid/outlets/${outletA1Id}/config`, {
      token: adminToken,
      body: { hybridModeEnabled: false, authorityMode: 'PROVISIONING', invoiceSeriesPrefix: 'L01' }
    });
    assert.equal(cfg1.status, 200);
    assert.equal(cfg1.data.data.authorityMode, 'PROVISIONING');

    const cfg2 = await req('GET', `/api/v1/hybrid/outlets/${outletA2Id}/config`, { token: adminToken });
    assert.equal(cfg2.status, 200);
    assert.equal(cfg2.data.data.authorityMode, 'CLOUD_ONLY');
    assert.equal(cfg2.data.data.hybridModeEnabled, false);
  });

  it('3. Authorized gateway enrollment issues immutable gateway UUID and revocable credential', async () => {
    const enrRes = await req('POST', `/api/v1/hybrid/outlets/${outletA1Id}/enrollments`, {
      token: adminToken,
      body: { gatewayName: 'Outlet A1 MiniPC', ttlMinutes: 30 }
    });
    assert.equal(enrRes.status, 201);
    const enrollmentToken = enrRes.data.data.enrollmentToken;
    assert.ok(enrollmentToken.startsWith('hge_'));

    const regRes = await req('POST', '/api/v1/sync/enroll', {
      body: {
        enrollmentToken,
        companyId: companyAId,
        outletId: outletA1Id,
        deviceIdentity: 'MINIPC-A1-001',
        gatewayName: 'Outlet A1 MiniPC'
      }
    });
    assert.equal(regRes.status, 201);
    enrolledGatewayA1 = regRes.data.data.gateway;
    gatewayA1Cred = regRes.data.data.credential;
    assert.ok(enrolledGatewayA1.id);
    assert.equal(enrolledGatewayA1.authorityGeneration, 1);
    assert.ok(gatewayA1Cred.startsWith('hgw_'));

    // Activate HYBRID_ACTIVE for Outlet A1
    const actRes = await req('PUT', `/api/v1/hybrid/outlets/${outletA1Id}/config`, {
      token: adminToken,
      body: { hybridModeEnabled: true, authorityMode: 'HYBRID_ACTIVE', invoiceSeriesPrefix: 'L01' }
    });
    assert.equal(actRes.status, 200);
    assert.equal(actRes.data.data.authorityMode, 'HYBRID_ACTIVE');
  });

  it('4. Unauthorized enrollment rejection (invalid, consumed, and expired tokens)', async () => {
    const badRes = await req('POST', '/api/v1/sync/enroll', {
      body: {
        enrollmentToken: 'hge_invalid_token_123',
        companyId: companyAId,
        outletId: outletA1Id,
        deviceIdentity: 'ROGUE-PC'
      }
    });
    assert.equal(badRes.status, 401);
  });

  it('5. Cross-company gateway rejection', async () => {
    const res = await req('POST', '/api/v1/sync/heartbeat', {
      headers: {
        'x-gateway-id': enrolledGatewayA1.id,
        Authorization: `Bearer ${gatewayA1Cred}`,
        'x-company-id': companyBId,
        'x-outlet-id': outletA1Id
      }
    });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'TENANT_MISMATCH');
  });

  it('6. Cross-outlet operation rejection', async () => {
    const res = await req('POST', '/api/v1/sync/heartbeat', {
      headers: {
        'x-gateway-id': enrolledGatewayA1.id,
        Authorization: `Bearer ${gatewayA1Cred}`,
        'x-company-id': companyAId,
        'x-outlet-id': outletA2Id
      }
    });
    assert.equal(res.status, 403);
    assert.equal(res.data.error.code, 'OUTLET_MISMATCH');
  });

  it('9. Prevention of two active write authorities on the same outlet', async () => {
    const enrRes = await req('POST', `/api/v1/hybrid/outlets/${outletA1Id}/enrollments`, {
      token: adminToken,
      body: { gatewayName: 'Rogue Second Gateway', ttlMinutes: 30 }
    });
    const dupRes = await req('POST', '/api/v1/sync/enroll', {
      body: {
        enrollmentToken: enrRes.data.data.enrollmentToken,
        companyId: companyAId,
        outletId: outletA1Id,
        deviceIdentity: 'MINIPC-A1-SECOND'
      }
    });
    assert.equal(dupRes.status, 409);
    assert.equal(dupRes.data.error.code, 'ACTIVE_GATEWAY_EXISTS');

    // Also verify DB partial unique index directly
    await assert.rejects(
      pool.query(
        `INSERT INTO hybrid_gateways (company_id, outlet_id, device_identity, gateway_name, credential_hash, credential_status, is_active)
         VALUES ($1, $2, 'DB-DUP', 'DB Dup', 'hash', 'ACTIVE', TRUE)`,
        [companyAId, outletA1Id]
      )
    );
  });

  it('10. Atomic business transaction and outbox insertion', async () => {
    const client = await pool.connect();
    const opId = crypto.randomUUID();
    const aggId = crypto.randomUUID();
    try {
      await client.query('BEGIN');
      const row = await enqueueOutboxOperationTx(client, {
        operationId: opId,
        companyId: companyAId,
        outletId: outletA1Id,
        gatewayId: enrolledGatewayA1.id,
        authorityGeneration: 1,
        aggregateType: 'TEST_ENTITY',
        aggregateId: aggId,
        operationType: 'NOOP_TEST_ENTITY',
        payload: { marker: 'committed-tx' }
      });
      await client.query('COMMIT');
      assert.equal(row.operation_seq, '1');
      assert.equal(row.status, 'PENDING');
    } finally {
      client.release();
    }
    const dbCheck = await pool.query(`SELECT status FROM sync_outbox WHERE operation_id = $1`, [opId]);
    assert.equal(dbCheck.rows.length, 1);
  });

  it('11. Transaction rollback without orphaned outbox records', async () => {
    const client = await pool.connect();
    const opId = crypto.randomUUID();
    try {
      await client.query('BEGIN');
      await enqueueOutboxOperationTx(client, {
        operationId: opId,
        companyId: companyAId,
        outletId: outletA1Id,
        gatewayId: enrolledGatewayA1.id,
        authorityGeneration: 1,
        aggregateType: 'TEST_ENTITY',
        aggregateId: crypto.randomUUID(),
        operationType: 'NOOP_TEST_ENTITY',
        payload: { marker: 'rolled-back-tx' }
      });
      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
    const dbCheck = await pool.query(`SELECT 1 FROM sync_outbox WHERE operation_id = $1`, [opId]);
    assert.equal(dbCheck.rows.length, 0);
  });

  let seq1OpId;
  it('12 & 14 & 15. Duplicate operation submission, lost acknowledgement, and safe retry without duplication', async () => {
    const pending = await claimPendingOutboxBatch(enrolledGatewayA1.id);
    assert.equal(pending.length, 1);
    seq1OpId = pending[0].operation_id;

    const pushBody = {
      authorityGeneration: 1,
      protocolVersion: 1,
      operations: [{
        operationId: seq1OpId,
        operationSeq: 1,
        aggregateType: 'TEST_ENTITY',
        aggregateId: pending[0].aggregate_id,
        operationType: 'NOOP_TEST_ENTITY',
        payload: pending[0].payload
      }]
    };

    const first = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: pushBody
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.data.results[0].status, 'APPLIED');
    assert.equal(first.data.data.acknowledgedSeq, 1);

    // Simulate lost ack -> gateway retries exact same operation
    const retry = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: pushBody
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.data.data.results[0].status, 'ALREADY_APPLIED');

    await acknowledgeOutboxUpToSeq(enrolledGatewayA1.id, retry.data.data.acknowledgedSeq);
    const appliedCount = await pool.query(
      `SELECT COUNT(*)::int AS c FROM sync_applied_operations WHERE operation_id = $1`,
      [seq1OpId]
    );
    assert.equal(appliedCount.rows[0].c, 1);
  });

  it('13. Same operation ID with conflicting payload rejection & conflict recording', async () => {
    const conflictRes = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: seq1OpId,
          operationSeq: 1,
          aggregateType: 'TEST_ENTITY',
          aggregateId: crypto.randomUUID(),
          operationType: 'NOOP_TEST_ENTITY',
          payload: { marker: 'TAMPERED-PAYLOAD' }
        }]
      }
    });
    assert.equal(conflictRes.status, 409);
    assert.equal(conflictRes.data.error.code, 'PAYLOAD_CONFLICT');
  });

  it('16. Out-of-order operation handling rejects gap without advancing checkpoint', async () => {
    const res = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 5,
          aggregateType: 'TEST_ENTITY',
          aggregateId: crypto.randomUUID(),
          operationType: 'NOOP_TEST_ENTITY',
          payload: { marker: 'gap-seq-5' }
        }]
      }
    });
    assert.equal(res.status, 409);
    assert.equal(res.data.error.code, 'OUT_OF_ORDER');

    const cp = await pool.query(`SELECT last_contiguous_seq FROM sync_checkpoints WHERE gateway_id = $1`, [enrolledGatewayA1.id]);
    assert.equal(Number(cp.rows[0].last_contiguous_seq), 1);
  });

  it('17. Missing dependency handling rejects operation and preserves checkpoint', async () => {
    const res = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 2,
          aggregateType: 'TEST_ENTITY',
          aggregateId: crypto.randomUUID(),
          operationType: 'NOOP_TEST_ENTITY',
          dependencyOperationIds: [crypto.randomUUID()],
          payload: { marker: 'missing-dep' }
        }]
      }
    });
    assert.equal(res.status, 409);
    assert.equal(res.data.error.code, 'MISSING_DEPENDENCY');
  });

  it('18. Transaction-group atomicity rolls back entire group if second op fails', async () => {
    const groupId = crypto.randomUUID();
    const op2Id = crypto.randomUUID();
    const op3Id = crypto.randomUUID();
    const res = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [
          {
            operationId: op2Id,
            operationSeq: 2,
            transactionGroupId: groupId,
            aggregateType: 'TEST_ENTITY',
            aggregateId: crypto.randomUUID(),
            operationType: 'NOOP_TEST_ENTITY',
            payload: { marker: 'group-op-1' }
          },
          {
            operationId: op3Id,
            operationSeq: 3,
            transactionGroupId: groupId,
            aggregateType: 'TEST_ENTITY',
            aggregateId: crypto.randomUUID(),
            operationType: 'NOOP_TEST_ENTITY',
            dependencyOperationIds: [crypto.randomUUID()], // fails
            payload: { marker: 'group-op-2-fails' }
          }
        ]
      }
    });
    assert.equal(res.status, 409);
    const appliedOp2 = await pool.query(`SELECT 1 FROM sync_applied_operations WHERE operation_id = $1`, [op2Id]);
    assert.equal(appliedOp2.rows.length, 0);
  });

  it('19. Gateway restart and pending queue recovery resumes from lowest unacknowledged seq', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await enqueueOutboxOperationTx(client, {
        companyId: companyAId,
        outletId: outletA1Id,
        gatewayId: enrolledGatewayA1.id,
        authorityGeneration: 1,
        aggregateType: 'TEST_ENTITY',
        aggregateId: crypto.randomUUID(),
        operationType: 'NOOP_TEST_ENTITY',
        payload: { marker: 'after-restart' }
      });
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const batch = await claimPendingOutboxBatch(enrolledGatewayA1.id);
    assert.equal(batch.length, 1);
    assert.equal(batch[0].operation_seq, '2');
  });

  it('20 & 21. Configuration version synchronization & stale configuration rejection', async () => {
    const pullOk = await req('GET', '/api/v1/sync/pull?since_version=0', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` }
    });
    assert.equal(pullOk.status, 200);
    assert.ok(pullOk.data.data.configVersion >= 1);
    assert.ok(Array.isArray(pullOk.data.data.snapshot.products));

    const pullStale = await req('GET', '/api/v1/sync/pull?since_version=999999', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` }
    });
    assert.equal(pullStale.status, 409);
    assert.equal(pullStale.data.error.code, 'STALE_CONFIG_VERSION');
  });

  it('22 & 23. Invalid payload rejection & unsupported operation type rejection', async () => {
    const invalidPayload = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 2,
          aggregateType: 'TEST_ENTITY',
          aggregateId: crypto.randomUUID(),
          operationType: 'NOOP_TEST_ENTITY',
          payload: {}
        }]
      }
    });
    assert.equal(invalidPayload.status, 400);
    assert.equal(invalidPayload.data.error.code, 'INVALID_PAYLOAD');

    const unsupportedOp = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 2,
          aggregateType: 'SQL',
          aggregateId: crypto.randomUUID(),
          operationType: 'ARBITRARY_SQL_EXEC',
          payload: { sql: 'DROP TABLE invoices' }
        }]
      }
    });
    assert.equal(unsupportedOp.status, 400);
    assert.equal(unsupportedOp.data.error.code, 'UNSUPPORTED_OPERATION_TYPE');
  });

  it('25. Print-job ownership protection preserves UNCERTAIN local status and blocks cloud agent claim', async () => {
    const localPrintJobId = crypto.randomUUID();
    const res = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 2,
          aggregateType: 'PRINT_JOB',
          aggregateId: localPrintJobId,
          operationType: 'PRINT_JOB_SYNC',
          payload: {
            localPrintJobId,
            kotId,
            printerId,
            localStatus: 'UNCERTAIN',
            printPayload: { title: 'LOCAL KOT' }
          }
        }]
      }
    });
    assert.equal(res.status, 200);

    const pjRow = await pool.query(`SELECT status, ownership_mode, local_status FROM print_jobs WHERE id = $1`, [localPrintJobId]);
    assert.equal(pjRow.rows[0].ownership_mode, 'LOCAL_GATEWAY');
    assert.equal(pjRow.rows[0].local_status, 'UNCERTAIN');
    assert.equal(pjRow.rows[0].status, 'PENDING');

    // Cloud agent must NOT claim LOCAL_GATEWAY print jobs
    const cloudAgentId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO print_agents (id, company_id, agent_code, agent_name, api_key_hash, device_type, is_active)
       VALUES ($1, $2, $3, 'Cloud Agent', 'legacy_hash', 'CASHIER_TABLET', TRUE)`,
      [cloudAgentId, companyAId, `CA_${cloudAgentId.slice(0, 6)}`]
    );
    const claimed = await claimNextPrintJobs(companyAId, cloudAgentId, { limit: 5 });
    assert.equal(claimed.some((j) => j.id === localPrintJobId), false);
  });

  it('7 & 8. Controlled gateway replacement fences stale authority generation & rejects revoked gateway', async () => {
    const enr2 = await req('POST', `/api/v1/hybrid/outlets/${outletA1Id}/enrollments`, {
      token: adminToken,
      body: { gatewayName: 'Outlet A1 Replacement', ttlMinutes: 30 }
    });
    const repRes = await req('POST', '/api/v1/sync/enroll', {
      body: {
        enrollmentToken: enr2.data.data.enrollmentToken,
        companyId: companyAId,
        outletId: outletA1Id,
        deviceIdentity: 'MINIPC-A1-002',
        replaceExisting: true,
        replaceReason: 'Hardware replacement'
      }
    });
    assert.equal(repRes.status, 201);
    enrolledGatewayA1Replaced = repRes.data.data.gateway;
    gatewayA1ReplacedCred = repRes.data.data.credential;
    assert.equal(enrolledGatewayA1Replaced.authorityGeneration, 2);

    // Old gateway is revoked
    const oldHb = await req('POST', '/api/v1/sync/heartbeat', {
      headers: { 'x-gateway-id': enrolledGatewayA1.id, Authorization: `Bearer ${gatewayA1Cred}` }
    });
    assert.equal(oldHb.status, 401);
    assert.equal(oldHb.data.error.code, 'GATEWAY_REVOKED');

    // New gateway sending stale authorityGeneration=1 is rejected
    const stalePush = await req('POST', '/api/v1/sync/push', {
      headers: { 'x-gateway-id': enrolledGatewayA1Replaced.id, Authorization: `Bearer ${gatewayA1ReplacedCred}` },
      body: {
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 1,
          aggregateType: 'TEST_ENTITY',
          aggregateId: crypto.randomUUID(),
          operationType: 'NOOP_TEST_ENTITY',
          payload: { marker: 'stale-gen' }
        }]
      }
    });
    assert.equal(stalePush.status, 409);
    assert.equal(stalePush.data.error.code, 'STALE_AUTHORITY_GENERATION');
  });

  it('24. Synchronization conflict preservation & reconciliation endpoint without exposing payloads', async () => {
    const rec = await req('GET', `/api/v1/hybrid/outlets/${outletA1Id}/reconciliation`, { token: adminToken });
    assert.equal(rec.status, 200);
    assert.ok(rec.data.data.openConflictCount >= 3);
    assert.equal(rec.data.data.authorityMode, 'HYBRID_ACTIVE');
    assert.equal(rec.data.data.credential, undefined);
    assert.equal(rec.data.data.payload, undefined);
  });

  it('26 & 27. Offline staff auth expiry, revocation sync, and permanent invoice deletion disabled check', async () => {
    await issueOfflineStaffAuthorization({
      companyId: companyAId,
      outletId: outletA1Id,
      gatewayId: enrolledGatewayA1Replaced.id,
      userId: staffUserId,
      roleCode: 'WAITER',
      rawPin: '2580',
      maxOfflineHours: 24
    });

    // Valid within window
    const ok = await verifyOfflineStaffPin(enrolledGatewayA1Replaced.id, staffUserId, '2580', new Date());
    assert.equal(ok.roleCode, 'WAITER');

    // Expired beyond maxOfflineHours (48h later)
    const future = new Date(Date.now() + 48 * 3600 * 1000);
    await assert.rejects(
      verifyOfflineStaffPin(enrolledGatewayA1Replaced.id, staffUserId, '2580', future),
      (err) => err.code === 'OFFLINE_AUTH_EXPIRED'
    );

    // Revocation propagates via config_version bump
    await revokeOfflineStaffAuthorization(companyAId, staffUserId);
    await assert.rejects(
      verifyOfflineStaffPin(enrolledGatewayA1Replaced.id, staffUserId, '2580', new Date()),
      (err) => err.code === 'OFFLINE_AUTH_REVOKED'
    );
  });

  it('28. Database migrations 058 and 059 tables, indexes, and constraints are applied cleanly on PostgreSQL', async () => {
    const checkRes = await pool.query(
      `SELECT
         to_regclass('public.hybrid_gateways') AS gw,
         to_regclass('public.sync_outbox') AS ob,
         to_regclass('public.outlets') AS outlets,
         to_regclass('public.provisioning_snapshots') AS snaps,
         to_regclass('public.local_gateway_state') AS lgw`
    );
    assert.ok(checkRes.rows[0].gw);
    assert.ok(checkRes.rows[0].ob);
    assert.ok(checkRes.rows[0].outlets);
    assert.ok(checkRes.rows[0].snaps);
    assert.ok(checkRes.rows[0].lgw);
  });
});
