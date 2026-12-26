const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { processSyncPush } = require('../src/services/hybrid-sync.service');

describe('SUPPLIER_PURCHASE_SYNC purchase_id & tenant ownership validation', () => {
  function makeMockPool(queryHandler) {
    const mockClient = {
      query: async (sql, params) => queryHandler(sql, params),
      release: () => {}
    };
    return {
      connect: async () => mockClient,
      query: async (sql, params) => queryHandler(sql, params)
    };
  }

  const companyId = crypto.randomUUID();
  const outletId = crypto.randomUUID();
  const gatewayId = crypto.randomUUID();
  const otherPurchaseId = crypto.randomUUID();
  const parentPurchaseId = crypto.randomUUID();

  const gateway = { id: gatewayId, companyId, outletId, authorityGeneration: 1 };

  async function runPush(opPayload) {
    const pool = makeMockPool(async (sql, params) => {
      if (sql.includes('BEGIN') || sql.includes('COMMIT') || sql.includes('ROLLBACK')) return { rows: [], rowCount: 0 };
      if (sql.includes('FROM outlet_hybrid_configs')) {
        return { rows: [{ hybrid_mode_enabled: true, authority_mode: 'HYBRID_ACTIVE', active_gateway_id: gatewayId, active_authority_generation: 1 }], rowCount: 1 };
      }
      if (sql.includes('FROM sync_checkpoints')) return { rows: [{ last_contiguous_seq: 0 }], rowCount: 1 };
      if (sql.includes('FROM sync_applied_operations')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO stock_purchases')) return { rows: [], rowCount: 1 };
      if (sql.includes('SELECT id FROM stock_purchases WHERE id = $1 AND company_id = $2')) {
        return params[0] === parentPurchaseId ? { rows: [{ id: parentPurchaseId }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    });

    return processSyncPush(
      {
        gateway,
        authorityGeneration: 1,
        protocolVersion: 1,
        operations: [{
          operationId: crypto.randomUUID(),
          operationSeq: 1,
          aggregateType: 'SUPPLIER_PURCHASE',
          aggregateId: parentPurchaseId,
          operationType: 'SUPPLIER_PURCHASE_SYNC',
          payloadSchemaVersion: 1,
          occurredAt: new Date().toISOString(),
          payload: opPayload
        }]
      },
      pool
    );
  }

  it('rejects item with purchase_id differing from parent purchase.id', async () => {
    await assert.rejects(
      () => runPush({
        purchase: { id: parentPurchaseId, supplier_id: crypto.randomUUID(), location_id: crypto.randomUUID(), purchase_number: 'PO-1', purchase_date: '2026-12-26' },
        items: [{ id: crypto.randomUUID(), purchase_id: otherPurchaseId, inventory_item_id: crypto.randomUUID(), input_quantity: 1, unit_cost: 10, total_cost: 10 }]
      }),
      (err) => err.code === 'VALIDATION_ERROR' && err.statusCode === 400
    );
  });

  it('rejects item referencing cross-company purchase_id when parent purchase is omitted', async () => {
    await assert.rejects(
      () => runPush({
        items: [{ id: crypto.randomUUID(), purchase_id: otherPurchaseId, inventory_item_id: crypto.randomUUID(), input_quantity: 1, unit_cost: 10, total_cost: 10 }]
      }),
      (err) => err.code === 'TENANT_OR_DEPENDENCY_ERROR' && err.statusCode === 403
    );
  });
});
