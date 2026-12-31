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
      if (p.kotId) assertUuid(p.kotId, 'payload.kotId');
      if (p.invoiceId) assertUuid(p.invoiceId, 'payload.invoiceId');
      assertUuid(p.printerId, 'payload.printerId');
      if (!VALID_LOCAL_PRINT_STATUSES.has(p.localStatus)) {
        throw new HybridError('Invalid payload.localStatus.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply(client, op, gateway) {
      const p = op.payload;
      const cloudStatus = p.localStatus === 'COMPLETED' ? 'COMPLETED' : (p.localStatus === 'FAILED' ? 'FAILED' : 'PENDING');
      if (p.kotId) {
        const kotExists = await client.query(`SELECT 1 FROM kots WHERE id = $1 AND company_id = $2`, [p.kotId, gateway.companyId]);
        if (kotExists.rowCount === 0) {
          throw new HybridError(`Print job KOT dependency ${p.kotId} not yet synced.`, 'MISSING_DEPENDENCY', 409);
        }
      }
      if (p.invoiceId) {
        const invExists = await client.query(`SELECT 1 FROM invoices WHERE id = $1 AND company_id = $2`, [p.invoiceId, gateway.companyId]);
        if (invExists.rowCount === 0) {
          throw new HybridError(`Print job invoice dependency ${p.invoiceId} not yet synced.`, 'MISSING_DEPENDENCY', 409);
        }
      }
      await client.query(
        `INSERT INTO print_jobs (
           id, company_id, kot_id, invoice_id, printer_id, payload, status,
           origin_gateway_id, local_print_job_id, ownership_mode, local_status,
           manual_reprint_of_job_id
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, 'LOCAL_GATEWAY', $10, $11)
         ON CONFLICT (id) DO UPDATE SET
           kot_id = COALESCE(print_jobs.kot_id, EXCLUDED.kot_id),
           invoice_id = COALESCE(print_jobs.invoice_id, EXCLUDED.invoice_id),
           local_status = EXCLUDED.local_status,
           status = EXCLUDED.status,
           updated_at = clock_timestamp()`,
        [
          p.localPrintJobId,
          gateway.companyId,
          p.kotId || null,
          p.invoiceId || null,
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
      const bg = op.payload.billingGroup || null;
      const items = Array.isArray(op.payload.items) ? op.payload.items : [];
      let resolvedBillingGroupId = null;
      if (bg && bg.id) {
        const bgLookup = await client.query(
          `SELECT id FROM table_billing_groups WHERE (id = $1 OR (table_id = $2 AND group_index = $3)) AND company_id = $4 LIMIT 1`,
          [bg.id, bg.table_id || s.table_id, Number(bg.group_index || 1), gateway.companyId]
        );
        if (bgLookup.rowCount > 0) {
          resolvedBillingGroupId = bgLookup.rows[0].id;
        } else {
          await client.query(
            `INSERT INTO table_billing_groups (
               id, company_id, table_id, group_index, group_suffix, display_label, is_active
             )
             VALUES ($1, $2, $3, $4, $5, $6, TRUE)
             ON CONFLICT DO NOTHING`,
            [bg.id, gateway.companyId, bg.table_id || s.table_id, Number(bg.group_index || 1), bg.group_suffix ?? '', bg.display_label || 'Table']
          );
          resolvedBillingGroupId = bg.id;
        }
      } else if (s.billing_group_id) {
        const bgExists = await client.query(`SELECT 1 FROM table_billing_groups WHERE id = $1 AND company_id = $2`, [s.billing_group_id, gateway.companyId]);
        if (bgExists.rowCount > 0) resolvedBillingGroupId = s.billing_group_id;
      }
      let resolvedDiningGroupId = null;
      if (s.dining_group_id) {
        const dgExists = await client.query(`SELECT 1 FROM table_dining_groups WHERE id = $1 AND company_id = $2`, [s.dining_group_id, gateway.companyId]);
        if (dgExists.rowCount > 0) resolvedDiningGroupId = s.dining_group_id;
      }
      await client.query(
        `INSERT INTO table_sessions (
           id, company_id, table_id, billing_group_id, waiter_id, status,
           customer_name, group_label_snapshot, dining_group_id, started_at, closed_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, clock_timestamp()), $11::timestamptz, clock_timestamp())
         ON CONFLICT (id) DO UPDATE SET
           table_id = EXCLUDED.table_id,
           billing_group_id = COALESCE(EXCLUDED.billing_group_id, table_sessions.billing_group_id),
           status = EXCLUDED.status,
           customer_name = COALESCE(EXCLUDED.customer_name, table_sessions.customer_name),
           group_label_snapshot = COALESCE(EXCLUDED.group_label_snapshot, table_sessions.group_label_snapshot),
           dining_group_id = COALESCE(EXCLUDED.dining_group_id, table_sessions.dining_group_id),
           closed_at = COALESCE(EXCLUDED.closed_at, table_sessions.closed_at),
           updated_at = clock_timestamp()`,
        [
          s.id,
          gateway.companyId,
          s.table_id,
          resolvedBillingGroupId,
          s.waiter_id,
          s.status || 'OCCUPIED',
          s.customer_name || null,
          s.group_label_snapshot || null,
          resolvedDiningGroupId,
          s.started_at || s.opened_at || null,
          s.closed_at || null
        ]
      );
      for (const it of items) {
        await client.query(
          `INSERT INTO table_session_items (
             id, session_id, product_id, product_name, quantity, sent_quantity,
             cancelled_quantity, unit_price, notes, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
           ON CONFLICT (id) DO UPDATE SET
             quantity = EXCLUDED.quantity,
             sent_quantity = EXCLUDED.sent_quantity,
             cancelled_quantity = EXCLUDED.cancelled_quantity,
             notes = EXCLUDED.notes,
             updated_at = clock_timestamp()`,
          [
            it.id, s.id, it.product_id, it.product_name || 'Item',
            it.quantity, it.sent_quantity || 0, it.cancelled_quantity || 0,
            it.unit_price, it.notes || null
          ]
        );
      }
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
      const dg = op.payload.diningGroup || null;
      const members = Array.isArray(op.payload.members) ? op.payload.members : [];
      const cbr = op.payload.combinedBillRequest || null;
      if (dg) {
        let resolvedSessionId = null;
        if (dg.table_session_id) {
          const tsExists = await client.query(`SELECT 1 FROM table_sessions WHERE id = $1 AND company_id = $2`, [dg.table_session_id, gateway.companyId]);
          if (tsExists.rowCount > 0) resolvedSessionId = dg.table_session_id;
        }
        let resolvedPrimaryBgId = null;
        if (dg.primary_billing_group_id) {
          const bgLookup = await client.query(
            `SELECT id FROM table_billing_groups WHERE (id = $1 OR (table_id = $2 AND group_index = 1)) AND company_id = $3 LIMIT 1`,
            [dg.primary_billing_group_id, dg.primary_table_id, gateway.companyId]
          );
          if (bgLookup.rowCount > 0) resolvedPrimaryBgId = bgLookup.rows[0].id;
        }
        await client.query(
          `INSERT INTO table_dining_groups (
             id, company_id, primary_table_id, primary_billing_group_id, table_session_id,
             display_label, status, created_by, closed_at, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, COALESCE($10::timestamptz, clock_timestamp()), clock_timestamp())
           ON CONFLICT (id) DO UPDATE SET
             display_label = EXCLUDED.display_label,
             status = EXCLUDED.status,
             closed_at = COALESCE(EXCLUDED.closed_at, table_dining_groups.closed_at),
             updated_at = clock_timestamp()`,
          [
            dg.id, gateway.companyId, dg.primary_table_id, resolvedPrimaryBgId, resolvedSessionId,
            dg.display_label, dg.status || 'ACTIVE', dg.created_by || null, dg.closed_at || null, dg.created_at || null
          ]
        );
      }
      for (const m of members) {
        let resolvedMemberBgId = m.billing_group_id;
        const bgLookup = await client.query(
          `SELECT id FROM table_billing_groups WHERE (id = $1 OR (table_id = $2 AND group_index = 1)) AND company_id = $3 LIMIT 1`,
          [m.billing_group_id, m.table_id, gateway.companyId]
        );
        if (bgLookup.rowCount > 0) resolvedMemberBgId = bgLookup.rows[0].id;
        await client.query(
          `INSERT INTO table_dining_group_members (
             id, company_id, dining_group_id, table_id, billing_group_id, is_primary, added_at, released_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, clock_timestamp()), $8::timestamptz)
           ON CONFLICT (id) DO UPDATE SET
             released_at = EXCLUDED.released_at`,
          [m.id, gateway.companyId, m.dining_group_id, m.table_id, resolvedMemberBgId, Boolean(m.is_primary), m.added_at || null, m.released_at || null]
        );
      }
      if (cbr) {
        await client.query(
          `INSERT INTO combined_bill_requests (
             id, company_id, requested_by, status, session_ids, summary_snapshot,
             requested_total, invoice_id, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, COALESCE($9::timestamptz, clock_timestamp()), clock_timestamp())
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             invoice_id = COALESCE(EXCLUDED.invoice_id, combined_bill_requests.invoice_id),
             updated_at = clock_timestamp()`,
          [
            cbr.id, gateway.companyId, cbr.requested_by || null, cbr.status || 'PENDING',
            JSON.stringify(cbr.session_ids || []), JSON.stringify(cbr.summary_snapshot || {}),
            cbr.requested_total || 0, cbr.invoice_id || null, cbr.created_at || null
          ]
        );
      }
      await client.query(
        `INSERT INTO table_operation_history (
           id, company_id, operation_type, source_table_ids, destination_table_ids,
           affected_session_ids, dining_group_id, invoice_id, performed_by, reason, details
         )
         VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10, $11::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [
          h.id,
          gateway.companyId,
          h.operation_type,
          h.source_table_ids ? JSON.stringify(h.source_table_ids) : null,
          h.destination_table_ids ? JSON.stringify(h.destination_table_ids) : null,
          h.affected_session_ids ? JSON.stringify(h.affected_session_ids) : null,
          h.dining_group_id || null,
          h.invoice_id || null,
          h.performed_by || null,
          h.reason || h.notes || null,
          h.details || h.metadata ? JSON.stringify(h.details || h.metadata) : null
        ]
      );
      if (h.operation_type === 'CANCEL_EMPTY_SESSION' && Array.isArray(h.affected_session_ids) && h.affected_session_ids.length > 0) {
        await client.query(
          `UPDATE table_sessions
           SET status = 'CANCELLED', closed_at = COALESCE(closed_at, clock_timestamp()), updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = ANY($2::uuid[]) AND closed_at IS NULL`,
          [gateway.companyId, h.affected_session_ids]
        );
      } else if (h.operation_type === 'REOPEN_SESSION' && Array.isArray(h.affected_session_ids) && h.affected_session_ids.length > 0) {
        await client.query(
          `UPDATE table_sessions
           SET status = 'OCCUPIED', closed_at = NULL, updated_at = clock_timestamp()
           WHERE company_id = $1 AND id = ANY($2::uuid[]) AND status NOT IN ('COMPLETED', 'CANCELLED')`,
          [gateway.companyId, h.affected_session_ids]
        );
      }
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
      const items = Array.isArray(op.payload.items) ? op.payload.items : [];
      await client.query(
        `INSERT INTO kots (
           id, company_id, kot_number, cashier_id, invoice_id, table_session_id,
           is_reprint, reprint_of_kot_id, reprint_count, reprint_reason, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, clock_timestamp()))
         ON CONFLICT (id) DO NOTHING`,
        [
          k.id,
          gateway.companyId,
          k.kot_number,
          k.cashier_id,
          k.invoice_id || null,
          k.table_session_id || null,
          Boolean(k.is_reprint),
          k.reprint_of_kot_id || null,
          Number(k.reprint_count || 0),
          k.reprint_reason || null,
          k.created_at || null
        ]
      );
      for (const it of items) {
        await client.query(
          `INSERT INTO kot_items (
             id, kot_id, invoice_item_id, brand_id, brand_name_snapshot,
             item_name_snapshot, quantity, preparation_notes
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [
            it.id,
            k.id,
            it.invoice_item_id || null,
            it.brand_id,
            it.brand_name_snapshot || 'Cafe',
            it.item_name_snapshot || it.product_name || 'Item',
            it.quantity,
            it.preparation_notes || it.notes || null
          ]
        );
      }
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
      const {
        invoice: inv,
        items,
        payments,
        closedSessionIds = [],
        cogsSnapshots = [],
        stockMovements = []
      } = op.payload;

      const targetPaymentStatus = inv.payment_status === 'PARTIAL' ? 'PARTIALLY_PAID' : (inv.payment_status || 'PAID');
      const initialPaymentStatus = items.length > 0 ? 'PENDING' : targetPaymentStatus;
      // Insert as PENDING first when items exist so finalized-invoice item triggers allow attaching synced line items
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
          initialPaymentStatus, (inv.order_type === 'DINE_IN' || inv.table_session_id) ? 'DINE_IN' : 'PARCEL', inv.table_session_id || null,
          inv.table_number_snapshot || null, inv.customer_name || null, inv.notes || null,
          Boolean(inv.is_consolidated), inv.consolidated_label || null, inv.created_at || null
        ]
      );

      const hasExplicitResidual = items.some((it) => it.rounding_residual !== undefined && it.rounding_residual !== null);
      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        const residual = hasExplicitResidual
          ? (it.rounding_residual || 0)
          : (idx === 0 ? (inv.rounding_adjustment || 0) : 0);
        await client.query(
          `INSERT INTO invoice_items (
             id, company_id, invoice_id, product_id, brand_id,
             brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
             hsn_sac_code_snapshot, is_kitchen_item_snapshot,
             quantity, unit_price, gross_amount, discount_amount, taxable_value,
             tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
             cess_rate, cess_amount, rounding_residual, line_total, notes
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28)
           ON CONFLICT (id) DO NOTHING`,
          [
            it.id, gateway.companyId, inv.id, it.product_id, it.brand_id,
            it.brand_name_snapshot || '8it Cafe', it.brand_code_snapshot || '8IT', it.item_name_snapshot, it.sku_snapshot || null,
            it.hsn_sac_code_snapshot || '996331', Boolean(it.is_kitchen_item_snapshot),
            it.quantity, it.unit_price, it.gross_amount, it.discount_amount || 0, it.taxable_value,
            it.tax_rate_percentage || 0, it.cgst_rate || 0, it.cgst_amount || 0,
            it.sgst_rate || 0, it.sgst_amount || 0, it.igst_rate || 0, it.igst_amount || 0,
            it.cess_rate || 0, it.cess_amount || 0, residual,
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

      for (const cogs of cogsSnapshots) {
        if (cogs.location_id) {
          const locRes = await client.query(`SELECT id FROM stock_locations WHERE id = $1 AND company_id = $2`, [cogs.location_id, gateway.companyId]);
          if (locRes.rowCount === 0) {
            throw new HybridError(`COGS snapshot location_id dependency ${cogs.location_id} not found in cloud.`, 'MISSING_DEPENDENCY', 409);
          }
        }
        if (cogs.recipe_id) {
          const recRes = await client.query(`SELECT id FROM product_recipes WHERE id = $1 AND company_id = $2`, [cogs.recipe_id, gateway.companyId]);
          if (recRes.rowCount === 0) {
            throw new HybridError(`COGS snapshot recipe_id dependency ${cogs.recipe_id} not found in cloud.`, 'MISSING_DEPENDENCY', 409);
          }
        }
        await client.query(
          `INSERT INTO invoice_item_cogs_snapshots (
             id, company_id, invoice_id, invoice_item_id, product_id, location_id,
             recipe_id, recipe_version, quantity_sold, gross_amount, discount_allocated,
             net_sales_excl_gst, ingredient_cost, packaging_cost, total_cogs, cost_incomplete, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, COALESCE($17::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            cogs.id, gateway.companyId, inv.id, cogs.invoice_item_id, cogs.product_id || null, cogs.location_id || null,
            cogs.recipe_id || null, cogs.recipe_version || null, cogs.quantity_sold, cogs.gross_amount || 0,
            cogs.discount_allocated || 0, cogs.net_sales_excl_gst || 0, cogs.ingredient_cost || 0,
            cogs.packaging_cost || 0, cogs.total_cogs || 0, Boolean(cogs.cost_incomplete), cogs.created_at || null
          ]
        );
      }

      for (const mv of stockMovements) {
        await applyStockMovementRowTx(client, gateway.companyId, mv);
      }

      for (const sid of closedSessionIds) {
        await client.query(
          `UPDATE table_sessions SET status = 'COMPLETED', closed_at = COALESCE(closed_at, clock_timestamp()), updated_at = clock_timestamp()
           WHERE id = $1 AND company_id = $2`,
          [sid, gateway.companyId]
        );
        if (inv.is_consolidated) {
          await client.query(
            `INSERT INTO consolidated_invoice_sessions (company_id, invoice_id, table_session_id)
             VALUES ($1, $2, $3)
             ON CONFLICT DO NOTHING`,
            [gateway.companyId, inv.id, sid]
          );
        }
      }

      if (targetPaymentStatus !== 'PENDING') {
        await client.query(
          `UPDATE invoices
           SET payment_status = $2::varchar,
               settled_at = CASE WHEN $2::varchar = 'PAID' THEN COALESCE($3::timestamptz, settled_at, clock_timestamp()) ELSE settled_at END,
               customer_name = COALESCE(NULLIF($5::varchar, ''), customer_name)
           WHERE id = $1 AND company_id = $4 AND payment_status IN ('PENDING', 'PARTIALLY_PAID')`,
          [inv.id, targetPaymentStatus, inv.settled_at || inv.created_at || null, gateway.companyId, inv.customer_name || null]
        );
      }

      return { applied: true, invoiceId: inv.id, invoiceNumber: inv.invoice_number };
    }
  },

  STOCK_MOVEMENT_SYNC: {
    validate(op) {
      const mv = op.payload?.movement;
      if (!mv || typeof mv !== 'object' || !mv.movement_type) {
        throw new HybridError('STOCK_MOVEMENT_SYNC requires payload.movement.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(mv.id, 'payload.movement.id');
      assertUuid(mv.inventory_item_id, 'payload.movement.inventory_item_id');
      assertUuid(mv.location_id, 'payload.movement.location_id');
    },
    async apply(client, op, gateway) {
      const mv = op.payload.movement;
      await applyStockMovementRowTx(client, gateway.companyId, mv);
      return { applied: true, movementId: mv.id };
    }
  },

  SUPPLIER_PURCHASE_SYNC: {
    validate(op) {
      const p = op.payload;
      if (!p || typeof p !== 'object') {
        throw new HybridError('SUPPLIER_PURCHASE_SYNC requires object payload.', 'INVALID_PAYLOAD', 400);
      }
    },
    async apply(client, op, gateway) {
      const { purchase, items = [], payments = [], drawerMovements = [], stockMovements = [] } = op.payload;
      if (purchase) {
        await client.query(
        `INSERT INTO stock_purchases (
           id, company_id, supplier_id, location_id, purchase_number, invoice_reference,
           purchase_date, total_amount, paid_amount, payment_status, status, notes, created_by, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamptz, clock_timestamp()))
         ON CONFLICT (id) DO UPDATE SET
           paid_amount = EXCLUDED.paid_amount,
           payment_status = EXCLUDED.payment_status,
           status = EXCLUDED.status,
           updated_at = clock_timestamp()`,
        [
          purchase.id, gateway.companyId, purchase.supplier_id, purchase.location_id,
          purchase.purchase_number, purchase.invoice_reference || purchase.invoice_number || null, purchase.purchase_date,
          purchase.total_amount || 0, purchase.paid_amount || 0, purchase.payment_status || 'UNPAID',
          purchase.status || 'RECEIVED', purchase.notes || null, purchase.created_by || null, purchase.created_at || null
        ]
      );
      }
      for (const it of items) {
        const targetPurchaseId = it.purchase_id || purchase?.id;
        if (!targetPurchaseId) {
          throw new HybridError('Purchase item requires purchase_id.', 'INVALID_PAYLOAD', 400);
        }
        assertUuid(targetPurchaseId, 'payload.items[].purchase_id');
        if (purchase && it.purchase_id && it.purchase_id !== purchase.id) {
          throw new HybridError('Purchase item purchase_id does not match parent purchase.', 'VALIDATION_ERROR', 400);
        }
        const ownerCheck = await client.query(
          `SELECT id FROM stock_purchases WHERE id = $1 AND company_id = $2`,
          [targetPurchaseId, gateway.companyId]
        );
        if (ownerCheck.rowCount === 0) {
          throw new HybridError(`Purchase ${targetPurchaseId} not found for company.`, 'TENANT_OR_DEPENDENCY_ERROR', 403);
        }
        const qty = Number(it.input_quantity ?? it.quantity_received ?? it.quantity_ordered ?? 1);
        const baseQty = Number(it.base_quantity ?? it.quantity_received ?? it.quantity_ordered ?? qty);
        await client.query(
          `INSERT INTO stock_purchase_items (
             id, company_id, purchase_id, inventory_item_id, input_quantity, base_quantity, unit_cost, total_cost
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           ON CONFLICT (id) DO NOTHING`,
          [it.id, gateway.companyId, targetPurchaseId, it.inventory_item_id, qty, baseQty, it.unit_cost || 0, it.total_cost || 0]
        );
      }
      for (const sp of payments) {
        await client.query(
          `INSERT INTO supplier_payments (
             id, company_id, supplier_id, purchase_id, payment_date, amount, payment_method,
             payment_source, shift_id, reference_number, notes, recorded_by, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            sp.id, gateway.companyId, sp.supplier_id, sp.purchase_id || null, sp.payment_date, sp.amount,
            sp.payment_method, sp.payment_source || 'POS_CASH_DRAWER', sp.shift_id || null,
            sp.reference_number || null, sp.notes || null, sp.recorded_by, sp.created_at || null
          ]
        );
      }
      for (const dm of drawerMovements) {
        await applyCashDrawerMovementTx(client, gateway.companyId, dm);
      }
      for (const mv of stockMovements) {
        await applyStockMovementRowTx(client, gateway.companyId, mv);
      }
      return { applied: true };
    }
  },

  EXPENSE_BUNDLE_SYNC: {
    validate(op) {
      const e = op.payload?.expense;
      if (!e || typeof e !== 'object' || !e.expense_number) {
        throw new HybridError('EXPENSE_BUNDLE_SYNC requires payload.expense with expense_number.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(e.id, 'payload.expense.id');
    },
    async apply(client, op, gateway) {
      const { expense: e, payments = [], drawerMovements = [] } = op.payload;
      await client.query(
        `INSERT INTO expenses (
           id, company_id, location_id, expense_number, category_id, category_name_snapshot,
           subcategory_id, subcategory_name_snapshot, expense_class_snapshot, description,
           amount, paid_amount, incurred_date, vendor_payee, reference_number, notes,
           approval_status, payment_status, attachment_sync_status, recorded_by, approved_by, approved_at, created_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, COALESCE($23::timestamptz, clock_timestamp()))
         ON CONFLICT (id) DO UPDATE SET
           paid_amount = EXCLUDED.paid_amount,
           approval_status = EXCLUDED.approval_status,
           payment_status = EXCLUDED.payment_status,
           attachment_sync_status = EXCLUDED.attachment_sync_status,
           updated_at = clock_timestamp()`,
        [
          e.id, gateway.companyId, e.location_id || null, e.expense_number, e.category_id, e.category_name_snapshot,
          e.subcategory_id || null, e.subcategory_name_snapshot || null, e.expense_class_snapshot || 'OPERATING',
          e.description, e.amount, e.paid_amount || 0, e.incurred_date, e.vendor_payee || null,
          e.reference_number || null, e.notes || null, e.approval_status || 'APPROVED',
          e.payment_status || 'UNPAID', e.attachment_sync_status || 'NONE', e.recorded_by,
          e.approved_by || null, e.approved_at || null, e.created_at || null
        ]
      );
      for (const ep of payments) {
        await client.query(
          `INSERT INTO expense_payments (
             id, company_id, expense_id, payment_date, amount, payment_method, payment_source,
             shift_id, reference_number, notes, idempotency_key, status, recorded_by, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            ep.id, gateway.companyId, e.id, ep.payment_date, ep.amount, ep.payment_method, ep.payment_source,
            ep.shift_id || null, ep.reference_number || null, ep.notes || null, ep.idempotency_key || null,
            ep.status || 'POSTED', ep.recorded_by, ep.created_at || null
          ]
        );
      }
      for (const dm of drawerMovements) {
        await applyCashDrawerMovementTx(client, gateway.companyId, dm);
      }
      return { applied: true, expenseId: e.id };
    }
  },

  CASHIER_SHIFT_SYNC: {
    validate(op) {
      const sh = op.payload?.shift;
      if (!sh || typeof sh !== 'object') {
        throw new HybridError('CASHIER_SHIFT_SYNC requires payload.shift.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(sh.id, 'payload.shift.id');
    },
    async apply(client, op, gateway) {
      const { shift: sh, drawerMovements = [] } = op.payload;
      await client.query(
        `INSERT INTO cashier_shifts (
           id, company_id, cashier_id, opening_float, expected_cash, actual_cash,
           variance, status, opened_at, closed_at, notes
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9::timestamptz, clock_timestamp()), $10::timestamptz, $11)
         ON CONFLICT (id) DO UPDATE SET
           expected_cash = EXCLUDED.expected_cash,
           actual_cash = EXCLUDED.actual_cash,
           variance = EXCLUDED.variance,
           status = EXCLUDED.status,
           closed_at = COALESCE(EXCLUDED.closed_at, cashier_shifts.closed_at)
         WHERE cashier_shifts.status != 'CLOSED'`,
        [
          sh.id, gateway.companyId, sh.cashier_id,
          sh.opening_float ?? sh.opening_cash ?? 0,
          sh.expected_cash ?? 0,
          sh.actual_cash ?? sh.closing_cash ?? null,
          sh.variance ?? sh.cash_variance ?? null,
          sh.status || 'OPEN',
          sh.opened_at || null, sh.closed_at || null, sh.notes || null
        ]
      );
      for (const dm of drawerMovements) {
        await applyCashDrawerMovementTx(client, gateway.companyId, dm);
      }
      return { applied: true, shiftId: sh.id };
    }
  },

  REFUND_SYNC: {
    validate(op) {
      const rv = op.payload?.refundVoucher;
      if (!rv || typeof rv !== 'object') {
        throw new HybridError('REFUND_SYNC requires payload.refundVoucher.', 'INVALID_PAYLOAD', 400);
      }
      assertUuid(rv.id, 'payload.refundVoucher.id');
    },
    async apply(client, op, gateway) {
      const { refundVoucher: rv, allocations = [], creditNote = null } = op.payload;
      let invMeta = null;
      if (rv.invoice_id) {
        const invRes = await client.query(
          `SELECT invoice_number, financial_year, created_at::date AS invoice_date,
                  place_of_supply_state, is_interstate, cashier_id
           FROM invoices WHERE id = $1 AND company_id = $2`,
          [rv.invoice_id, gateway.companyId]
        );
        invMeta = invRes.rows[0] || null;
      }
      const createdBy = rv.created_by || rv.refunded_by || invMeta?.cashier_id;
      const finalStatus = rv.status || 'COMPLETED';
      await client.query(
        `INSERT INTO refund_vouchers (
           id, company_id, invoice_id, retained_record_id, amount,
           status, reason, created_by, created_at
         )
         VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7, COALESCE($8::timestamptz, clock_timestamp()))
         ON CONFLICT (id) DO NOTHING`,
        [
          rv.id, gateway.companyId, rv.invoice_id || null, rv.retained_record_id || null,
          rv.amount ?? rv.refund_amount,
          rv.reason || 'Synced refund', createdBy, rv.created_at || null
        ]
      );
      for (const al of allocations) {
        await client.query(
          `INSERT INTO refund_allocations (
             id, company_id, refund_voucher_id, payment_id, invoice_id, amount, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            al.id, gateway.companyId, rv.id, al.payment_id,
            al.invoice_id || rv.invoice_id, al.amount ?? al.allocated_amount, al.created_at || null
          ]
        );
      }
      if (finalStatus !== 'PENDING') {
        await client.query(
          `UPDATE refund_vouchers SET status = $2, updated_at = clock_timestamp() WHERE id = $1 AND status = 'PENDING'`,
          [rv.id, finalStatus]
        );
      }
      if (creditNote) {
        const cnNum = String(creditNote.credit_note_number || '').slice(0, 16);
        const cnTotal = creditNote.grand_total ?? creditNote.total_reversed ?? rv.amount ?? rv.refund_amount ?? 0;
        const cnCreatedBy = creditNote.created_by || creditNote.issued_by || createdBy;
        await client.query(
          `INSERT INTO gst_credit_notes (
             id, company_id, invoice_id, refund_voucher_id,
             credit_note_number, financial_year, original_invoice_number, original_invoice_date,
             place_of_supply_state, is_interstate, reason,
             subtotal_gross, total_taxable_amount, total_cgst_amount, total_sgst_amount, total_igst_amount,
             grand_total, created_by, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, COALESCE($19::timestamptz, clock_timestamp()))
           ON CONFLICT (id) DO NOTHING`,
          [
            creditNote.id, gateway.companyId, creditNote.invoice_id || rv.invoice_id, rv.id,
            cnNum, creditNote.financial_year || invMeta?.financial_year || '2026-27',
            creditNote.original_invoice_number || invMeta?.invoice_number || 'UNKNOWN',
            creditNote.original_invoice_date || invMeta?.invoice_date || new Date().toISOString().slice(0, 10),
            String(creditNote.place_of_supply_state || invMeta?.place_of_supply_state || '29').slice(0, 2),
            Boolean(creditNote.is_interstate ?? invMeta?.is_interstate),
            creditNote.reason || rv.reason || 'Synced credit note',
            creditNote.subtotal_gross ?? creditNote.subtotal_reversed ?? cnTotal,
            creditNote.total_taxable_amount ?? creditNote.subtotal_reversed ?? cnTotal,
            creditNote.total_cgst_amount ?? creditNote.cgst_reversed ?? 0,
            creditNote.total_sgst_amount ?? creditNote.sgst_reversed ?? 0,
            creditNote.total_igst_amount ?? creditNote.igst_reversed ?? 0,
            cnTotal, cnCreatedBy, creditNote.created_at || null
          ]
        );
      }
      return { applied: true, refundVoucherId: rv.id };
    }
  },

  INVOICE_DELETED_SYNC: {
    validate(op) {
      const invoiceId = op.payload?.invoice_id || op.payload?.invoiceId;
      assertUuid(invoiceId, 'payload.invoice_id');
    },
    async apply(client, op, gateway) {
      const invoiceId = op.payload.invoice_id || op.payload.invoiceId;
      const existing = await client.query(
        `SELECT id, payment_status FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [invoiceId, gateway.companyId]
      );
      if (existing.rowCount === 0) {
        return { applied: true, invoiceId, alreadyAbsent: true };
      }
      if (!['PENDING', 'DRAFT'].includes(existing.rows[0].payment_status)) {
        return {
          applied: false,
          invoiceId,
          skippedReason: `Cannot delete invoice in status ${existing.rows[0].payment_status}`
        };
      }
      await client.query(`DELETE FROM kot_items WHERE kot_id IN (SELECT id FROM kitchen_order_tickets WHERE invoice_id = $1)`, [invoiceId]);
      await client.query(`DELETE FROM kitchen_order_tickets WHERE invoice_id = $1 AND company_id = $2`, [invoiceId, gateway.companyId]);
      await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [invoiceId]);
      await client.query(`DELETE FROM invoices WHERE id = $1 AND company_id = $2`, [invoiceId, gateway.companyId]);
      return { applied: true, invoiceId, deleted: true };
    }
  }
};

async function applyStockMovementRowTx(client, companyId, mv) {
  const ins = await client.query(
    `INSERT INTO stock_movement_ledger (
       id, company_id, inventory_item_id, location_id, movement_type,
       quantity, balance_after, unit_cost, total_cost,
       source_type, source_id, source_reference, recipe_id, recipe_version,
       created_by, reason, notes, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, COALESCE($18::timestamptz, clock_timestamp()))
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [
      mv.id, companyId, mv.inventory_item_id, mv.location_id, mv.movement_type,
      mv.quantity, mv.balance_after, mv.unit_cost || 0, mv.total_cost || 0,
      mv.source_type || null, mv.source_id || null, mv.source_reference || null,
      mv.recipe_id || null, mv.recipe_version || null, mv.created_by || null,
      mv.reason || null, mv.notes || null, mv.created_at || null
    ]
  );

  // Only adjust stock_balances if this movement row was newly inserted (idempotent projection)
  if (ins.rows.length > 0) {
    const updBal = await client.query(
      `UPDATE stock_balances
       SET quantity_on_hand = quantity_on_hand + $4::numeric,
           average_cost = CASE
             WHEN $6 IN ('OPENING_STOCK', 'PURCHASE_RECEIPT') AND $5::numeric > 0 THEN $5::numeric
             ELSE average_cost
           END,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
       RETURNING id`,
      [companyId, mv.inventory_item_id, mv.location_id, Number(mv.quantity), Number(mv.unit_cost || 0), mv.movement_type]
    );
    if (updBal.rows.length === 0) {
      await client.query(
        `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
         VALUES ($1, $2, $3, $4, 0, $5)`,
        [companyId, mv.inventory_item_id, mv.location_id, Number(mv.quantity), Number(mv.unit_cost || 0)]
      );
    }
  }
}

async function applyCashDrawerMovementTx(client, companyId, dm) {
  await client.query(
    `INSERT INTO cash_drawer_movements (
       id, company_id, shift_id, movement_type, amount, source_type, source_id,
       reference_number, notes, recorded_by, created_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11::timestamptz, clock_timestamp()))
     ON CONFLICT (id) DO NOTHING`,
    [
      dm.id, companyId, dm.shift_id, dm.movement_type, dm.amount, dm.source_type, dm.source_id,
      dm.reference_number || null, dm.notes || null, dm.recorded_by, dm.created_at || null
    ]
  );
}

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

  if (!['HYBRID_ACTIVE', 'LOCAL_FAILOVER', 'CLOUD_PRIMARY', 'PROVISIONING', 'RECOVERY_REQUIRED'].includes(cfg.authority_mode)) {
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
    const users = await client.query(
      `SELECT u.id, u.company_id, u.role_id, r.code AS role_code, u.username, u.full_name,
              u.is_active, u.token_version,
              COALESCE(ARRAY_AGG(DISTINCT p.code) FILTER (WHERE p.code IS NOT NULL), '{}') AS permissions
       FROM users u
       JOIN roles r ON r.id = u.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       WHERE u.company_id = $1
       GROUP BY u.id, u.company_id, u.role_id, r.code, u.username, u.full_name, u.is_active, u.token_version`,
      [gateway.companyId]
    );
    const staffAuths = await client.query(
      `SELECT user_id, role_code, token_version, max_offline_until, is_revoked, revoked_at
       FROM offline_staff_authorizations
       WHERE gateway_id = $1`,
      [gateway.id]
    );

    await client.query('COMMIT');
    const cfg = cfgRes.rows[0] || {};
    return {
      configVersion: currentVersion,
      upToDate: requestedVersion === currentVersion,
      authorityMode: cfg.authority_mode || 'CLOUD_ONLY',
      authorityGeneration: Number(cfg.active_authority_generation || 1),
      activeGatewayId: cfg.active_gateway_id || null,
      hybridModeEnabled: Boolean(cfg.hybrid_mode_enabled),
      snapshot: {
        products: products.rows,
        categories: categories.rows,
        taxRates: taxRates.rows,
        recipes: recipes.rows,
        units: units.rows,
        tables: tables.rows,
        expenseCategories: expenseCategories.rows,
        printers: printers.rows,
        users: users.rows,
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
       COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED') AND operation_type = 'INVOICE_BUNDLE_SYNC')::int AS pending_invoices,
       COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED') AND operation_type = 'STOCK_MOVEMENT_SYNC')::int AS pending_stock_movements,
       COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED') AND operation_type = 'EXPENSE_BUNDLE_SYNC')::int AS pending_expenses,
       COUNT(*) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED') AND operation_type = 'PRINT_JOB_SYNC')::int AS pending_print_jobs,
       COUNT(*) FILTER (WHERE status IN ('CONFLICT', 'MANUAL_REVIEW'))::int AS failed_count,
       MIN(occurred_at) FILTER (WHERE status IN ('PENDING', 'PROCESSING', 'RETRY_REQUIRED')) AS oldest_pending_at
     FROM sync_outbox
     WHERE company_id = $1 AND outlet_id = $2`,
    [companyId, outletId]
  );

  const attStats = await dbPool.query(
    `SELECT COUNT(*)::int AS pending_attachments
     FROM expense_attachment_sync_queue
     WHERE company_id = $1 AND outlet_id = $2 AND upload_status IN ('PENDING', 'FAILED', 'UPLOADING')`,
    [companyId, outletId]
  );

  const recRun = await dbPool.query(
    `SELECT status, created_at FROM sync_reconciliation_runs
     WHERE company_id = $1 AND outlet_id = $2 ORDER BY created_at DESC LIMIT 1`,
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
    pendingInvoices: outboxStats.rows[0].pending_invoices,
    pendingPayments: outboxStats.rows[0].pending_invoices,
    pendingStockMovements: outboxStats.rows[0].pending_stock_movements,
    pendingExpenses: outboxStats.rows[0].pending_expenses,
    pendingAttachments: attStats.rows[0]?.pending_attachments || 0,
    pendingPrintJobs: outboxStats.rows[0].pending_print_jobs,
    lastAcknowledgedSeq: Number(cp?.last_contiguous_seq || 0),
    failedOperationCount: outboxStats.rows[0].failed_count,
    openConflictCount: conflictStats.rows[0].open_conflicts,
    oldestPendingAt: outboxStats.rows[0].oldest_pending_at,
    lastSuccessfulSyncAt: cp?.last_sync_at || gw?.last_sync_at || null,
    lastReconciliation: recRun.rows[0] || null,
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
