const { pool } = require('../config/database');
const { publishEventTx } = require('./realtime-events.service');

/**
 * Records an incremental operational change for hybrid replica synchronization
 * inside the caller's PostgreSQL transaction. No-ops cleanly when the company
 * has no hybrid-enabled outlet, keeping pure CLOUD_ONLY tenants zero-overhead.
 */
async function recordReplicaDeltaTx(
  client,
  {
    companyId,
    outletId = null,
    entityType,
    entityId,
    op = 'UPSERT',
    payload = {},
    sourceTxId = null
  }
) {
  if (!companyId || !entityType || !entityId) return null;

  const cfgCheck = await client.query(
    `SELECT outlet_id
     FROM outlet_hybrid_configs
     WHERE company_id = $1 AND hybrid_mode_enabled = TRUE
     LIMIT 1`,
    [companyId]
  );
  if (cfgCheck.rowCount === 0) {
    return null;
  }
  const resolvedOutletId = outletId || cfgCheck.rows[0].outlet_id;

  const ins = await client.query(
    `INSERT INTO hybrid_replica_changes (
       company_id, outlet_id, entity_type, entity_id, op, payload_json, source_tx_id
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     RETURNING replica_seq`,
    [
      companyId,
      resolvedOutletId,
      String(entityType),
      String(entityId),
      op === 'DELETE' ? 'DELETE' : 'UPSERT',
      JSON.stringify(payload || {}),
      sourceTxId ? String(sourceTxId) : null
    ]
  );

  const replicaSeq = Number(ins.rows[0]?.replica_seq || 0);
  try {
    await publishEventTx(client, {
      companyId,
      eventType: 'hybrid.replica_delta',
      aggregateType: String(entityType),
      aggregateId: String(entityId),
      minRole: 'GATEWAY',
      payload: { replicaSeq, entityType, entityId, op }
    });
  } catch {
    // Non-fatal if realtime_events table unavailable in minimal test harness
  }

  return replicaSeq;
}

/**
 * Fetches ordered incremental operational deltas since `sinceSeq` in a
 * REPEATABLE READ snapshot so no out-of-order gaps occur.
 */
async function fetchReplicaDelta({ gateway, sinceSeq = 0, limit = 100 }, dbPool = pool) {
  const safeSince = Math.max(0, Number(sinceSeq || 0));
  const safeLimit = Math.min(Math.max(Number(limit || 100), 1), 250);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const cfgRes = await client.query(
      `SELECT authority_mode, active_authority_generation, failover_lease_enabled,
              failover_lease_seconds, cloud_writer_lease_until, last_replica_seq
       FROM outlet_hybrid_configs
       WHERE company_id = $1 AND outlet_id = $2
       LIMIT 1`,
      [gateway.companyId, gateway.outletId]
    );
    const maxRes = await client.query(
      `SELECT COALESCE(MAX(replica_seq), 0)::bigint AS latest_seq
       FROM hybrid_replica_changes
       WHERE company_id = $1`,
      [gateway.companyId]
    );
    const changesRes = await client.query(
      `SELECT replica_seq, entity_type, entity_id, op, payload_json, created_at
       FROM hybrid_replica_changes
       WHERE company_id = $1 AND replica_seq > $2
       ORDER BY replica_seq ASC
       LIMIT $3`,
      [gateway.companyId, safeSince, safeLimit]
    );

    await client.query('COMMIT');
    const cfg = cfgRes.rows[0] || {};
    const latestSeq = Number(maxRes.rows[0]?.latest_seq || 0);
    const changes = changesRes.rows;
    const nextCursor = changes.length > 0
      ? Number(changes[changes.length - 1].replica_seq)
      : safeSince;

    return {
      authorityMode: cfg.authority_mode || 'CLOUD_ONLY',
      authorityGeneration: Number(cfg.active_authority_generation || 1),
      failoverLeaseEnabled: Boolean(cfg.failover_lease_enabled),
      cloudWriterLeaseUntil: cfg.cloud_writer_lease_until || null,
      latestReplicaSeq: latestSeq,
      nextCursor,
      hasMore: nextCursor < latestSeq,
      serverTime: new Date().toISOString(),
      changes
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function ackReplicaDelta({ gateway, lastReplicaSeq }, dbPool = pool) {
  const safeSeq = Math.max(0, Number(lastReplicaSeq || 0));
  await dbPool.query(
    `UPDATE outlet_hybrid_configs
     SET last_replica_seq = GREATEST(COALESCE(last_replica_seq, 0), $1),
         last_replica_acked_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE company_id = $2 AND outlet_id = $3`,
    [safeSeq, gateway.companyId, gateway.outletId]
  );
  return { acknowledgedReplicaSeq: safeSeq };
}

module.exports = {
  recordReplicaDeltaTx,
  fetchReplicaDelta,
  ackReplicaDelta
};
