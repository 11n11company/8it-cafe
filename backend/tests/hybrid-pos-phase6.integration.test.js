const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const { config } = require('../src/config/env');
const { createApp } = require('../src/app');
const { createLocalGatewayApp } = require('../src/gateway/local-gateway.server');
const { GatewaySyncWorker } = require('../src/gateway/sync-worker');
const { signAccessToken } = require('../src/utils/jwt');
const {
  createEnrollmentToken,
  enrollGateway,
  configureOutletHybridMode,
  activateOutletHybridMode,
  issueOfflineStaffAuthorization,
  verifyOfflineStaffPin
} = require('../src/services/hybrid-gateway.service');
const { processSyncPush, enqueueOutboxOperationTx } = require('../src/services/hybrid-sync.service');

const TEST_CLOUD_DB = process.env.HYBRID_CLOUD_DB || process.env.DB_NAME || 'cafe_cloud_pos_test';
const TEST_LOCAL_DB = process.env.HYBRID_LOCAL_DB || process.env.LOCAL_DB_NAME || 'cafe_local_gateway_test';

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

describe('Phase 6 — Hybrid POS Sync Integrity, Attachment Recovery, Concurrency & Outage Readiness', () => {
  let cloudPool;
  let localPool;
  let cloudServer;
  let cloudBaseUrl;
  let localServer;
  let localBaseUrl;
  let cloudOnline = true;

  let companyId;
  let otherCompanyId;
  let outletId;
  let gatewayId;
  let gatewayCredential;
  let adminId;
  let cashierId;
  let waiterId;
  let adminToken;
  let cashierToken;
  let waiterToken;
  let otherToken;
  let locationId;
  let inventoryItemId;
  let unitId;
  let expenseCategoryId;
  let printerId;

  before(async () => {
    process.env.NODE_ENV = 'test';
    const { connectionString: _omitConn, ...baseDb } = config.db;
    cloudPool = new Pool({ ...baseDb, database: TEST_CLOUD_DB });
    localPool = new Pool({ ...baseDb, database: TEST_LOCAL_DB });

    companyId = crypto.randomUUID();
    otherCompanyId = crypto.randomUUID();
    outletId = crypto.randomUUID();
    adminId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    waiterId = crypto.randomUUID();

    for (const [cid, name] of [[companyId, '8it Cafe P6'], [otherCompanyId, 'Other Tenant P6']]) {
      await cloudPool.query(
        `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
         VALUES ($1, $2, $2, $3, '29', 'Karnataka', '9999999960', '1 MG Rd', 'Bengaluru', '560001', TRUE)`,
        [cid, name, `29P6${cid.slice(0, 7).toUpperCase()}1Z5`]
      );
      await localPool.query(
        `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
         VALUES ($1, $2, $2, $3, '29', 'Karnataka', '9999999960', '1 MG Rd', 'Bengaluru', '560001', TRUE)`,
        [cid, name, `29P6${cid.slice(0, 7).toUpperCase()}1Z5`]
      );
    }

    for (const p of [cloudPool, localPool]) {
      await p.query(
        `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
         VALUES ($1, $2, 'MAIN', 'Main Outlet', TRUE, TRUE)`,
        [outletId, companyId]
      );
      const aRole = (await p.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
      const cRole = (await p.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
      const wRole = (await p.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
      await p.query(
        `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
         VALUES
           ($1, $2, $3, 'admin_p6', '$2b$10$dummy', 'Admin P6', TRUE, 1),
           ($4, $2, $5, 'cashier_p6', '$2b$10$dummy', 'Cashier P6', TRUE, 1),
           ($6, $2, $7, 'waiter_p6', '$2b$10$dummy', 'Waiter P6', TRUE, 1)`,
        [adminId, companyId, aRole, cashierId, cRole, waiterId, wRole]
      );
    }

    adminToken = signAccessToken({ sub: adminId, username: 'admin_p6', role: 'ADMIN', companyId, tokenVersion: 1 });
    cashierToken = signAccessToken({ sub: cashierId, username: 'cashier_p6', role: 'CASHIER', companyId, tokenVersion: 1 });
    waiterToken = signAccessToken({ sub: waiterId, username: 'waiter_p6', role: 'WAITER', companyId, tokenVersion: 1 });
    otherToken = signAccessToken({ sub: crypto.randomUUID(), username: 'other_p6', role: 'ADMIN', companyId: otherCompanyId, tokenVersion: 1 });

    // Setup inventory item, location, expense category, printer in BOTH DBs
    locationId = crypto.randomUUID();
    inventoryItemId = crypto.randomUUID();
    unitId = crypto.randomUUID();
    expenseCategoryId = crypto.randomUUID();
    printerId = crypto.randomUUID();

    for (const p of [cloudPool, localPool]) {
      await p.query(
        `INSERT INTO units_of_measurement (id, company_id, code, name, conversion_factor, is_active)
         VALUES ($1, $2, 'ML', 'Millilitre', 1.000000, TRUE)`,
        [unitId, companyId]
      );
      await p.query(
        `INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active)
         VALUES ($1, $2, $3, 'KITCHEN', 'Kitchen Store', TRUE, TRUE)`,
        [locationId, companyId, outletId]
      );
      await p.query(
        `INSERT INTO inventory_items (id, company_id, uom_id, sku, name, item_type, current_cost, minimum_stock, is_active)
         VALUES ($1, $2, $3, 'SKU-P6-MILK', 'Milk P6', 'INGREDIENT', 0.06, 500, TRUE)`,
        [inventoryItemId, companyId, unitId]
      );
      await p.query(
        `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
         VALUES ($1, $2, $3, 10000, 0, 0.06)`,
        [companyId, inventoryItemId, locationId]
      );
      await p.query(
        `INSERT INTO expense_categories (id, company_id, code, name, expense_class, is_active)
         VALUES ($1, $2, 'DAIRY', 'Dairy Supplies', 'OPERATING', TRUE)`,
        [expenseCategoryId, companyId]
      );
      await p.query(
        `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, is_active)
         VALUES ($1, $2, 'KIT-P6', 'Kitchen P6', 'KITCHEN_KOT', 'TCP_IP', '192.168.1.99', 9100, TRUE)`,
        [printerId, companyId]
      );
    }

    // Enroll and activate hybrid gateway
    const { enrollmentToken } = await createEnrollmentToken(
      companyId,
      outletId,
      { gatewayName: 'Phase 6 Gateway' },
      adminId,
      cloudPool
    );
    const enrolled = await enrollGateway({
      enrollmentToken,
      companyId,
      outletId,
      deviceIdentity: 'GW-P6-01',
      gatewayName: 'Phase 6 Gateway'
    }, cloudPool);
    gatewayId = enrolled.gateway.id;
    gatewayCredential = enrolled.credential;

    await cloudPool.query(`UPDATE hybrid_gateways SET last_heartbeat_at = clock_timestamp() WHERE id = $1`, [gatewayId]);
    await cloudPool.query(
      `INSERT INTO provisioning_snapshots (company_id, outlet_id, gateway_id, config_version, schema_version, snapshot_sha256, status, completed_at)
       VALUES ($1, $2, $3, 1, '060', $4, 'COMPLETED', clock_timestamp())`,
      [companyId, outletId, gatewayId, crypto.createHash('sha256').update(gatewayId).digest('hex')]
    );
    await activateOutletHybridMode(companyId, outletId, adminId, cloudPool);

    await localPool.query(
      `INSERT INTO hybrid_gateways (id, company_id, outlet_id, device_identity, gateway_name, credential_hash, credential_status, authority_generation, is_active)
       VALUES ($1, $2, $3, 'GW-P6-01', 'Phase 6 Gateway', 'LOCAL', 'ACTIVE', 1, TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [gatewayId, companyId, outletId]
    );
    await localPool.query(
      `INSERT INTO outlet_hybrid_configs (company_id, outlet_id, hybrid_mode_enabled, authority_mode, active_gateway_id, active_authority_generation, config_version)
       VALUES ($1, $2, TRUE, 'HYBRID_ACTIVE', $3, 1, 1)
       ON CONFLICT (company_id, outlet_id) DO UPDATE SET authority_mode = 'HYBRID_ACTIVE', hybrid_mode_enabled = TRUE, active_gateway_id = $3`,
      [companyId, outletId, gatewayId]
    );

    const cloudApp = createApp({ dbPool: cloudPool });
    const startedCloud = await startServer(cloudApp);
    cloudServer = startedCloud.server;
    cloudBaseUrl = startedCloud.baseUrl;

    await localPool.query(
      `INSERT INTO local_gateway_state (id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url, authority_generation, last_config_version)
       VALUES (1, $1, $2, $3, 'Phase 6 Gateway', $4, 1, 1)
       ON CONFLICT (id) DO UPDATE SET gateway_id = EXCLUDED.gateway_id, company_id = EXCLUDED.company_id, outlet_id = EXCLUDED.outlet_id, cloud_base_url = EXCLUDED.cloud_base_url`,
      [gatewayId, companyId, outletId, cloudBaseUrl]
    );

    const { app: lApp } = createLocalGatewayApp({ dbPool: localPool });
    const startedLocal = await startServer(lApp);
    localServer = startedLocal.server;
    localBaseUrl = startedLocal.baseUrl;
  });

  after(async () => {
    if (localServer) await new Promise((r) => localServer.close(r));
    if (cloudServer) await new Promise((r) => cloudServer.close(r));
    await localPool.query(`DELETE FROM local_gateway_state`).catch(() => {});
    await localPool.query(`DELETE FROM expense_attachment_sync_queue WHERE company_id = $1`, [companyId]).catch(() => {});
    await localPool.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [companyId, otherCompanyId]).catch(() => {});
    await cloudPool.query(`DELETE FROM companies WHERE id IN ($1, $2)`, [companyId, otherCompanyId]).catch(() => {});
    await localPool.end();
    await cloudPool.end();
  });

  it('1. Prevents double stock deduction even if same movement arrives via STOCK_MOVEMENT_SYNC and INVOICE_BUNDLE_SYNC', async () => {
    const gwAuth = { id: gatewayId, companyId, outletId, authorityGeneration: 1 };
    const mvId = crypto.randomUUID();
    const invId = crypto.randomUUID();
    const itemId = crypto.randomUUID();

    // Ensure sync_checkpoints starts cleanly for this test
    const cpRes = await cloudPool.query(`SELECT last_contiguous_seq FROM sync_checkpoints WHERE gateway_id = $1`, [gatewayId]);
    let seq = Number(cpRes.rows[0]?.last_contiguous_seq || 0) + 1;

    const movement = {
      id: mvId,
      inventory_item_id: inventoryItemId,
      location_id: locationId,
      movement_type: 'SALE',
      quantity: -250,
      balance_after: 9750,
      unit_cost: 0.06,
      total_cost: 15,
      source_type: 'INVOICE',
      source_id: invId
    };

    // Deliver via INVOICE_BUNDLE_SYNC first
    await processSyncPush({
      gateway: gwAuth,
      authorityGeneration: 1,
      operations: [{
        operationId: crypto.randomUUID(),
        operationSeq: seq++,
        aggregateType: 'INVOICE',
        aggregateId: invId,
        operationType: 'INVOICE_BUNDLE_SYNC',
        payload: {
          invoice: {
            id: invId,
            invoice_number: `INV-P6-${seq}`,
            financial_year: '2026-27',
            cashier_id: cashierId,
            company_legal_name_snapshot: '8it Cafe P6',
            company_gstin_snapshot: '29AAAAA0000A1Z5',
            company_address_snapshot: '1 MG Rd, Bengaluru',
            cashier_name_snapshot: 'Cashier P6',
            subtotal_gross: 100,
            total_taxable_amount: 100,
            grand_total: 105,
            payment_status: 'PAID'
          },
          items: [],
          payments: [{ id: crypto.randomUUID(), payment_method: 'CASH', amount: 105, tendered_amount: 105 }],
          stockMovements: [movement]
        }
      }]
    }, cloudPool);

    // Deliver SAME movement again via STOCK_MOVEMENT_SYNC
    await processSyncPush({
      gateway: gwAuth,
      authorityGeneration: 1,
      operations: [{
        operationId: crypto.randomUUID(),
        operationSeq: seq++,
        aggregateType: 'STOCK_MOVEMENT',
        aggregateId: mvId,
        operationType: 'STOCK_MOVEMENT_SYNC',
        payload: { movement }
      }]
    }, cloudPool);

    const balRes = await cloudPool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3`,
      [companyId, inventoryItemId, locationId]
    );
    assert.equal(Number(balRes.rows[0].quantity_on_hand), 9750, 'Stock must be deducted exactly once (10000 - 250 = 9750)');
  });

  it('2. Rejects missing location_id / recipe_id / KOT dependencies with 409 MISSING_DEPENDENCY instead of silent fallback', async () => {
    const gwAuth = { id: gatewayId, companyId, outletId, authorityGeneration: 1 };
    const cpRes = await cloudPool.query(`SELECT last_contiguous_seq FROM sync_checkpoints WHERE gateway_id = $1`, [gatewayId]);
    const nextSeq = Number(cpRes.rows[0]?.last_contiguous_seq || 0) + 1;

    await assert.rejects(
      () => processSyncPush({
        gateway: gwAuth,
        authorityGeneration: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: nextSeq,
          aggregateType: 'INVOICE',
          aggregateId: crypto.randomUUID(),
          operationType: 'INVOICE_BUNDLE_SYNC',
          payload: {
            invoice: {
              id: crypto.randomUUID(),
              invoice_number: `INV-P6-BAD-${nextSeq}`,
              financial_year: '2026-27',
              cashier_id: cashierId,
              company_legal_name_snapshot: '8it Cafe P6',
              company_gstin_snapshot: '29AAAAA0000A1Z5',
              company_address_snapshot: '1 MG Rd, Bengaluru',
              cashier_name_snapshot: 'Cashier P6',
              subtotal_gross: 50,
              total_taxable_amount: 50,
              grand_total: 50,
              payment_status: 'PAID'
            },
            items: [],
            payments: [],
            cogsSnapshots: [{
              id: crypto.randomUUID(),
              invoice_item_id: crypto.randomUUID(),
              location_id: crypto.randomUUID(), // missing in cloud
              quantity_sold: 1,
              total_cogs: 10
            }]
          }
        }]
      }, cloudPool),
      (err) => err.code === 'MISSING_DEPENDENCY' && err.statusCode === 409
    );

    await assert.rejects(
      () => processSyncPush({
        gateway: gwAuth,
        authorityGeneration: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: nextSeq,
          aggregateType: 'PRINT_JOB',
          aggregateId: crypto.randomUUID(),
          operationType: 'PRINT_JOB_SYNC',
          payload: {
            localPrintJobId: crypto.randomUUID(),
            kotId: crypto.randomUUID(), // missing in cloud
            printerId,
            localStatus: 'COMPLETED'
          }
        }]
      }, cloudPool),
      (err) => err.code === 'MISSING_DEPENDENCY' && err.statusCode === 409
    );
  });

  it('3. Private expense attachment offline capture -> gateway restart -> cloud upload with SHA-256 verification -> tenant-isolated download', async () => {
    const expId = crypto.randomUUID();
    const expNum = `EXP-P6-${Date.now()}`;
    const receiptBytes = Buffer.from('%PDF-1.4\n%8it-Cafe-Phase6-Receipt-Binary\n', 'utf8');
    const expectedSha = crypto.createHash('sha256').update(receiptBytes).digest('hex');

    // Insert local expense & enqueue EXPENSE_BUNDLE_SYNC
    await localPool.query(
      `INSERT INTO expenses (
         id, company_id, location_id, expense_number, category_id, category_name_snapshot,
         expense_class_snapshot, description, amount, paid_amount, incurred_date,
         approval_status, payment_status, attachment_sync_status, recorded_by
       ) VALUES ($1, $2, $3, $4, $5, 'Dairy Supplies', 'OPERATING', 'Offline Milk Receipt', 450, 450, CURRENT_DATE, 'APPROVED', 'PAID', 'PENDING_UPLOAD', $6)`,
      [expId, companyId, locationId, expNum, expenseCategoryId, cashierId]
    );

    const localDir = path.resolve(__dirname, '../uploads/expense-attachments', companyId);
    fs.mkdirSync(localDir, { recursive: true });
    const objectKey = `${expId}-receipt.pdf`;
    const localFilePath = path.join(localDir, objectKey);
    fs.writeFileSync(localFilePath, receiptBytes);

    await localPool.query(
      `UPDATE expenses SET attachment_key = $1, attachment_name = 'receipt.pdf' WHERE id = $2`,
      [objectKey, expId]
    );
    await localPool.query(
      `INSERT INTO expense_attachment_sync_queue (
         company_id, outlet_id, gateway_id, expense_id, local_file_path,
         mime_type, file_size_bytes, file_sha256, cloud_object_key, upload_status
       ) VALUES ($1, $2, $3, $4, $5, 'application/pdf', $6, $7, $8, 'PENDING')`,
      [companyId, outletId, gatewayId, expId, localFilePath, receiptBytes.length, expectedSha, objectKey]
    );

    const expRow = (await localPool.query(`SELECT * FROM expenses WHERE id = $1`, [expId])).rows[0];
    const lClient = await localPool.connect();
    try {
      await lClient.query('BEGIN');
      await enqueueOutboxOperationTx(lClient, {
        gatewayId,
        companyId,
        outletId,
        authorityGeneration: 1,
        aggregateType: 'EXPENSE',
        aggregateId: expId,
        operationType: 'EXPENSE_BUNDLE_SYNC',
        payload: { expense: expRow, payments: [], drawerMovements: [] }
      });
      await lClient.query('COMMIT');
    } finally {
      lClient.release();
    }

    // Simulate gateway restart + reconnect via fresh GatewaySyncWorker
    const worker = new GatewaySyncWorker({
      dbPool: localPool,
      cloudBaseUrl,
      gatewayId,
      gatewayCredential,
      fetchImpl: (url, opts) => {
        if (!cloudOnline) return Promise.reject(new Error('WAN_OFFLINE'));
        return fetch(url, opts);
      }
    });

    // First cycle while offline -> stays PENDING
    cloudOnline = false;
    await worker.runOnce();
    const stillPending = await localPool.query(`SELECT upload_status FROM expense_attachment_sync_queue WHERE expense_id = $1`, [expId]);
    assert.equal(stillPending.rows[0].upload_status, 'PENDING');

    // Restore internet -> syncs expense AND uploads verified attachment
    cloudOnline = true;
    await worker.runOnce();

    const cloudExp = await cloudPool.query(`SELECT attachment_sync_status, attachment_key FROM expenses WHERE id = $1`, [expId]);
    assert.equal(cloudExp.rows[0].attachment_sync_status, 'UPLOADED');
    assert.equal(cloudExp.rows[0].attachment_key, objectKey);

    const localQueue = await localPool.query(`SELECT upload_status FROM expense_attachment_sync_queue WHERE expense_id = $1`, [expId]);
    assert.equal(localQueue.rows[0].upload_status, 'UPLOADED');

    // Authorized download on cloud succeeds; unauthorized tenant rejected
    const okDl = await fetch(`${cloudBaseUrl}/api/v1/expenses/${expId}/attachment`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(okDl.status, 200);
    const dlBuf = Buffer.from(await okDl.arrayBuffer());
    assert.equal(crypto.createHash('sha256').update(dlBuf).digest('hex'), expectedSha);

    const unauthDl = await fetch(`${cloudBaseUrl}/api/v1/expenses/${expId}/attachment`, {
      headers: { Authorization: `Bearer ${otherToken}` }
    });
    assert.ok(unauthDl.status === 401 || unauthDl.status === 403 || unauthDl.status === 404);
  });

  it('4. Enforces offline PIN expiry, split-brain cloud write blocking, and measures sync throughput', async () => {
    // Provision expired offline PIN -> must reject
    await issueOfflineStaffAuthorization({
      gatewayId,
      companyId,
      outletId,
      userId: waiterId,
      roleCode: 'WAITER',
      rawPin: '4321',
      maxOfflineHours: 1
    }, localPool);
    await localPool.query(
      `UPDATE offline_staff_authorizations SET max_offline_until = clock_timestamp() - interval '1 minute' WHERE gateway_id = $1 AND user_id = $2`,
      [gatewayId, waiterId]
    );

    await assert.rejects(
      () => verifyOfflineStaffPin(gatewayId, waiterId, '4321', new Date(), localPool),
      (err) => err.code === 'OFFLINE_AUTH_EXPIRED'
    );

    // Cloud rejects operational write on HYBRID_ACTIVE outlet (split-brain protection)
    const cloudWriteRes = await fetch(`${cloudBaseUrl}/api/v1/billing/shifts/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
      body: JSON.stringify({ openingFloat: 500 })
    });
    assert.equal(cloudWriteRes.status, 409);

    // Measure 50-op sync throughput & Node RSS
    const memMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
    const t0 = Date.now();
    const cpRes = await cloudPool.query(`SELECT last_contiguous_seq FROM sync_checkpoints WHERE gateway_id = $1`, [gatewayId]);
    let seq = Number(cpRes.rows[0]?.last_contiguous_seq || 0) + 1;
    const ops = [];
    for (let i = 0; i < 50; i++) {
      ops.push({
        operationId: crypto.randomUUID(),
        operationSeq: seq++,
        aggregateType: 'NOOP_TEST',
        aggregateId: crypto.randomUUID(),
        operationType: 'NOOP_TEST_ENTITY',
        payload: { marker: `p6-perf-${i}` }
      });
    }
    const pushRes = await processSyncPush({
      gateway: { id: gatewayId, companyId, outletId, authorityGeneration: 1 },
      authorityGeneration: 1,
      operations: ops
    }, cloudPool);
    const elapsedMs = Date.now() - t0;
    assert.equal(pushRes.acknowledgedSeq, seq - 1);
    console.log(`[PHASE 6 PERF] 50-op sync batch: ${elapsedMs}ms | Node RSS: ${memMb} MB`);
  });

  it('5. Blocks gateway enrollment, activation, and sync push when ENABLE_HYBRID_ACTIVATION=false', async () => {
    const prev = process.env.ENABLE_HYBRID_ACTIVATION;
    process.env.ENABLE_HYBRID_ACTIVATION = 'false';
    try {
      const enrRes = await fetch(`${cloudBaseUrl}/api/v1/hybrid/outlets/${outletId}/enrollments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ gatewayName: 'Blocked GW' })
      });
      assert.equal(enrRes.status, 403);
      const enrJson = await enrRes.json();
      assert.equal(enrJson.error.code, 'HYBRID_ACTIVATION_DISABLED');

      const actRes = await fetch(`${cloudBaseUrl}/api/v1/hybrid/outlets/${outletId}/activate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }
      });
      assert.equal(actRes.status, 403);

      const pushRes = await fetch(`${cloudBaseUrl}/api/v1/sync/push`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-gateway-id': gatewayId, Authorization: `Bearer ${gatewayCredential}` },
        body: JSON.stringify({ authorityGeneration: 1, operations: [] })
      });
      assert.equal(pushRes.status, 403);
    } finally {
      if (prev === undefined) delete process.env.ENABLE_HYBRID_ACTIVATION;
      else process.env.ENABLE_HYBRID_ACTIVATION = prev;
    }
  });
});
