/**
 * Cafe Cloud POS - Hybrid Synchronization Outbox, Idempotent Receiver & Reconciliation Service
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { getRuntimeMode } = require('../config/runtime-mode');
const { HybridError } = require('./hybrid-gateway.service');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUPPORTED_PROTOCOL_VERSION = 1;
const MAX_BATCH_SIZE = 100;
const VALID_LOCAL_PRINT_STATUSES = new Set(['PENDING', 'DISPATCHED', 'COMPLETED', 'FAILED', 'UNCERTAIN']);

function stableStringify(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
}

function payloadSha256(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function assertUuid(value, label) {
  if (!value || !UUID_RE.test(String(value))) {
    throw new HybridError(`Invalid ${label}.`, 'INVALID_PAYLOAD', 400);
  }
}

async function recordConflict(dbPool, {
  companyId,
  outletId,
  gatewayId = null,
  operationId = null,
  transactionGroupId = null,
  conflictType,
  severity = 'HIGH',
  details = {}
}) {
  await dbPool.query(
    `INSERT INTO sync_conflicts (
       company_id, outlet_id, gateway_id, operation_id, transaction_group_id,
       conflict_type, severity, details
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [companyId, outletId, gatewayId, operationId, transactionGroupId, conflictType, severity, JSON.stringify(details)]
  );
}

/**
 * Reusable outbox transaction helper.
 * Must be called inside the caller's BEGIN/COMMIT transaction so business writes and outbox records
 * commit or roll back atomically.
 */
async function enqueueOutboxOperationTx(client, {
  operationId = crypto.randomUUID(),
  companyId,
  outletId,
  gatewayId,
  authorityGeneration,
  transactionGroupId = null,
  aggregateType,
  aggregateId,
  operationType,
  payloadSchemaVersion = 1,
  payload = {},
  dependencyOperationIds = [],
  occurredAt = new Date()
}) {
  assertUuid(operationId, 'operationId');
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  assertUuid(gatewayId, 'gatewayId');
  assertUuid(aggregateId, 'aggregateId');

  const lockKey = crypto.createHash('sha256').update(`outbox_seq:${gatewayId}`).digest().readInt32BE(0);
  await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

  const seqRes = await client.query(
    `SELECT COALESCE(MAX(operation_seq), 0)::bigint AS max_seq FROM sync_outbox WHERE gateway_id = $1`,
    [gatewayId]
  );
  const nextSeq = Number(seqRes.rows[0].max_seq) + 1;

  const res = await client.query(
    `INSERT INTO sync_outbox (
       operation_id, company_id, outlet_id, gateway_id, authority_generation,
       operation_seq, transaction_group_id, aggregate_type, aggregate_id,
       operation_type, payload_schema_version, payload, dependency_operation_ids,
       occurred_at, status
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::uuid[], $14, 'PENDING')
     RETURNING *`,
    [
      operationId,
      companyId,
      outletId,
      gatewayId,
      Number(authorityGeneration),
      nextSeq,
      transactionGroupId,
      aggregateType,
      aggregateId,
      operationType,
      Number(payloadSchemaVersion || 1),
      JSON.stringify(payload),
      dependencyOperationIds,
      occurredAt
    ]
  );
  return res.rows[0];
}

/**
 * Returns local gateway print ownership metadata when running on a provisioned LOCAL_GATEWAY or TEST_GATEWAY.
 * On CLOUD_SERVER, returns { ownershipMode: 'CLOUD', originGatewayId: null }.
 */
async function getLocalGatewayPrintOwnershipTx(client) {
  if (getRuntimeMode() === 'CLOUD_SERVER') {
    return { ownershipMode: 'CLOUD', originGatewayId: null };
  }
  try {
    const st = await client.query(`SELECT gateway_id FROM local_gateway_state WHERE id = 1`);
    if (st.rows.length > 0) {
      return { ownershipMode: 'LOCAL_GATEWAY', originGatewayId: st.rows[0].gateway_id };
    }
  } catch {
    // local_gateway_state may not exist on pre-059 or non-gateway setups
  }
  return { ownershipMode: 'CLOUD', originGatewayId: null };
}

/**
 * Conditionally enqueues an outbox operation inside the caller's PostgreSQL transaction
 * ONLY when running on a provisioned LOCAL_GATEWAY / TEST_GATEWAY.
 * On CLOUD_SERVER, this is a zero-cost no-op.
 */
async function maybeEnqueueLocalOutboxTx(client, {
  operationId = crypto.randomUUID(),
  companyId,
  transactionGroupId = null,
  aggregateType,
  aggregateId,
  operationType,
  payload = {},
  dependencyOperationIds = []
}) {
  if (getRuntimeMode() === 'CLOUD_SERVER' || !companyId || !aggregateId) return null;
  let st;
  try {
    st = await client.query(`SELECT gateway_id, company_id, outlet_id, authority_generation FROM local_gateway_state WHERE id = 1`);
  } catch {
    return null;
  }
  if (st.rows.length === 0) return null;
  const gw = st.rows[0];
  if (gw.company_id !== companyId) return null;

  return enqueueOutboxOperationTx(client, {
    operationId,
    companyId,
    outletId: gw.outlet_id,
    gatewayId: gw.gateway_id,
    authorityGeneration: Number(gw.authority_generation || 1),
    transactionGroupId,
    aggregateType,
    aggregateId,
    operationType,
    payload,
    dependencyOperationIds
  });
}

/**
 * Gateway restart recovery: fetches pending/retryable outbox operations in strict sequence order.
 */
async function claimPendingOutboxBatch(gatewayId, { limit = 50 } = {}, dbPool = pool) {
  assertUuid(gatewayId, 'gatewayId');
  const res = await dbPool.query(
    `SELECT *
     FROM sync_outbox
     WHERE gateway_id = $1
       AND status IN ('PENDING', 'RETRY_REQUIRED', 'PROCESSING')
       AND next_retry_at <= clock_timestamp()
     ORDER BY operation_seq ASC
     LIMIT $2`,
    [gatewayId, Math.min(100, Math.max(1, Number(limit || 50)))]
  );
  const rows = res.rows;
  if (rows.length > 0) {
    const lastGroupId = rows[rows.length - 1].transaction_group_id;
    if (lastGroupId) {
      const tailRes = await dbPool.query(
        `SELECT *
         FROM sync_outbox
         WHERE gateway_id = $1
           AND transaction_group_id = $2
           AND operation_seq > $3
           AND status IN ('PENDING', 'RETRY_REQUIRED', 'PROCESSING')
         ORDER BY operation_seq ASC`,
        [gatewayId, lastGroupId, rows[rows.length - 1].operation_seq]
      );
      rows.push(...tailRes.rows);
    }
  }
  return rows;
}

async function acknowledgeOutboxUpToSeq(gatewayId, upToSeq, dbPool = pool) {
  assertUuid(gatewayId, 'gatewayId');
  const res = await dbPool.query(
    `UPDATE sync_outbox
     SET status = 'ACKNOWLEDGED',
         acknowledged_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE gateway_id = $1
       AND operation_seq <= $2
       AND status != 'ACKNOWLEDGED'
     RETURNING operation_id, operation_seq`,
    [gatewayId, Number(upToSeq)]
  );
  return res.rows;
}

// Explicit, validated operation handlers (never permits arbitrary SQL or unrestricted writes)
const SYNC_OPERATION_HANDLERS = {
  NOOP_TEST_ENTITY: {
    validate(op) {
      if (!op.payload || typeof op.payload !== 'object' || typeof op.payload.marker !== 'string' || !op.payload.marker.trim()) {
        throw new HybridError('NOOP_TEST_ENTITY requires payload.marker string.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply() {
      return { applied: true };
    }
  },

  PRINT_JOB_SYNC: {
    validate(op) {
      const p = op.payload;
      if (!p || typeof p !== 'object') {
        throw new HybridError('PRINT_JOB_SYNC requires object payload.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(p.localPrintJobId, 'payload.localPrintJobId');
      assertUuid(p.kotId, 'payload.kotId');
      assertUuid(p.printerId, 'payload.printerId');
      if (!VALID_LOCAL_PRINT_STATUSES.has(p.localStatus)) {
        throw new HybridError('Invalid payload.localStatus.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply(client, op, gateway) {
      const p = op.payload;
      const cloudStatus = p.localStatus === 'COMPLETED' ? 'COMPLETED' : (p.localStatus === 'FAILED' ? 'FAILED' : 'PENDING');
      await client.query(
        `INSERT INTO print_jobs (
           id, company_id, kot_id, printer_id, payload, status,
           origin_gateway_id, local_print_job_id, ownership_mode, local_status,
           manual_reprint_of_job_id
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, 'LOCAL_GATEWAY', $9, $10)
         ON CONFLICT (id) DO UPDATE SET
           local_status = EXCLUDED.local_status,
           status = EXCLUDED.status,
           updated_at = clock_timestamp()`,
        [
          p.localPrintJobId,
          gateway.companyId,
          p.kotId,
          p.printerId,
          JSON.stringify(p.printPayload || {}),
          cloudStatus,
          gateway.id,
          p.localPrintJobId,
          p.localStatus,
          p.manualReprintOfJobId || null
        ]
      );
      return { applied: true, printJobId: p.localPrintJobId, localStatus: p.localStatus };
    }
  },

  STAFF_SESSION_EVENT: {
    validate(op) {
      if (!op.payload || typeof op.payload !== 'object' || typeof op.payload.event !== 'string') {
        throw new HybridError('STAFF_SESSION_EVENT requires payload.event.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply() {
      return { applied: true };
    }
  },

  TABLE_SESSION_SYNC: {
    validate(op) {
      const s = op.payload?.session;
      if (!s || typeof s !== 'object') {
        throw new HybridError('TABLE_SESSION_SYNC requires payload.session.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(s.id, 'payload.session.id');
      assertUuid(s.table_id, 'payload.session.table_id');
    },
    async apply(client, op, gateway) {
      const s = op.payload.session;
      await client.query(
        `INSERT INTO table_sessions (
           id, company_id, table_id, billing_group_id, waiter_id, status,
           customer_name, group_label_snapshot, opened_at, closed_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, clock_timestamp()), $10::timestamptz, clock_timestamp())
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           customer_name = COALESCE(EXCLUDED.customer_name, table_sessions.customer_name),
           closed_at = COALESCE(EXCLUDED.closed_at, table_sessions.closed_at),
           updated_at = clock_timestamp()`,
        [
          s.id,
          gateway.companyId,
          s.table_id,
          s.billing_group_id || null,
          s.waiter_id,
          s.status || 'OCCUPIED',
          s.customer_name || null,
          s.group_label_snapshot || null,
          s.opened_at || null,
          s.closed_at || null
        ]
      );
      return { applied: true, sessionId: s.id };
    }
  },

  TABLE_OP_SYNC: {
    validate(op) {
      const h = op.payload?.history;
      if (!h || typeof h !== 'object' || !h.operation_type) {
        throw new HybridError('TABLE_OP_SYNC requires payload.history.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(h.id, 'payload.history.id');
    },
    async apply(client, op, gateway) {
      const h = op.payload.history;
      await client.query(
        `INSERT INTO table_operation_history (
           id, company_id, operation_type, source_table_ids, destination_table_ids,
           affected_session_ids, dining_group_id, invoice_id, performed_by, notes, metadata
         )
         VALUES ($1, $2, $3, $4::uuid[], $5::uuid[], $6::uuid[], $7, $8, $9, $10, $11::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          h.id,
          gateway.companyId,
          h.operation_type,
          h.source_table_ids || null,
          h.destination_table_ids || null,
          h.affected_session_ids || null,
          h.dining_group_id || null,
          h.invoice_id || null,
          h.performed_by || null,
          h.notes || null,
          JSON.stringify(h.metadata || {})
        ]
      );
      return { applied: true, historyId: h.id };
    }
  },

  KOT_SYNC: {
    validate(op) {
      const k = op.payload?.kot;
      if (!k || typeof k !== 'object' || !k.kot_number) {
        throw new HybridError('KOT_SYNC requires payload.kot with kot_number.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(k.id, 'payload.kot.id');
    },
    async apply(client, op, gateway) {
      const k = op.payload.kot;
      await client.query(
        `INSERT INTO kots (
           id, company_id, kot_number, cashier_id, invoice_id,
           is_reprint, reprint_of_kot_id, reprint_count, reprint_reason, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, clock_timestamp()))
         ON CONFLICT (id) DO NOTHING`,
        [
          k.id,
          gateway.companyId,
          k.kot_number,
          k.cashier_id,
          k.invoice_id || null,
          Boolean(k.is_reprint),
          k.reprint_of_kot_id || null,
          Number(k.reprint_count || 0),
          k.reprint_reason || null,
          k.created_at || null
        ]
      );
      return { applied: true, kotId: k.id, kotNumber: k.kot_number };
    }
  },

  INVOICE_BUNDLE_SYNC: {
    validate(op) {
      const inv = op.payload?.invoice;
      if (!inv || typeof inv !== 'object' || !inv.invoice_number) {
        throw new HybridError('INVOICE_BUNDLE_SYNC requires payload.invoice with invoice_number.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(inv.id, 'payload.invoice.id');
      if (!Array.isArray(op.payload.items) || !Array.isArray(op.payload.payments)) {
        throw new HybridError('INVOICE_BUNDLE_SYNC requires items and payments arrays.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply(client, op, gateway) {
      const { invoice: inv, items, payments, closedSessionIds = [] } = op.payload;

      // Preserve exact authoritative invoice UUID, invoice_number, prices, taxes, and amounts (never recalculate or renumber)
      await client.query(
        `INSERT INTO invoices (
           id, company_id, invoice_number, financial_year, counter_code, cashier_id,
           company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
           company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
           subtotal_gross, total_discount_amount, total_taxable_amount,
           total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
           rounding_adjustment, grand_total, is_interstate, place_of_supply_state,
           payment_status, order_type, table_session_id, table_number_snapshot,
           customer_name, notes, is_consolidated, consolidated_label, created_at
         )
         VALUES (
           $1, $2, $3, $4, $5, $6,
           $7, $8, $9,
           $10, $11, $12,
           $13, $14, $15,
           $16, $17, $18, $19,
           $20, $21, $22, $23,
           $24, $25, $26, $27,
           $28, $29, $30, $31, COALESCE($32::timestamptz, clock_timestamp())
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          inv.id, gateway.companyId, inv.invoice_number, inv.financial_year, inv.counter_code || 'COUNTER-01', inv.cashier_id,
          inv.company_legal_name_snapshot, inv.company_trade_name_snapshot || null, inv.company_gstin_snapshot || null,
          inv.company_address_snapshot || null, inv.company_state_code_snapshot || '29', inv.cashier_name_snapshot,
          inv.subtotal_gross, inv.total_discount_amount || 0, inv.total_taxable_amount,
          inv.total_cgst_amount || 0, inv.total_sgst_amount || 0, inv.total_igst_amount || 0, inv.total_cess_amount || 0,
          inv.rounding_adjustment || 0, inv.grand_total, Boolean(inv.is_interstate), inv.place_of_supply_state || '29',
          inv.payment_status || 'PAID', inv.order_type || 'DINE_IN', inv.table_session_id || null,
          inv.table_number_snapshot || null, inv.customer_name || null, inv.notes || null,
          Boolean(inv.is_consolidated), inv.consolidated_label || null, inv.created_at || null
        ]
      );

      for (const it of items) {
        await client.query(
          `INSERT INTO invoice_items (
             id, company_id, invoice_id, product_id, brand_id,
             brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
             hsn_sac_code_snapshot, is_kitchen_item_snapshot,
             quantity, unit_price, gross_amount, discount_amount, taxable_value,
             tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, line_total, notes
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
           ON CONFLICT (id) DO NOTHING`,
          [
            it.id, gateway.companyId, inv.id, it.product_id, it.brand_id,
            it.brand_name_snapshot, it.brand_code_snapshot || '8IT', it.item_name_snapshot, it.sku_snapshot || null,
            it.hsn_sac_code_snapshot || '996331', Boolean(it.is_kitchen_item_snapshot),
            it.quantity, it.unit_price, it.gross_amount, it.discount_amount || 0, it.taxable_value,
            it.tax_rate_percentage || 0, it.cgst_rate || 0, it.cgst_amount || 0,
            it.sgst_rate || 0, it.sgst_amount || 0, it.igst_rate || 0, it.igst_amount || 0,
            it.line_total, it.notes || null
          ]
        );
      }

      for (const pm of payments) {
        await client.query(
          `INSERT INTO payments (
             id, company_id, invoice_id, payment_method, amount,
             tendered_amount, change_returned, transaction_reference, status, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            pm.id, gateway.companyId, inv.id, pm.payment_method, pm.amount,
            pm.tendered_amount || null, pm.change_returned || 0, pm.transaction_reference || null,
            pm.status || 'SUCCESS', pm.created_at || null
          ]
        );
      }

      for (const sid of closedSessionIds) {
        await client.query(
          `UPDATE table_sessions SET status = 'CLOSED', closed_at = COALESCE(closed_at, clock_timestamp()), updated_at = clock_timestamp()
           WHERE id = $1 AND company_id = $2`,
          [sid, gateway.companyId]
        );
      }

      return { applied: true, invoiceId: inv.id, invoiceNumber: inv.invoice_number };
    }
  }
};

function validateOperationEnvelope(op) {
  if (!op || typeof op !== 'object') {
    throw new HybridError('Operation must be an object.', 'INVALID_PAYLOAD', 400);
  }
  assertUuid(op.operationId, 'operationId');
  assertUuid(op.aggregateId, 'aggregateId');
  if (typeof op.operationSeq !== 'number' || !Number.isInteger(op.operationSeq) || op.operationSeq <= 0) {
    throw new HybridError('operationSeq must be a positive integer.', 'INVALID_PAYLOAD', 400);
  }
  if (!op.aggregateType || typeof op.aggregateType !== 'string') {
    throw new HybridError('aggregateType is required.', 'INVALID_PAYLOAD', 400);
  }
  if (!op.operationType || !SYNC_OPERATION_HANDLERS[op.operationType]) {
    throw new HybridError(`Unsupported operationType: ${op.operationType}`, 'UNSUPPORTED_OPERATION_TYPE', 400);
  }
  SYNC_OPERATION_HANDLERS[op.operationType].validate(op);
}

/**
 * Idempotent cloud synchronization receiver.
 * Enforces authority generation fencing, contiguous sequence ordering, dependency checks,
 * atomic transaction groups, and payload-mismatch conflict detection.
 */
async function processSyncPush(
  { gateway, authorityGeneration, protocolVersion = 1, operations = [] },
  dbPool = pool
) {
  if (Number(protocolVersion) !== SUPPORTED_PROTOCOL_VERSION) {
    throw new HybridError(`Unsupported protocolVersion ${protocolVersion}.`, 'UNSUPPORTED_PROTOCOL_VERSION', 400);
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    throw new HybridError('operations must be a non-empty array.', 'INVALID_PAYLOAD', 400);
  }
  if (operations.length > MAX_BATCH_SIZE) {
    throw new HybridError(`Batch exceeds maximum of ${MAX_BATCH_SIZE} operations.`, 'BATCH_TOO_LARGE', 413);
  }

  // Validate outlet authority & fencing generation
  const cfgRes = await dbPool.query(
    `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2`,
    [gateway.companyId, gateway.outletId]
  );
  const cfg = cfgRes.rows[0];
  if (!cfg || cfg.active_gateway_id !== gateway.id || Number(authorityGeneration) !== Number(cfg.active_authority_generation)) {
    await recordConflict(dbPool, {
      companyId: gateway.companyId,
      outletId: gateway.outletId,
      gatewayId: gateway.id,
      conflictType: 'STALE_AUTHORITY',
      severity: 'CRITICAL',
      details: {
        submittedGeneration: Number(authorityGeneration),
        activeGeneration: cfg ? Number(cfg.active_authority_generation) : null,
        activeGatewayId: cfg ? cfg.active_gateway_id : null
      }
    });
    throw new HybridError('Stale or unauthorized gateway authority generation.', 'STALE_AUTHORITY_GENERATION', 409);
  }

  if (!['HYBRID_ACTIVE', 'PROVISIONING', 'RECOVERY_REQUIRED'].includes(cfg.authority_mode)) {
    throw new HybridError(`Outlet authorityMode ${cfg.authority_mode} does not accept sync pushes.`, 'AUTHORITY_SUSPENDED', 409);
  }

  // Validate every operation envelope before opening transaction
  for (const op of operations) {
    validateOperationEnvelope(op);
  }

  // Group operations into atomic transaction groups (or individual singletons) preserving order
  const groups = [];
  let currentGroup = null;
  for (const op of operations) {
    const gId = op.transactionGroupId || null;
    if (gId && currentGroup && currentGroup.transactionGroupId === gId) {
      currentGroup.ops.push(op);
    } else {
      currentGroup = { transactionGroupId: gId, ops: [op] };
      groups.push(currentGroup);
    }
  }

  const results = [];
  let lastAckSeq = null;

  for (const group of groups) {
    const client = await dbPool.connect();
    try {
      await client.query('BEGIN');

      const cpRes = await client.query(
        `SELECT * FROM sync_checkpoints WHERE gateway_id = $1 FOR UPDATE`,
        [gateway.id]
      );
      let expectedSeq = Number(cpRes.rows[0]?.last_contiguous_seq || 0) + 1;

      for (const op of group.ops) {
        const hash = payloadSha256(op.payload || {});
        const existingRes = await client.query(
          `SELECT operation_id, payload_sha256, operation_seq FROM sync_applied_operations WHERE operation_id = $1`,
          [op.operationId]
        );

        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
          if (existing.payload_sha256 !== hash) {
            await client.query('ROLLBACK');
            await recordConflict(dbPool, {
              companyId: gateway.companyId,
              outletId: gateway.outletId,
              gatewayId: gateway.id,
              operationId: op.operationId,
              transactionGroupId: op.transactionGroupId || null,
              conflictType: 'PAYLOAD_MISMATCH',
              severity: 'CRITICAL',
              details: { existingHash: existing.payload_sha256, incomingHash: hash }
            });
            throw new HybridError(
              `Operation ${op.operationId} already applied with different payload.`,
              'PAYLOAD_CONFLICT',
              409
            );
          }
          results.push({ operationId: op.operationId, operationSeq: op.operationSeq, status: 'ALREADY_APPLIED' });
          if (op.operationSeq === expectedSeq) {
            expectedSeq += 1;
          }
          continue;
        }

        // Strict contiguous sequence check
        if (op.operationSeq > expectedSeq) {
          await client.query('ROLLBACK');
          await recordConflict(dbPool, {
            companyId: gateway.companyId,
            outletId: gateway.outletId,
            gatewayId: gateway.id,
            operationId: op.operationId,
            transactionGroupId: op.transactionGroupId || null,
            conflictType: 'OUT_OF_ORDER',
            severity: 'HIGH',
            details: { expectedSeq, receivedSeq: op.operationSeq }
          });
          throw new HybridError(
            `Out-of-order operation: expected seq ${expectedSeq}, received ${op.operationSeq}.`,
            'OUT_OF_ORDER',
            409
          );
        }

        // Verify dependencies
        const deps = Array.isArray(op.dependencyOperationIds) ? op.dependencyOperationIds : [];
        if (deps.length > 0) {
          const depRes = await client.query(
            `SELECT operation_id FROM sync_applied_operations WHERE operation_id = ANY($1::uuid[])`,
            [deps]
          );
          if (depRes.rows.length !== deps.length) {
            await client.query('ROLLBACK');
            await recordConflict(dbPool, {
              companyId: gateway.companyId,
              outletId: gateway.outletId,
              gatewayId: gateway.id,
              operationId: op.operationId,
              transactionGroupId: op.transactionGroupId || null,
              conflictType: 'MISSING_DEPENDENCY',
              severity: 'HIGH',
              details: { required: deps, foundCount: depRes.rows.length }
            });
            throw new HybridError('Missing required dependency operation.', 'MISSING_DEPENDENCY', 409);
          }
        }

        // Apply registered handler
        await SYNC_OPERATION_HANDLERS[op.operationType].apply(client, op, gateway);

        await client.query(
          `INSERT INTO sync_applied_operations (
             operation_id, company_id, outlet_id, gateway_id, authority_generation,
             operation_seq, transaction_group_id, aggregate_type, aggregate_id,
             operation_type, payload_sha256
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            op.operationId,
            gateway.companyId,
            gateway.outletId,
            gateway.id,
            Number(authorityGeneration),
            op.operationSeq,
            op.transactionGroupId || null,
            op.aggregateType,
            op.aggregateId,
            op.operationType,
            hash
          ]
        );

        if (op.operationSeq === expectedSeq) {
          expectedSeq += 1;
        }
        results.push({ operationId: op.operationId, operationSeq: op.operationSeq, status: 'APPLIED' });
      }

      const newContiguousSeq = expectedSeq - 1;
      await client.query(
        `UPDATE sync_checkpoints
         SET last_contiguous_seq = GREATEST(last_contiguous_seq, $2),
             last_sync_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE gateway_id = $1`,
        [gateway.id, newContiguousSeq]
      );
      await client.query(
        `UPDATE hybrid_gateways
         SET last_sync_at = clock_timestamp(), updated_at = clock_timestamp()
         WHERE id = $1`,
        [gateway.id]
      );

      await client.query('COMMIT');
      lastAckSeq = newContiguousSeq;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  return {
    acknowledgedSeq: lastAckSeq,
    processedCount: results.length,
    results
  };
}

/**
 * Versioned configuration download for a registered gateway.
 * Rejects stale/mismatched future config versions and never exposes cloud password hashes.
 */
async function pullSyncConfiguration({ gateway, sinceConfigVersion = 0 }, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const cfgRes = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2`,
      [gateway.companyId, gateway.outletId]
    );
    const currentVersion = Number(cfgRes.rows[0]?.config_version || 1);
    const requestedVersion = Number(sinceConfigVersion || 0);

    if (requestedVersion > currentVersion) {
      throw new HybridError(
        `Requested config version ${requestedVersion} exceeds authoritative version ${currentVersion}.`,
        'STALE_CONFIG_VERSION',
        409
      );
    }

    const products = await client.query(`SELECT id, name, base_price, is_active, updated_at FROM products WHERE company_id = $1`, [gateway.companyId]);
    const categories = await client.query(`SELECT id, name, is_active FROM categories WHERE company_id = $1`, [gateway.companyId]);
    const taxRates = await client.query(`SELECT * FROM tax_rates WHERE company_id = $1`, [gateway.companyId]);
    const recipes = await client.query(`SELECT * FROM product_recipes WHERE company_id = $1`, [gateway.companyId]);
    const units = await client.query(`SELECT * FROM units_of_measurement WHERE company_id = $1`, [gateway.companyId]);
    const tables = await client.query(`SELECT * FROM restaurant_tables WHERE company_id = $1`, [gateway.companyId]);
    const expenseCategories = await client.query(`SELECT * FROM expense_categories WHERE company_id = $1`, [gateway.companyId]);
    const printers = await client.query(`SELECT id, printer_code, printer_name, ip_address, port, printer_role, is_active FROM printers WHERE company_id = $1`, [gateway.companyId]);
    const staffAuths = await client.query(
      `SELECT user_id, role_code, token_version, max_offline_until, is_revoked, revoked_at
       FROM offline_staff_authorizations
       WHERE gateway_id = $1`,
      [gateway.id]
    );

    await client.query('COMMIT');
    return {
      configVersion: currentVersion,
      upToDate: requestedVersion === currentVersion,
      snapshot: {
        products: products.rows,
        categories: categories.rows,
        taxRates: taxRates.rows,
        recipes: recipes.rows,
        units: units.rows,
        tables: tables.rows,
        expenseCategories: expenseCategories.rows,
        printers: printers.rows,
        staffAuthorizations: staffAuths.rows
      }
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reconciliation summary without exposing sensitive payloads or credentials.
 */
async function getSyncReconciliation(companyId, outletId, dbPool = pool) {
  const cfgRes = await dbPool.query(
    `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2`,
    [companyId, outletId]
  );
  const cfg = cfgRes.rows[0] || null;

  const gwRes = cfg?.active_gateway_id
    ? await dbPool.query(
        `SELECT id, gateway_name, authority_generation, credential_status, last_heartbeat_at, last_sync_at
         FROM hybrid_gateways WHERE id = $1`,
        [cfg.active_gateway_id]
      )
    : { rows: [] };
  const gw = gwRes.rows[0] || null;

  const cpRes = gw
    ? await dbPool.query(`SELECT * FROM sync_checkpoints WHERE gateway_id = $1`, [gw.id])
    : { rows: [] };
  const cp = cpRes.rows[0] || null;

  const outboxStats = await dbPool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED'))::int AS pending_count,
       COUNT(*) FILTER (WHERE status IN ('CONFLICT', 'MANUAL_REVIEW'))::int AS failed_count,
       MIN(occurred_at) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED')) AS oldest_pending_at
     FROM sync_outbox
     WHERE company_id = $1 AND outlet_id = $2`,
    [companyId, outletId]
  );

  const conflictStats = await dbPool.query(
    `SELECT COUNT(*)::int AS open_conflicts
     FROM sync_conflicts
     WHERE company_id = $1 AND outlet_id = $2 AND status = 'OPEN'`,
    [companyId, outletId]
  );

  return {
    companyId,
    outletId,
    hybridModeEnabled: Boolean(cfg?.hybrid_mode_enabled),
    authorityMode: cfg?.authority_mode || 'CLOUD_ONLY',
    configVersion: Number(cfg?.config_version || 1),
    pendingOperationCount: outboxStats.rows[0].pending_count,
    lastAcknowledgedSeq: Number(cp?.last_contiguous_seq || 0),
    failedOperationCount: outboxStats.rows[0].failed_count,
    openConflictCount: conflictStats.rows[0].open_conflicts,
    oldestPendingAt: outboxStats.rows[0].oldest_pending_at,
    lastSuccessfulSyncAt: cp?.last_sync_at || gw?.last_sync_at || null,
    gatewayHealth: gw ? {
      gatewayId: gw.id,
      gatewayName: gw.gateway_name,
      authorityGeneration: Number(gw.authority_generation),
      credentialStatus: gw.credential_status,
      lastHeartbeatAt: gw.last_heartbeat_at
    } : null
  };
}

module.exports = {
  enqueueOutboxOperationTx,
  maybeEnqueueLocalOutboxTx,
  getLocalGatewayPrintOwnershipTx,
  claimPendingOutboxBatch,
  acknowledgeOutboxUpToSeq,
  processSyncPush,
  pullSyncConfiguration,
  getSyncReconciliation,
  SYNC_OPERATION_HANDLERS
};
