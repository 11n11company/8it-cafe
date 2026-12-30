'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { createHybridAuthorityGuard } = require('../src/middleware/hybrid-authority.guard');
const { recordAuditEventTx } = require('../src/services/audit.service');

function makeMockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
  return res;
}

describe('Phase 2 — Hybrid Authority Guard & Transactional Config Bump', () => {
  it('allows Class A master-data mutations directly for ADMIN under HYBRID_ACTIVE', async () => {
    const mockPool = {
      async query(sql) {
        if (sql.includes('outlet_hybrid_configs')) {
          return { rows: [{ outlet_id: 'out-1', authority_mode: 'HYBRID_ACTIVE', active_gateway_id: 'gw-1', authority_generation: 3 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    const guard = createHybridAuthorityGuard({ dbPool: mockPool });
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/inventory/items',
      headers: {},
      body: { name: 'Milk' },
      tenant: { companyId: 'comp-1' },
      user: { id: 'u-admin', role: 'ADMIN' }
    };
    const res = makeMockRes();
    let calledNext = false;
    await guard(req, res, () => { calledNext = true; });
    assert.equal(calledNext, true);
  });

  it('queues Class B allowlisted operational commands with 202 Accepted and idempotency', async () => {
    const inserted = [];
    const mockPool = {
      async query(sql, params) {
        if (sql.includes('outlet_hybrid_configs')) {
          return { rows: [{ outlet_id: 'out-1', authority_mode: 'HYBRID_ACTIVE', active_gateway_id: 'gw-1', authority_generation: 4 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO hybrid_admin_commands')) {
          inserted.push(params);
          return { rows: [{ id: params[0], status: 'PENDING_GATEWAY' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    const guard = createHybridAuthorityGuard({ dbPool: mockPool });

    const req = {
      method: 'POST',
      originalUrl: '/api/v1/inventory/adjustments',
      headers: { 'x-idempotency-key': 'idem-adj-1' },
      body: { adjustmentType: 'WASTAGE', items: [{ inventoryItemId: 'it-1', quantity: 2 }] },
      tenant: { companyId: 'comp-1' },
      user: { id: 'u-admin', role: 'ADMIN' }
    };
    const res = makeMockRes();
    let calledNext = false;
    await guard(req, res, () => { calledNext = true; });

    assert.equal(calledNext, false);
    assert.equal(res.statusCode, 202);
    assert.equal(res.body.pendingGatewayExecution, true);
    assert.equal(res.body.data.commandType, 'INVENTORY_ADJUSTMENT');
    assert.equal(res.body.data.authorityGeneration, 4);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0][4], 4); // authority_generation
    assert.equal(inserted[0][9], 'idem-adj-1');
  });

  it('blocks non-admin operational billing writes with 409 HYBRID_LOCAL_AUTHORITY_ACTIVE', async () => {
    const mockPool = {
      async query(sql) {
        if (sql.includes('outlet_hybrid_configs')) {
          return { rows: [{ outlet_id: 'out-1', authority_mode: 'HYBRID_ACTIVE', active_gateway_id: 'gw-1', authority_generation: 2 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    const guard = createHybridAuthorityGuard({ dbPool: mockPool });
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/billing/invoices',
      headers: {},
      body: {},
      tenant: { companyId: 'comp-1' },
      user: { id: 'u-cashier', role: 'CASHIER' }
    };
    const res = makeMockRes();
    let calledNext = false;
    await guard(req, res, () => { calledNext = true; });
    assert.equal(calledNext, false);
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error.code, 'HYBRID_LOCAL_AUTHORITY_ACTIVE');
  });

  it('bumps config_version inside recordAuditEventTx only for master-data actions', async () => {
    const queries = [];
    const mockClient = {
      async query(sql) {
        queries.push(sql);
        return { rows: [], rowCount: 1 };
      }
    };

    await recordAuditEventTx(mockClient, {
      companyId: 'comp-1',
      userId: 'u-1',
      action: 'PRODUCT_UPDATE',
      entityType: 'PRODUCT',
      entityId: 'p-1'
    });
    assert.equal(queries.some((q) => q.includes('SET config_version = config_version + 1')), true);

    queries.length = 0;
    await recordAuditEventTx(mockClient, {
      companyId: 'comp-1',
      userId: 'u-1',
      action: 'STOCK_PURCHASE_RECEIVED',
      entityType: 'PURCHASE',
      entityId: 'po-1'
    });
    assert.equal(queries.some((q) => q.includes('SET config_version = config_version + 1')), false);
  });

  it('rejects reusing an X-Idempotency-Key with a different payload (409 IDEMPOTENCY_PAYLOAD_MISMATCH)', async () => {
    const crypto = require('crypto');
    const existingHash = crypto.createHash('sha256').update(JSON.stringify({ adjustmentType: 'WASTAGE', items: [{ inventoryItemId: 'it-1', quantity: 1 }] })).digest('hex');
    const mockPool = {
      async query(sql) {
        if (sql.includes('outlet_hybrid_configs')) {
          return { rows: [{ outlet_id: 'out-1', authority_mode: 'HYBRID_ACTIVE', active_gateway_id: 'gw-1', authority_generation: 2 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO hybrid_admin_commands')) {
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes('SELECT id, status, payload_sha256')) {
          return { rows: [{ id: 'cmd-prev', status: 'PENDING_GATEWAY', payload_sha256: existingHash }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    const guard = createHybridAuthorityGuard({ dbPool: mockPool });
    const req = {
      method: 'POST',
      originalUrl: '/api/v1/inventory/adjustments',
      headers: { 'x-idempotency-key': 'same-key' },
      body: { adjustmentType: 'WASTAGE', items: [{ inventoryItemId: 'it-1', quantity: 99 }] },
      tenant: { companyId: 'comp-1' },
      user: { id: 'u-admin', role: 'ADMIN' }
    };
    const res = makeMockRes();
    await guard(req, res, () => {});
    assert.equal(res.statusCode, 409);
    assert.equal(res.body.error.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
  });

  it('queues INVENTORY_RECEIVE_PURCHASE, INVENTORY_OPENING_STOCK, and REVIEW_STOCK_COUNT', async () => {
    const mockPool = {
      async query(sql, params) {
        if (sql.includes('outlet_hybrid_configs')) {
          return { rows: [{ outlet_id: 'out-1', authority_mode: 'HYBRID_ACTIVE', active_gateway_id: 'gw-1', authority_generation: 2 }], rowCount: 1 };
        }
        if (sql.includes('INSERT INTO hybrid_admin_commands')) {
          return { rows: [{ id: params[0], status: 'PENDING_GATEWAY' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
    };
    const guard = createHybridAuthorityGuard({ dbPool: mockPool });
    const cases = [
      ['/api/v1/inventory/purchases/11111111-1111-4111-8111-111111111111/receive', 'INVENTORY_RECEIVE_PURCHASE'],
      ['/api/v1/inventory/opening-stock/initialize', 'INVENTORY_OPENING_STOCK'],
      ['/api/v1/inventory/stock-counts/22222222-2222-4222-8222-222222222222/review', 'REVIEW_STOCK_COUNT']
    ];
    for (const [url, expectedType] of cases) {
      const req = {
        method: 'POST',
        originalUrl: url,
        headers: {},
        body: { decision: 'APPROVED' },
        tenant: { companyId: 'comp-1' },
        user: { id: 'u-admin', role: 'ADMIN' }
      };
      const res = makeMockRes();
      await guard(req, res, () => {});
      assert.equal(res.statusCode, 202);
      assert.equal(res.body.data.commandType, expectedType);
    }
  });
});
