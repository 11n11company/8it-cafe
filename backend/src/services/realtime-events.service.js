const crypto = require('crypto');
const { pool } = require('../config/database');
const logger = require('../utils/logger');

const EVENT_VERSION = 1;
const REALTIME_CHANNEL = 'cafe_realtime_events';
const DEFAULT_TICKET_TTL_SECONDS = 30;
const REPLAY_LOOKBACK_SEQ = 200;
const DEFAULT_EVENT_RETENTION_HOURS = 24;

const EVENT_CONTRACTS = Object.freeze({
  'table.updated': { version: EVENT_VERSION, aggregateType: 'TABLE', minRole: 'STAFF' },
  'table.merged': { version: EVENT_VERSION, aggregateType: 'TABLE', minRole: 'STAFF' },
  'table.transferred': { version: EVENT_VERSION, aggregateType: 'TABLE', minRole: 'CUSTOMER' },
  'table.group_updated': { version: EVENT_VERSION, aggregateType: 'TABLE', minRole: 'CUSTOMER' },
  'table.released': { version: EVENT_VERSION, aggregateType: 'TABLE', minRole: 'STAFF' },
  'billing.combined_requested': { version: EVENT_VERSION, aggregateType: 'BILLING', minRole: 'STAFF' },
  'billing.combined_completed': { version: EVENT_VERSION, aggregateType: 'INVOICE', minRole: 'STAFF' },
  'order.updated': { version: EVENT_VERSION, aggregateType: 'ORDER', minRole: 'CUSTOMER' },
  'digital_order.created': { version: EVENT_VERSION, aggregateType: 'QR_ORDER', minRole: 'STAFF' },
  'digital_order.updated': { version: EVENT_VERSION, aggregateType: 'QR_ORDER', minRole: 'CUSTOMER' },
  'service_call.created': { version: EVENT_VERSION, aggregateType: 'SERVICE_CALL', minRole: 'STAFF' },
  'service_call.updated': { version: EVENT_VERSION, aggregateType: 'SERVICE_CALL', minRole: 'CUSTOMER' },
  'kot.created': { version: EVENT_VERSION, aggregateType: 'KOT', minRole: 'STAFF' },
  'kot.cancelled': { version: EVENT_VERSION, aggregateType: 'KOT', minRole: 'STAFF' },
  'sale.completed': { version: EVENT_VERSION, aggregateType: 'INVOICE', minRole: 'STAFF' },
  'invoice.created': { version: EVENT_VERSION, aggregateType: 'INVOICE', minRole: 'STAFF' },
  'invoice.deleted': { version: EVENT_VERSION, aggregateType: 'INVOICE', minRole: 'MANAGER' },
  'invoice.refunded': { version: EVENT_VERSION, aggregateType: 'INVOICE', minRole: 'MANAGER' },
  'payment.updated': { version: EVENT_VERSION, aggregateType: 'PAYMENT', minRole: 'STAFF' },
  'inventory.updated': { version: EVENT_VERSION, aggregateType: 'INVENTORY', minRole: 'MANAGER' },
  'expense.updated': { version: EVENT_VERSION, aggregateType: 'EXPENSE', minRole: 'STAFF' },
  'reports.invalidate': { version: EVENT_VERSION, aggregateType: 'REPORT', minRole: 'MANAGER' },
  'menu.availability_changed': { version: EVENT_VERSION, aggregateType: 'MENU', minRole: 'CUSTOMER' },
  'loyalty.updated': { version: EVENT_VERSION, aggregateType: 'CUSTOMER', minRole: 'STAFF' },
  'print_job.available': { version: EVENT_VERSION, aggregateType: 'PRINT_JOB', minRole: 'AGENT' },
  'print_job.completed': { version: EVENT_VERSION, aggregateType: 'PRINT_JOB', minRole: 'STAFF' },
  'print_job.failed': { version: EVENT_VERSION, aggregateType: 'PRINT_JOB', minRole: 'STAFF' },
  'printer.status_changed': { version: EVENT_VERSION, aggregateType: 'PRINTER', minRole: 'STAFF' },
  'hybrid.admin_command_queued': { version: EVENT_VERSION, aggregateType: 'ADMIN_COMMAND', minRole: 'GATEWAY' },
  'admin.command.updated': { version: EVENT_VERSION, aggregateType: 'ADMIN_COMMAND', minRole: 'STAFF' },
  'hybrid.config_updated': { version: EVENT_VERSION, aggregateType: 'CONFIG', minRole: 'GATEWAY' },
  'hybrid.replica_delta': { version: EVENT_VERSION, aggregateType: 'REPLICA', minRole: 'GATEWAY' },
  'authority.changed': { version: EVENT_VERSION, aggregateType: 'AUTHORITY', minRole: 'STAFF' }
});

const MANAGER_ROLES = new Set(['ADMIN', 'STORE_MANAGER']);
const STAFF_ROLES = new Set(['ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER']);

function isPrincipalAuthorizedForEvent(principal, event) {
  if (!principal || !event) return false;
  if (principal.companyId !== event.companyId) return false;

  const minRole = event.minRole || EVENT_CONTRACTS[event.type]?.minRole || 'MANAGER';

  if (principal.principalType === 'GATEWAY') {
    return minRole === 'GATEWAY' || event.type.startsWith('hybrid.');
  }

  if (principal.principalType === 'AGENT') {
    return minRole === 'AGENT' || event.type === 'printer.status_changed';
  }

  if (principal.principalType === 'CUSTOMER') {
    if (event.type === 'menu.availability_changed') return true;
    if ((event.type === 'digital_order.updated' || event.type === 'service_call.updated') && principal.guestSessionId && event.payload?.guestSessionId) {
      return principal.guestSessionId === event.payload.guestSessionId;
    }
    if (event.type === 'order.updated') {
      if (principal.tableSessionId && event.tableSessionId && principal.tableSessionId === event.tableSessionId) {
        return true;
      }
      if (
        principal.guestSessionId &&
        Array.isArray(event.payload?.guestSessionIds) &&
        event.payload.guestSessionIds.includes(principal.guestSessionId)
      ) {
        return true;
      }
      return false;
    }
    return false;
  }

  // STAFF principal
  const role = String(principal.roleCode || '').toUpperCase();
  if (minRole === 'MANAGER') {
    return MANAGER_ROLES.has(role);
  }
  if (minRole === 'STAFF' || minRole === 'AGENT' || minRole === 'CUSTOMER') {
    return STAFF_ROLES.has(role);
  }
  return false;
}

/**
 * Persists a durable event row inside the caller's PostgreSQL transaction and emits
 * pg_notify('cafe_realtime_events', ...). Because pg_notify is transactional in PostgreSQL,
 * rolled-back transactions never emit notifications.
 */
async function publishEventTx(
  dbClient,
  {
    companyId,
    eventType,
    aggregateType = null,
    aggregateId = null,
    tableSessionId = null,
    payload = {}
  }
) {
  if (!companyId || !eventType) return null;
  const contract = EVENT_CONTRACTS[eventType];
  if (!contract) {
    throw new Error(`Unknown realtime eventType: ${eventType}`);
  }

  const resolvedAggregateType = aggregateType || contract.aggregateType;
  const res = await dbClient.query(
    `INSERT INTO realtime_events (
       company_id, event_type, event_version, aggregate_type, aggregate_id,
       min_role, table_session_id, payload
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING id, event_seq, created_at`,
    [
      companyId,
      eventType,
      contract.version,
      resolvedAggregateType,
      aggregateId,
      contract.minRole,
      tableSessionId,
      JSON.stringify(payload || {})
    ]
  );

  const row = res?.rows?.[0];
  if (!row) return null;
  const envelope = {
    id: row.id,
    seq: Number(row.event_seq),
    companyId,
    type: eventType,
    version: contract.version,
    aggregateType: resolvedAggregateType,
    aggregateId: aggregateId || null,
    minRole: contract.minRole,
    tableSessionId: tableSessionId || null,
    payload: payload || {},
    ts: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };

  // pg_notify payload limit is 8000 bytes; keep envelopes compact
  let serialized = JSON.stringify(envelope);
  if (Buffer.byteLength(serialized, 'utf8') > 7500) {
    serialized = JSON.stringify({ ...envelope, payload: { truncated: true } });
  }

  await dbClient.query(`SELECT pg_notify($1, $2)`, [REALTIME_CHANNEL, serialized]);
  return envelope;
}

/**
 * Best-effort event publication outside an explicit transaction.
 * Failures are logged and never break the primary POS request.
 */
async function publishEventBestEffort(dbPool, eventInput) {
  try {
    return await publishEventTx(dbPool || pool, eventInput);
  } catch (err) {
    logger.warn('Best-effort realtime event publication skipped', {
      eventType: eventInput?.eventType,
      error: err.message
    });
    return null;
  }
}

/**
 * Fetches missed durable events after `sinceSeq` for an authenticated principal.
 * Includes a small lookback window (REPLAY_LOOKBACK_SEQ) so out-of-order commits
 * (e.g. seq 101 committing after seq 102) are never missed; callers deduplicate by event.id.
 */
async function fetchEventsSince(
  dbPool,
  { companyId, sinceSeq = 0, limit = 200, principalType, roleCode, tableSessionId = null, guestSessionId = null }
) {
  const db = dbPool || pool;
  const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 100, 1), 500);
  const safeSeq = Math.max(parseInt(sinceSeq, 10) || 0, 0);
  const effectiveFromSeq = safeSeq > 0 ? Math.max(0, safeSeq - REPLAY_LOOKBACK_SEQ) : 0;

  const [res, minRes] = await Promise.all([
    db.query(
      `SELECT id, event_seq, company_id, event_type, event_version,
              aggregate_type, aggregate_id, min_role, table_session_id, payload, created_at
       FROM realtime_events
       WHERE company_id = $1 AND event_seq > $2
       ORDER BY event_seq ASC
       LIMIT $3`,
      [companyId, effectiveFromSeq, safeLimit]
    ),
    safeSeq > 0
      ? db.query(
          `SELECT MIN(event_seq) AS min_seq FROM realtime_events WHERE company_id = $1`,
          [companyId]
        )
      : Promise.resolve({ rows: [{ min_seq: null }] })
  ]);

  const minSeqRaw = minRes.rows[0]?.min_seq;
  const minSeq = minSeqRaw !== null && minSeqRaw !== undefined ? Number(minSeqRaw) : null;
  const requiresFullResync = Boolean(
    (safeSeq > 0 && minSeq !== null && safeSeq < (minSeq - 1)) ||
    res.rows.length >= safeLimit
  );

  const principal = { companyId, principalType, roleCode, tableSessionId, guestSessionId };
  const events = [];
  let latestSeq = safeSeq;

  for (const r of res.rows) {
    const seq = Number(r.event_seq);
    if (seq > latestSeq) latestSeq = seq;
    const envelope = {
      id: r.id,
      seq,
      companyId: r.company_id,
      type: r.event_type,
      version: r.event_version,
      aggregateType: r.aggregate_type,
      aggregateId: r.aggregate_id,
      minRole: r.min_role,
      tableSessionId: r.table_session_id,
      payload: r.payload || {},
      ts: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at)
    };
    if (isPrincipalAuthorizedForEvent(principal, envelope)) {
      events.push(envelope);
    }
  }

  return { events, latestSeq, requiresFullResync };
}

function hashTicket(rawTicket) {
  return crypto.createHash('sha256').update(String(rawTicket)).digest('hex');
}

/**
 * Issues a short-lived, single-use opaque WebSocket connection ticket.
 */
async function issueConnectionTicket(
  dbPool,
  {
    companyId,
    userId = null,
    agentId = null,
    guestSessionId = null,
    principalType = 'STAFF',
    roleCode,
    tokenVersion = 1,
    tableSessionId = null,
    origin = null,
    ttlSeconds = DEFAULT_TICKET_TTL_SECONDS
  }
) {
  const resolvedAgentId = agentId || (principalType === 'CUSTOMER' ? guestSessionId : null);
  const rawTicket = crypto.randomBytes(32).toString('hex');
  const ticketHash = hashTicket(rawTicket);
  const safeTtl = Math.min(Math.max(parseInt(ttlSeconds, 10) || DEFAULT_TICKET_TTL_SECONDS, 5), 120);

  const res = await (dbPool || pool).query(
    `INSERT INTO ws_connection_tickets (
       ticket_hash, company_id, user_id, agent_id, principal_type,
       role_code, token_version, table_session_id, origin, expires_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9, clock_timestamp() + ($10 || ' seconds')::interval
     )
     RETURNING expires_at`,
    [
      ticketHash,
      companyId,
      userId,
      resolvedAgentId,
      principalType,
      roleCode,
      tokenVersion,
      tableSessionId,
      origin || null,
      safeTtl
    ]
  );

  return {
    ticket: rawTicket,
    expiresAt: res.rows[0].expires_at,
    expiresInSeconds: safeTtl
  };
}

/**
 * Atomically consumes a single-use WebSocket connection ticket and validates
 * origin binding plus active user/agent session state.
 */
async function consumeConnectionTicket(dbPool, rawTicket, requestOrigin = null) {
  if (!rawTicket || typeof rawTicket !== 'string' || rawTicket.length < 32) {
    return null;
  }

  const ticketHash = hashTicket(rawTicket);
  const db = dbPool || pool;

  const res = await db.query(
    `UPDATE ws_connection_tickets
     SET consumed_at = clock_timestamp()
     WHERE ticket_hash = $1
       AND consumed_at IS NULL
       AND expires_at > clock_timestamp()
     RETURNING company_id, user_id, agent_id, principal_type, role_code,
               token_version, table_session_id, origin, expires_at`,
    [ticketHash]
  );

  if (res.rows.length === 0) {
    return null;
  }

  const row = res.rows[0];
  if (row.origin && requestOrigin && row.origin !== requestOrigin) {
    return null;
  }

  if (row.principal_type === 'STAFF' && row.user_id) {
    const uRes = await db.query(
      `SELECT is_active, token_version FROM users WHERE id = $1 AND company_id = $2`,
      [row.user_id, row.company_id]
    );
    if (
      uRes.rows.length === 0 ||
      !uRes.rows[0].is_active ||
      Number(uRes.rows[0].token_version) !== Number(row.token_version)
    ) {
      return null;
    }
  }

  if (row.principal_type === 'AGENT' && row.agent_id) {
    const aRes = await db.query(
      `SELECT is_active FROM print_agents WHERE id = $1 AND company_id = $2`,
      [row.agent_id, row.company_id]
    );
    if (aRes.rows.length === 0 || !aRes.rows[0].is_active) {
      return null;
    }
  }

  if (row.principal_type === 'GATEWAY' && row.agent_id) {
    const gRes = await db.query(
      `SELECT is_active FROM hybrid_gateways WHERE id = $1 AND company_id = $2`,
      [row.agent_id, row.company_id]
    );
    if (gRes.rows.length === 0 || !gRes.rows[0].is_active) {
      return null;
    }
  }

  if (row.principal_type === 'CUSTOMER' && row.agent_id) {
    const gsRes = await db.query(
      `SELECT id FROM qr_guest_sessions
       WHERE id = $1 AND company_id = $2 AND is_active = TRUE AND expires_at > CURRENT_TIMESTAMP`,
      [row.agent_id, row.company_id]
    );
    if (gsRes.rows.length === 0) {
      return null;
    }
  }

  return {
    companyId: row.company_id,
    userId: row.user_id,
    agentId: row.agent_id,
    guestSessionId: row.principal_type === 'CUSTOMER' ? row.agent_id : null,
    principalType: row.principal_type,
    roleCode: row.role_code,
    tokenVersion: Number(row.token_version),
    tableSessionId: row.table_session_id
  };
}

/**
 * Cleans up expired/consumed WebSocket connection tickets and expired realtime_events rows.
 * Never touches invoices, retained_invoices, print_jobs, or audit_logs.
 */
async function cleanupRealtimeRetention(dbPool, { eventRetentionHours } = {}) {
  const db = dbPool || pool;
  const parsedHours = parseInt(
    eventRetentionHours !== undefined ? eventRetentionHours : (process.env.REALTIME_EVENT_RETENTION_HOURS || DEFAULT_EVENT_RETENTION_HOURS),
    10
  );
  const safeHours = Number.isFinite(parsedHours) ? Math.min(Math.max(parsedHours, 1), 720) : DEFAULT_EVENT_RETENTION_HOURS;

  const ticketRes = await db.query(
    `DELETE FROM ws_connection_tickets
     WHERE expires_at < clock_timestamp() - INTERVAL '1 hour'
        OR (consumed_at IS NOT NULL AND consumed_at < clock_timestamp() - INTERVAL '1 hour')`
  );

  const eventRes = await db.query(
    `DELETE FROM realtime_events
     WHERE created_at < clock_timestamp() - ($1 || ' hours')::interval`,
    [safeHours]
  );

  return {
    deletedTickets: ticketRes.rowCount || 0,
    deletedEvents: eventRes.rowCount || 0,
    retentionHours: safeHours
  };
}

module.exports = {
  EVENT_VERSION,
  REALTIME_CHANNEL,
  EVENT_CONTRACTS,
  isPrincipalAuthorizedForEvent,
  publishEventTx,
  publishEventBestEffort,
  fetchEventsSince,
  issueConnectionTicket,
  consumeConnectionTicket,
  cleanupRealtimeRetention
};
