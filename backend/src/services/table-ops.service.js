/**
 * Cafe Cloud POS - Advanced Table Management & Consolidated Billing Service
 *
 * Implements transactional, deadlock-safe operations for:
 *  - Merging available tables (2, 3, or more) into a shared dining group
 *  - Extending occupied sessions / merged groups with additional tables
 *  - Merging multiple occupied unpaid sessions (with explicit confirmation)
 *  - Releasing unused tables from a merged dining group
 *  - Reconfiguring merged dining group membership atomically
 *  - Transferring sessions between physical tables or independent billing groups
 *  - Waiter combined-bill requests & Cashier consolidated checkout
 *  - Table operation audit history
 */

const { pool } = require('../config/database');
const { TableError } = require('./table.service');
const { createInvoice, calculateCartPreview } = require('./billing.service');
const { recordAuditEvent } = require('./audit.service');
const { publishEventTx } = require('./realtime-events.service');
const { getLocalGatewayPrintOwnershipTx, maybeEnqueueLocalOutboxTx } = require('./hybrid-sync.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(id, label = 'ID') {
  if (!id || !UUID_REGEX.test(String(id))) {
    throw new TableError(`Invalid ${label}.`, 'VALIDATION_ERROR', 400);
  }
}

function formatGroupLabel(labels) {
  return labels.filter(Boolean).join(' + ');
}

async function recordTableOpHistoryTx(client, {
  companyId,
  operationType,
  sourceTableIds = null,
  destinationTableIds = null,
  affectedSessionIds = null,
  diningGroupId = null,
  invoiceId = null,
  performedBy = null,
  reason = null,
  details = null
}) {
  const histRes = await client.query(
    `INSERT INTO table_operation_history (
       company_id, operation_type, source_table_ids, destination_table_ids,
       affected_session_ids, dining_group_id, invoice_id, performed_by, reason, details
     ) VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6, $7, $8, $9, $10::jsonb)
     RETURNING *`,
    [
      companyId,
      operationType,
      sourceTableIds ? JSON.stringify(sourceTableIds) : null,
      destinationTableIds ? JSON.stringify(destinationTableIds) : null,
      affectedSessionIds ? JSON.stringify(affectedSessionIds) : null,
      diningGroupId,
      invoiceId,
      performedBy,
      reason,
      details ? JSON.stringify(details) : null
    ]
  );

  let diningGroup = null;
  let members = [];
  if (diningGroupId) {
    const dgRes = await client.query(`SELECT * FROM table_dining_groups WHERE id = $1 AND company_id = $2`, [diningGroupId, companyId]);
    if (dgRes.rows.length > 0) {
      diningGroup = dgRes.rows[0];
      const memRes = await client.query(`SELECT * FROM table_dining_group_members WHERE dining_group_id = $1`, [diningGroupId]);
      members = memRes.rows;
    }
  }

  await maybeEnqueueLocalOutboxTx(client, {
    companyId,
    aggregateType: 'TABLE_OP',
    aggregateId: histRes.rows[0].id,
    operationType: 'TABLE_OP_SYNC',
    payload: {
      history: histRes.rows[0],
      diningGroup,
      members
    }
  });

  await recordAuditEvent({
    companyId,
    userId: performedBy,
    action: `TABLE_OP_${operationType}`,
    entityType: diningGroupId ? 'TABLE_DINING_GROUP' : 'TABLE_SESSION',
    entityId: diningGroupId || (Array.isArray(affectedSessionIds) ? affectedSessionIds[0] : null) || null,
    newValues: {
      operationType,
      sourceTableIds,
      destinationTableIds,
      affectedSessionIds,
      invoiceId,
      reason,
      ...(details || {})
    }
  }, client);
}

/**
 * Resolves explicit billingGroupIds and/or single-group tableIds into locked billing group rows.
 * Multi-group tables require explicit billingGroupId rather than guessing.
 */
async function resolveAndLockTargetBillingGroupsTx(client, companyId, { tableIds = [], billingGroupIds = [] }) {
  const uniqueBgIds = [...new Set((billingGroupIds || []).filter(Boolean))];
  const uniqueTableIds = [...new Set((tableIds || []).filter(Boolean))];

  for (const id of uniqueBgIds) assertUuid(id, 'billingGroupId');
  for (const id of uniqueTableIds) assertUuid(id, 'tableId');

  const resolvedMap = new Map();

  if (uniqueBgIds.length > 0) {
    const sortedBg = [...uniqueBgIds].sort();
    const bgRes = await client.query(
      `SELECT g.id, g.table_id, g.group_index, g.group_suffix, g.display_label, g.is_active,
              t.table_number, t.name AS table_name, t.is_active AS table_active,
              COALESCE(t.billing_group_count, 1)::INT AS billing_group_count
       FROM table_billing_groups g
       JOIN restaurant_tables t ON t.id = g.table_id
       WHERE g.id = ANY($1::uuid[]) AND g.company_id = $2
       ORDER BY g.id ASC
       FOR UPDATE OF g`,
      [sortedBg, companyId]
    );
    if (bgRes.rows.length !== uniqueBgIds.length) {
      throw new TableError('One or more selected billing groups were not found.', 'BILLING_GROUP_NOT_FOUND', 404);
    }
    for (const r of bgRes.rows) {
      if (!r.is_active || !r.table_active) {
        throw new TableError(`Billing group "${r.display_label}" is inactive.`, 'TABLE_INACTIVE', 400);
      }
      resolvedMap.set(r.id, r);
    }
  }

  if (uniqueTableIds.length > 0) {
    const sortedTbl = [...uniqueTableIds].sort();
    const tblRes = await client.query(
      `SELECT t.id AS table_id, t.table_number, t.name AS table_name, t.is_active AS table_active,
              COALESCE(t.billing_group_count, 1)::INT AS billing_group_count
       FROM restaurant_tables t
       WHERE t.id = ANY($1::uuid[]) AND t.company_id = $2
       ORDER BY t.id ASC
       FOR UPDATE OF t`,
      [sortedTbl, companyId]
    );
    if (tblRes.rows.length !== uniqueTableIds.length) {
      throw new TableError('One or more selected tables were not found.', 'TABLE_NOT_FOUND', 404);
    }
    for (const t of tblRes.rows) {
      if (!t.table_active) {
        throw new TableError(`Table "${t.table_name}" is inactive.`, 'TABLE_INACTIVE', 400);
      }
      const gRes = await client.query(
        `SELECT g.id, g.table_id, g.group_index, g.group_suffix, g.display_label, g.is_active,
                $3::int AS table_number, $4::text AS table_name, $5::boolean AS table_active,
                $6::int AS billing_group_count
         FROM table_billing_groups g
         WHERE g.table_id = $1 AND g.company_id = $2 AND g.is_active = TRUE
         ORDER BY g.group_index ASC
         FOR UPDATE OF g`,
        [t.table_id, companyId, t.table_number, t.table_name, t.table_active, t.billing_group_count]
      );
      const alreadySelectedForTable = [...resolvedMap.values()].some((x) => x.table_id === t.table_id);
      if (alreadySelectedForTable) continue;
      if (gRes.rows.length > 1) {
        throw new TableError(
          `Table ${t.table_number} has ${gRes.rows.length} independent billing groups. Please select the exact billing group.`,
          'BILLING_GROUP_REQUIRED',
          400
        );
      }
      if (gRes.rows.length === 0) {
        throw new TableError(`Table ${t.table_number} has no active billing groups.`, 'BILLING_GROUP_NOT_FOUND', 404);
      }
      resolvedMap.set(gRes.rows[0].id, gRes.rows[0]);
    }
  }

  return [...resolvedMap.values()].sort((a, b) => (a.table_number - b.table_number) || (a.group_index - b.group_index));
}

async function assertSessionSafeToMergeOrConsolidateTx(client, companyId, session) {
  if (session.closed_at || session.status === 'COMPLETED' || session.status === 'CANCELLED' || session.status === 'MERGED') {
    throw new TableError('Cannot merge or combine a closed, settled, or cancelled session.', 'SESSION_ALREADY_CLOSED', 400);
  }
  if (session.invoice_id) {
    const invRes = await client.query(
      `SELECT id, payment_status FROM invoices WHERE id = $1 AND company_id = $2`,
      [session.invoice_id, companyId]
    );
    if (invRes.rows.length > 0) {
      throw new TableError('Cannot merge or combine a session that already has an issued invoice.', 'INVOICE_ALREADY_ISSUED', 409);
    }
  }
  if (session.status === 'PAYMENT_PENDING') {
    throw new TableError('Cannot merge or combine a session with a pending payment authorization.', 'PAYMENT_PENDING', 409);
  }
}

async function refreshDiningGroupLabelTx(client, companyId, diningGroupId) {
  const memRes = await client.query(
    `SELECT m.id, m.table_id, m.billing_group_id, m.is_primary, g.display_label, t.table_number
     FROM table_dining_group_members m
     JOIN table_billing_groups g ON g.id = m.billing_group_id
     JOIN restaurant_tables t ON t.id = m.table_id
     WHERE m.dining_group_id = $1 AND m.company_id = $2 AND m.released_at IS NULL
     ORDER BY t.table_number ASC, g.group_index ASC`,
    [diningGroupId, companyId]
  );
  const label = formatGroupLabel(memRes.rows.map((r) => r.display_label));
  const dgRes = await client.query(
    `UPDATE table_dining_groups
     SET display_label = $1, updated_at = clock_timestamp()
     WHERE id = $2 AND company_id = $3
     RETURNING table_session_id`,
    [label, diningGroupId, companyId]
  );
  const sessionId = dgRes.rows[0]?.table_session_id;
  if (sessionId) {
    await client.query(
      `UPDATE table_sessions
       SET group_label_snapshot = $1, updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3`,
      [label, sessionId, companyId]
    );
  }
  return {
    displayLabel: label,
    memberTableIds: [...new Set(memRes.rows.map((r) => r.table_id))],
    memberBillingGroupIds: memRes.rows.map((r) => r.billing_group_id),
    memberLabels: memRes.rows.map((r) => r.display_label),
    tableSessionId: sessionId || null
  };
}

/**
 * Merges 2+ vacant tables, an occupied session + vacant table(s),
 * or 2+ occupied unpaid sessions (when confirmOccupiedMerge = true).
 */
async function mergeTables(companyId, payload = {}, userId) {
  const {
    tableIds = [],
    billingGroupIds = [],
    targetSessionId = null,
    confirmOccupiedMerge = false,
    customerName = null,
    notes = null,
    reason = null
  } = payload;

  if (targetSessionId) assertUuid(targetSessionId, 'targetSessionId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const groups = await resolveAndLockTargetBillingGroupsTx(client, companyId, { tableIds, billingGroupIds });
    if (groups.length < 2) {
      throw new TableError('At least 2 tables or billing groups are required to merge.', 'VALIDATION_ERROR', 400);
    }

    const bgIds = groups.map((g) => g.id);

    // Check if any billing group is already in an active merged dining group
    const existingDgRes = await client.query(
      `SELECT m.billing_group_id, dg.id AS dining_group_id, dg.display_label
       FROM table_dining_group_members m
       JOIN table_dining_groups dg ON dg.id = m.dining_group_id
       WHERE m.billing_group_id = ANY($1::uuid[]) AND m.company_id = $2
         AND m.released_at IS NULL AND dg.status = 'ACTIVE'`,
      [bgIds, companyId]
    );
    if (existingDgRes.rows.length > 0) {
      throw new TableError(
        `One or more selected tables are already in merged group "${existingDgRes.rows[0].display_label}". Use Add Table to extend that group.`,
        'ALREADY_IN_MERGED_GROUP',
        409
      );
    }

    // Check for active QR reservations blocking vacant selection
    const qrPendingRes = await client.query(
      `SELECT requested_billing_group_id
       FROM qr_order_requests
       WHERE requested_billing_group_id = ANY($1::uuid[])
         AND company_id = $2
         AND is_initial_reservation = TRUE
         AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
         AND expires_at > CURRENT_TIMESTAMP
       LIMIT 1`,
      [bgIds, companyId]
    );
    if (qrPendingRes.rows.length > 0) {
      throw new TableError(
        'One of the selected tables has a pending QR customer order awaiting waiter approval.',
        'QR_ORDER_PENDING_CONFLICT',
        409
      );
    }

    // Lock any active sessions on the selected billing groups in sorted order
    const activeSessionsRes = await client.query(
      `SELECT s.*
       FROM table_sessions s
       WHERE s.billing_group_id = ANY($1::uuid[]) AND s.company_id = $2 AND s.closed_at IS NULL
       ORDER BY s.id ASC
       FOR UPDATE OF s`,
      [bgIds, companyId]
    );
    const activeSessions = activeSessionsRes.rows;
    for (const s of activeSessions) {
      await assertSessionSafeToMergeOrConsolidateTx(client, companyId, s);
    }

    if (activeSessions.length > 1 && !confirmOccupiedMerge) {
      throw new TableError(
        'Multiple occupied sessions selected. Explicit same-party confirmation is required to merge occupied bills.',
        'OCCUPIED_MERGE_CONFIRMATION_REQUIRED',
        409
      );
    }

    let primarySession = null;
    if (targetSessionId) {
      primarySession = activeSessions.find((s) => s.id === targetSessionId) || null;
      if (!primarySession) {
        throw new TableError('Target session is not active on the selected tables.', 'SESSION_NOT_FOUND', 404);
      }
    } else if (activeSessions.length >= 1) {
      // Pick earliest started active session as primary
      primarySession = [...activeSessions].sort((a, b) => new Date(a.started_at) - new Date(b.started_at))[0];
    }

    const primaryGroup = primarySession
      ? groups.find((g) => g.id === primarySession.billing_group_id) || groups[0]
      : groups[0];
    const displayLabel = formatGroupLabel(groups.map((g) => g.display_label));

    // Create table_dining_groups record
    const dgInsert = await client.query(
      `INSERT INTO table_dining_groups (
         company_id, primary_table_id, primary_billing_group_id, table_session_id,
         display_label, status, created_by
       ) VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)
       RETURNING *`,
      [
        companyId,
        primaryGroup.table_id,
        primaryGroup.id,
        primarySession ? primarySession.id : null,
        displayLabel,
        userId
      ]
    );
    const diningGroup = dgInsert.rows[0];

    // If all selected tables were vacant, create one shared active session on primaryGroup
    if (!primarySession) {
      const sessInsert = await client.query(
        `INSERT INTO table_sessions (
           company_id, table_id, billing_group_id, group_label_snapshot,
           waiter_id, customer_name, status, guest_count, notes, dining_group_id
         ) VALUES ($1, $2, $3, $4, $5, $6, 'OCCUPIED', $7, $8, $9)
         RETURNING *`,
        [
          companyId,
          primaryGroup.table_id,
          primaryGroup.id,
          displayLabel,
          userId,
          customerName ? String(customerName).trim().slice(0, 150) : null,
          Math.max(2, groups.length * 2),
          notes || `Merged seating: ${displayLabel}`,
          diningGroup.id
        ]
      );
      primarySession = sessInsert.rows[0];
      await client.query(
        `UPDATE table_dining_groups SET table_session_id = $1 WHERE id = $2`,
        [primarySession.id, diningGroup.id]
      );
    } else {
      // Absorb any additional occupied sessions into primarySession
      const sourceSessions = activeSessions.filter((s) => s.id !== primarySession.id);
      let resolvedCustomerName = primarySession.customer_name || (customerName ? String(customerName).trim() : null);

      for (const src of sourceSessions) {
        if (!resolvedCustomerName && src.customer_name) {
          resolvedCustomerName = src.customer_name;
        }
        await client.query(
          `UPDATE table_order_items SET session_id = $1, updated_at = clock_timestamp()
           WHERE session_id = $2 AND company_id = $3`,
          [primarySession.id, src.id, companyId]
        );
        await client.query(
          `UPDATE kots SET table_session_id = $1, table_id = $2
           WHERE table_session_id = $3 AND company_id = $4`,
          [primarySession.id, primaryGroup.table_id, src.id, companyId]
        );
        await client.query(
          `UPDATE stock_reservations
           SET table_session_id = $1, billing_group_id = $2, updated_at = clock_timestamp()
           WHERE table_session_id = $3 AND company_id = $4`,
          [primarySession.id, primaryGroup.id, src.id, companyId]
        );
        await client.query(
          `UPDATE qr_guest_sessions
           SET authorized_table_session_id = $1
           WHERE authorized_table_session_id = $2 AND company_id = $3`,
          [primarySession.id, src.id, companyId]
        );
        await client.query(
          `UPDATE qr_order_requests
           SET approved_table_session_id = $1
           WHERE approved_table_session_id = $2 AND company_id = $3`,
          [primarySession.id, src.id, companyId]
        );
        await client.query(
          `UPDATE waiter_service_calls
           SET table_session_id = $1
           WHERE table_session_id = $2 AND company_id = $3`,
          [primarySession.id, src.id, companyId]
        );
        await client.query(
          `UPDATE table_sessions
           SET status = 'MERGED',
               closed_at = clock_timestamp(),
               dining_group_id = $1,
               notes = COALESCE(notes || ' | ', '') || $2,
               updated_at = clock_timestamp()
           WHERE id = $3 AND company_id = $4`,
          [diningGroup.id, `Merged into session ${primarySession.id}`, src.id, companyId]
        );
      }

      await client.query(
        `UPDATE table_sessions
         SET dining_group_id = $1,
             group_label_snapshot = $2,
             customer_name = COALESCE($3, customer_name),
             updated_at = clock_timestamp()
         WHERE id = $4 AND company_id = $5`,
        [diningGroup.id, displayLabel, resolvedCustomerName, primarySession.id, companyId]
      );
    }

    // Insert group members
    for (const g of groups) {
      await client.query(
        `INSERT INTO table_dining_group_members (
           company_id, dining_group_id, table_id, billing_group_id, is_primary
         ) VALUES ($1, $2, $3, $4, $5)`,
        [companyId, diningGroup.id, g.table_id, g.id, g.id === primaryGroup.id]
      );
    }

    const opType = activeSessions.length > 1 ? 'MERGE_SESSIONS' : 'MERGE_TABLES';
    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: opType,
      sourceTableIds: groups.map((g) => g.table_id),
      destinationTableIds: [primaryGroup.table_id],
      affectedSessionIds: activeSessions.length > 0 ? activeSessions.map((s) => s.id) : [primarySession.id],
      diningGroupId: diningGroup.id,
      performedBy: userId,
      reason,
      details: { displayLabel, memberBillingGroupIds: bgIds }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'table.merged',
      aggregateId: diningGroup.id,
      tableSessionId: primarySession.id,
      payload: {
        diningGroupId: diningGroup.id,
        displayLabel,
        tableIds: groups.map((g) => g.table_id),
        tableSessionId: primarySession.id
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: primaryGroup.table_id,
      tableSessionId: primarySession.id,
      payload: { diningGroupId: diningGroup.id, action: opType }
    });

    await client.query('COMMIT');
    return {
      diningGroupId: diningGroup.id,
      displayLabel,
      tableSessionId: primarySession.id,
      primaryTableId: primaryGroup.table_id,
      primaryBillingGroupId: primaryGroup.id,
      memberTableIds: groups.map((g) => g.table_id),
      memberBillingGroupIds: bgIds
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Adds 1+ vacant tables or billing groups to an existing active merged dining group.
 */
async function extendDiningGroup(companyId, diningGroupId, { tableIds = [], billingGroupIds = [], reason = null }, userId) {
  assertUuid(diningGroupId, 'diningGroupId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const dgRes = await client.query(
      `SELECT * FROM table_dining_groups
       WHERE id = $1 AND company_id = $2 AND status = 'ACTIVE'
       FOR UPDATE`,
      [diningGroupId, companyId]
    );
    if (dgRes.rows.length === 0) {
      throw new TableError('Active merged dining group not found.', 'DINING_GROUP_NOT_FOUND', 404);
    }
    const dg = dgRes.rows[0];

    const groupsToAdd = await resolveAndLockTargetBillingGroupsTx(client, companyId, { tableIds, billingGroupIds });
    if (groupsToAdd.length === 0) {
      throw new TableError('Select at least one table to add to the merged group.', 'VALIDATION_ERROR', 400);
    }

    const addBgIds = groupsToAdd.map((g) => g.id);
    const conflictRes = await client.query(
      `SELECT id FROM table_sessions
       WHERE billing_group_id = ANY($1::uuid[]) AND company_id = $2 AND closed_at IS NULL
       LIMIT 1`,
      [addBgIds, companyId]
    );
    if (conflictRes.rows.length > 0) {
      throw new TableError('Destination table is currently occupied.', 'DESTINATION_OCCUPIED', 409);
    }

    const memberConflictRes = await client.query(
      `SELECT id FROM table_dining_group_members
       WHERE billing_group_id = ANY($1::uuid[]) AND company_id = $2 AND released_at IS NULL
       LIMIT 1`,
      [addBgIds, companyId]
    );
    if (memberConflictRes.rows.length > 0) {
      throw new TableError('One or more selected tables already belong to an active merged group.', 'ALREADY_IN_MERGED_GROUP', 409);
    }

    for (const g of groupsToAdd) {
      await client.query(
        `INSERT INTO table_dining_group_members (company_id, dining_group_id, table_id, billing_group_id, is_primary)
         VALUES ($1, $2, $3, $4, FALSE)`,
        [companyId, diningGroupId, g.table_id, g.id]
      );
    }

    const refreshed = await refreshDiningGroupLabelTx(client, companyId, diningGroupId);

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'EXTEND_GROUP',
      sourceTableIds: [dg.primary_table_id],
      destinationTableIds: groupsToAdd.map((g) => g.table_id),
      affectedSessionIds: dg.table_session_id ? [dg.table_session_id] : [],
      diningGroupId,
      performedBy: userId,
      reason,
      details: { addedLabels: groupsToAdd.map((g) => g.display_label), displayLabel: refreshed.displayLabel }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'table.group_updated',
      aggregateId: diningGroupId,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, ...refreshed, action: 'EXTEND_GROUP' }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: dg.primary_table_id,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, action: 'EXTEND_GROUP' }
    });

    await client.query('COMMIT');
    return { diningGroupId, ...refreshed };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Releases an unused physical table / billing group from an active merged dining group
 * while keeping the remaining group and shared session active.
 */
async function releaseTableFromDiningGroup(companyId, diningGroupId, { tableId = null, billingGroupId = null, reason = null }, userId) {
  assertUuid(diningGroupId, 'diningGroupId');
  if (tableId) assertUuid(tableId, 'tableId');
  if (billingGroupId) assertUuid(billingGroupId, 'billingGroupId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const dgRes = await client.query(
      `SELECT * FROM table_dining_groups
       WHERE id = $1 AND company_id = $2 AND status = 'ACTIVE'
       FOR UPDATE`,
      [diningGroupId, companyId]
    );
    if (dgRes.rows.length === 0) {
      throw new TableError('Active merged dining group not found.', 'DINING_GROUP_NOT_FOUND', 404);
    }
    const dg = dgRes.rows[0];

    const memRes = await client.query(
      `SELECT m.*, g.display_label, t.table_number
       FROM table_dining_group_members m
       JOIN table_billing_groups g ON g.id = m.billing_group_id
       JOIN restaurant_tables t ON t.id = m.table_id
       WHERE m.dining_group_id = $1 AND m.company_id = $2 AND m.released_at IS NULL
       ORDER BY t.table_number ASC, g.group_index ASC
       FOR UPDATE OF m`,
      [diningGroupId, companyId]
    );

    if (memRes.rows.length <= 1) {
      throw new TableError('Cannot release the last remaining table from a dining group.', 'CANNOT_RELEASE_LAST_TABLE', 409);
    }

    const targetMem = memRes.rows.find((m) =>
      (billingGroupId && m.billing_group_id === billingGroupId) ||
      (!billingGroupId && tableId && m.table_id === tableId)
    );
    if (!targetMem) {
      throw new TableError('Selected table is not an active member of this merged dining group.', 'MEMBER_NOT_FOUND', 404);
    }

    await client.query(
      `UPDATE table_dining_group_members SET released_at = clock_timestamp(), is_primary = FALSE WHERE id = $1`,
      [targetMem.id]
    );

    const remaining = memRes.rows.filter((m) => m.id !== targetMem.id);
    if (targetMem.is_primary && remaining.length > 0) {
      const nextPrimary = remaining[0];
      await client.query(`UPDATE table_dining_group_members SET is_primary = TRUE WHERE id = $1`, [nextPrimary.id]);
      await client.query(
        `UPDATE table_dining_groups
         SET primary_table_id = $1, primary_billing_group_id = $2, updated_at = clock_timestamp()
         WHERE id = $3`,
        [nextPrimary.table_id, nextPrimary.billing_group_id, diningGroupId]
      );
      if (dg.table_session_id) {
        await client.query(
          `UPDATE table_sessions
           SET table_id = $1, billing_group_id = $2, updated_at = clock_timestamp()
           WHERE id = $3`,
          [nextPrimary.table_id, nextPrimary.billing_group_id, dg.table_session_id]
        );
      }
    }

    // Reassign any QR guest sessions or service calls that referenced the released tableId to the remaining primary
    const primaryAfter = (await client.query(
      `SELECT primary_table_id, primary_billing_group_id FROM table_dining_groups WHERE id = $1`,
      [diningGroupId]
    )).rows[0];
    if (dg.table_session_id && primaryAfter) {
      await client.query(
        `UPDATE qr_guest_sessions
         SET table_id = $1, authorized_billing_group_id = $2
         WHERE authorized_table_session_id = $3 AND table_id = $4 AND company_id = $5`,
        [primaryAfter.primary_table_id, primaryAfter.primary_billing_group_id, dg.table_session_id, targetMem.table_id, companyId]
      );
      await client.query(
        `UPDATE waiter_service_calls
         SET table_id = $1, billing_group_id = $2
         WHERE table_session_id = $3 AND table_id = $4 AND company_id = $5`,
        [primaryAfter.primary_table_id, primaryAfter.primary_billing_group_id, dg.table_session_id, targetMem.table_id, companyId]
      );
    }

    const refreshed = await refreshDiningGroupLabelTx(client, companyId, diningGroupId);

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'RELEASE_TABLE',
      sourceTableIds: [targetMem.table_id],
      destinationTableIds: refreshed.memberTableIds,
      affectedSessionIds: dg.table_session_id ? [dg.table_session_id] : [],
      diningGroupId,
      performedBy: userId,
      reason,
      details: { releasedLabel: targetMem.display_label, displayLabel: refreshed.displayLabel }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'table.released',
      aggregateId: targetMem.table_id,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, releasedTableId: targetMem.table_id, ...refreshed }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: targetMem.table_id,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, action: 'RELEASE_TABLE' }
    });

    await client.query('COMMIT');
    return { diningGroupId, releasedTableId: targetMem.table_id, ...refreshed };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Atomically reconfigures a merged dining group (add destination tables and/or remove original tables).
 */
async function reconfigureDiningGroup(
  companyId,
  diningGroupId,
  { addTableIds = [], addBillingGroupIds = [], removeTableIds = [], removeBillingGroupIds = [], reason = null },
  userId
) {
  assertUuid(diningGroupId, 'diningGroupId');
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const dgRes = await client.query(
      `SELECT * FROM table_dining_groups WHERE id = $1 AND company_id = $2 AND status = 'ACTIVE' FOR UPDATE`,
      [diningGroupId, companyId]
    );
    if (dgRes.rows.length === 0) {
      throw new TableError('Active merged dining group not found.', 'DINING_GROUP_NOT_FOUND', 404);
    }
    const dg = dgRes.rows[0];

    const groupsToAdd = (addTableIds.length > 0 || addBillingGroupIds.length > 0)
      ? await resolveAndLockTargetBillingGroupsTx(client, companyId, { tableIds: addTableIds, billingGroupIds: addBillingGroupIds })
      : [];

    if (groupsToAdd.length > 0) {
      const addBgIds = groupsToAdd.map((g) => g.id);
      const occRes = await client.query(
        `SELECT id FROM table_sessions WHERE billing_group_id = ANY($1::uuid[]) AND company_id = $2 AND closed_at IS NULL LIMIT 1`,
        [addBgIds, companyId]
      );
      if (occRes.rows.length > 0) {
        throw new TableError('One or more destination tables are occupied.', 'DESTINATION_OCCUPIED', 409);
      }
      const dgConflict = await client.query(
        `SELECT id FROM table_dining_group_members WHERE billing_group_id = ANY($1::uuid[]) AND company_id = $2 AND released_at IS NULL LIMIT 1`,
        [addBgIds, companyId]
      );
      if (dgConflict.rows.length > 0) {
        throw new TableError('One or more destination tables already belong to a merged group.', 'ALREADY_IN_MERGED_GROUP', 409);
      }
      for (const g of groupsToAdd) {
        await client.query(
          `INSERT INTO table_dining_group_members (company_id, dining_group_id, table_id, billing_group_id, is_primary)
           VALUES ($1, $2, $3, $4, FALSE)`,
          [companyId, diningGroupId, g.table_id, g.id]
        );
      }
    }

    const memRes = await client.query(
      `SELECT m.*, t.table_number, g.group_index
       FROM table_dining_group_members m
       JOIN restaurant_tables t ON t.id = m.table_id
       JOIN table_billing_groups g ON g.id = m.billing_group_id
       WHERE m.dining_group_id = $1 AND m.company_id = $2 AND m.released_at IS NULL
       ORDER BY t.table_number ASC, g.group_index ASC
       FOR UPDATE OF m`,
      [diningGroupId, companyId]
    );

    const removeSetBg = new Set((removeBillingGroupIds || []).filter(Boolean));
    const removeSetTbl = new Set((removeTableIds || []).filter(Boolean));
    const toRemove = memRes.rows.filter((m) => removeSetBg.has(m.billing_group_id) || removeSetTbl.has(m.table_id));
    const remaining = memRes.rows.filter((m) => !toRemove.includes(m));

    if (remaining.length === 0) {
      throw new TableError('Merged dining group must retain at least one table.', 'CANNOT_RELEASE_LAST_TABLE', 409);
    }

    if (toRemove.length > 0) {
      await client.query(
        `UPDATE table_dining_group_members SET released_at = clock_timestamp(), is_primary = FALSE WHERE id = ANY($1::uuid[])`,
        [toRemove.map((r) => r.id)]
      );
      if (toRemove.some((r) => r.is_primary)) {
        const nextPrimary = remaining[0];
        await client.query(`UPDATE table_dining_group_members SET is_primary = TRUE WHERE id = $1`, [nextPrimary.id]);
        await client.query(
          `UPDATE table_dining_groups SET primary_table_id = $1, primary_billing_group_id = $2, updated_at = clock_timestamp() WHERE id = $3`,
          [nextPrimary.table_id, nextPrimary.billing_group_id, diningGroupId]
        );
        if (dg.table_session_id) {
          await client.query(
            `UPDATE table_sessions SET table_id = $1, billing_group_id = $2, updated_at = clock_timestamp() WHERE id = $3`,
            [nextPrimary.table_id, nextPrimary.billing_group_id, dg.table_session_id]
          );
        }
      }
    }

    const refreshed = await refreshDiningGroupLabelTx(client, companyId, diningGroupId);

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'RECONFIGURE_GROUP',
      sourceTableIds: toRemove.map((r) => r.table_id),
      destinationTableIds: refreshed.memberTableIds,
      affectedSessionIds: dg.table_session_id ? [dg.table_session_id] : [],
      diningGroupId,
      performedBy: userId,
      reason,
      details: { displayLabel: refreshed.displayLabel }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'table.group_updated',
      aggregateId: diningGroupId,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, ...refreshed, action: 'RECONFIGURE_GROUP' }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: dg.primary_table_id,
      tableSessionId: dg.table_session_id,
      payload: { diningGroupId, action: 'RECONFIGURE_GROUP' }
    });

    await client.query('COMMIT');
    return { diningGroupId, ...refreshed };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Transfers an active table session (single-group or specific multi-group)
 * to another available table or billing group without recreating orders or stock deductions.
 */
async function transferTableSession(companyId, sessionId, { targetTableId, targetBillingGroupId = null, confirmMergeIfOccupied = false, reason = null }, userId) {
  assertUuid(sessionId, 'sessionId');
  assertUuid(targetTableId, 'targetTableId');
  if (targetBillingGroupId) assertUuid(targetBillingGroupId, 'targetBillingGroupId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Lock source session
    const sessRes = await client.query(
      `SELECT s.*, t.table_number AS source_table_number, t.name AS source_table_name,
              COALESCE(s.group_label_snapshot, g.display_label, t.name) AS source_label
       FROM table_sessions s
       JOIN restaurant_tables t ON t.id = s.table_id
       LEFT JOIN table_billing_groups g ON g.id = s.billing_group_id
       WHERE s.id = $1 AND s.company_id = $2
       FOR UPDATE OF s`,
      [sessionId, companyId]
    );
    if (sessRes.rows.length === 0) {
      throw new TableError('Active table session not found.', 'SESSION_NOT_FOUND', 404);
    }
    const sourceSession = sessRes.rows[0];
    if (sourceSession.closed_at || sourceSession.status === 'COMPLETED' || sourceSession.status === 'CANCELLED' || sourceSession.status === 'MERGED') {
      throw new TableError('Cannot transfer a closed or settled table session.', 'SESSION_ALREADY_CLOSED', 400);
    }
    if (sourceSession.dining_group_id) {
      const activeDgRes = await client.query(
        `SELECT id, display_label FROM table_dining_groups WHERE id = $1 AND status = 'ACTIVE'`,
        [sourceSession.dining_group_id]
      );
      if (activeDgRes.rows.length > 0) {
        throw new TableError(
          `Session belongs to merged group "${activeDgRes.rows[0].display_label}". Use Reconfigure Merged Group instead.`,
          'SESSION_IN_MERGED_GROUP',
          409
        );
      }
    }

    // Lock destination billing group
    const destGroups = await resolveAndLockTargetBillingGroupsTx(client, companyId, {
      tableIds: targetBillingGroupId ? [] : [targetTableId],
      billingGroupIds: targetBillingGroupId ? [targetBillingGroupId] : []
    });
    const destGroup = destGroups[0];
    if (destGroup.id === sourceSession.billing_group_id) {
      throw new TableError('Destination is the same as the current table/billing group.', 'SAME_DESTINATION', 400);
    }

    // Check if destination is already in a merged group
    const destDgRes = await client.query(
      `SELECT dg.id, dg.display_label FROM table_dining_group_members m
       JOIN table_dining_groups dg ON dg.id = m.dining_group_id
       WHERE m.billing_group_id = $1 AND m.company_id = $2 AND m.released_at IS NULL AND dg.status = 'ACTIVE'`,
      [destGroup.id, companyId]
    );
    if (destDgRes.rows.length > 0) {
      throw new TableError(
        `Destination belongs to merged group "${destDgRes.rows[0].display_label}".`,
        'DESTINATION_IN_MERGED_GROUP',
        409
      );
    }

    // Check if destination billing group has an active session
    const destOccRes = await client.query(
      `SELECT id, customer_name, status FROM table_sessions
       WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL
       FOR UPDATE`,
      [destGroup.id, companyId]
    );
    if (destOccRes.rows.length > 0) {
      if (!confirmMergeIfOccupied) {
        throw new TableError(
          `${destGroup.display_label} is currently occupied${destOccRes.rows[0].customer_name ? ` by ${destOccRes.rows[0].customer_name}` : ''}. Select another available group or confirm an explicit same-party merge.`,
          'DESTINATION_OCCUPIED',
          409
        );
      }
      await client.query('ROLLBACK');
      return await mergeTables(
        companyId,
        {
          billingGroupIds: [sourceSession.billing_group_id, destGroup.id],
          targetSessionId: destOccRes.rows[0].id,
          confirmOccupiedMerge: true,
          reason: reason || `Transfer & merge ${sourceSession.source_label} into ${destGroup.display_label}`
        },
        userId
      );
    }

    // Check pending initial QR order reservation on destination
    const qrRes = await client.query(
      `SELECT id FROM qr_order_requests
       WHERE requested_billing_group_id = $1 AND company_id = $2
         AND is_initial_reservation = TRUE
         AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
         AND expires_at > CURRENT_TIMESTAMP
       LIMIT 1`,
      [destGroup.id, companyId]
    );
    if (qrRes.rows.length > 0) {
      throw new TableError(`${destGroup.display_label} has a pending QR order request.`, 'QR_ORDER_PENDING_CONFLICT', 409);
    }

    // Move session atomically without duplicating orders, KOTs, or stock deductions
    await client.query(
      `UPDATE table_sessions
       SET table_id = $1,
           billing_group_id = $2,
           group_label_snapshot = $3,
           updated_at = clock_timestamp()
       WHERE id = $4 AND company_id = $5`,
      [destGroup.table_id, destGroup.id, destGroup.display_label, sessionId, companyId]
    );

    await client.query(
      `UPDATE stock_reservations
       SET billing_group_id = $1, updated_at = clock_timestamp()
       WHERE table_session_id = $2 AND company_id = $3`,
      [destGroup.id, sessionId, companyId]
    );

    await client.query(
      `UPDATE qr_guest_sessions
       SET table_id = $1, authorized_billing_group_id = $2
       WHERE authorized_table_session_id = $3 AND company_id = $4 AND is_active = TRUE`,
      [destGroup.table_id, destGroup.id, sessionId, companyId]
    );

    await client.query(
      `UPDATE waiter_service_calls
       SET table_id = $1, billing_group_id = $2, updated_at = clock_timestamp()
       WHERE table_session_id = $3 AND company_id = $4 AND status IN ('PENDING', 'ACKNOWLEDGED')`,
      [destGroup.table_id, destGroup.id, sessionId, companyId]
    );

    // Enqueue non-prep kitchen transfer notice if kitchen printer is active
    const printerRes = await client.query(
      `SELECT id FROM printers WHERE company_id = $1 AND printer_role = 'KITCHEN_KOT' AND is_active = TRUE LIMIT 1`,
      [companyId]
    );
    if (printerRes.rows.length > 0) {
      const transferNoticePayload = {
        isTransferNotice: true,
        title: 'TABLE TRANSFER - NO PREP',
        kotNumber: 'TRANSFER-NOTICE',
        orderType: 'DINE_IN',
        previousTable: sourceSession.source_label,
        currentTable: destGroup.display_label,
        tableNumber: `${sourceSession.source_label} -> ${destGroup.display_label}`,
        note: 'Existing order transferred. No additional food preparation required.',
        items: [
          {
            name: `TRANSFER: ${sourceSession.source_label} -> ${destGroup.display_label}`,
            quantity: 1,
            notes: 'Existing order transferred. No additional food preparation required.'
          }
        ]
      };
      const ownership = await getLocalGatewayPrintOwnershipTx(client);
      const transferJobId = require('crypto').randomUUID();
      await client.query(
        `INSERT INTO print_jobs (id, company_id, printer_id, job_type, payload, status, attempts_count, ownership_mode, origin_gateway_id, local_print_job_id, created_at)
         VALUES ($1, $2, $3, 'KOT', $4::jsonb, 'PENDING', 0, $5, $6, $7, clock_timestamp())`,
        [
          transferJobId,
          companyId,
          printerRes.rows[0].id,
          JSON.stringify(transferNoticePayload),
          ownership.ownershipMode,
          ownership.originGatewayId,
          ownership.ownershipMode === 'LOCAL_GATEWAY' ? transferJobId : null
        ]
      );
    }

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'TRANSFER_TABLE',
      sourceTableIds: [sourceSession.table_id],
      destinationTableIds: [destGroup.table_id],
      affectedSessionIds: [sessionId],
      performedBy: userId,
      reason,
      details: {
        previousLabel: sourceSession.source_label,
        currentLabel: destGroup.display_label,
        previousBillingGroupId: sourceSession.billing_group_id,
        currentBillingGroupId: destGroup.id
      }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'table.transferred',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: {
        sessionId,
        previousTableId: sourceSession.table_id,
        currentTableId: destGroup.table_id,
        previousLabel: sourceSession.source_label,
        currentLabel: destGroup.display_label,
        billingGroupId: destGroup.id
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: destGroup.table_id,
      tableSessionId: sessionId,
      payload: { sessionId, action: 'TRANSFER_TABLE', previousTableId: sourceSession.table_id, currentTableId: destGroup.table_id }
    });

    await client.query('COMMIT');
    return {
      sessionId,
      previousTableId: sourceSession.table_id,
      previousLabel: sourceSession.source_label,
      currentTableId: destGroup.table_id,
      currentBillingGroupId: destGroup.id,
      currentLabel: destGroup.display_label
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Builds consolidated preview across 1+ deduplicated active table_session_ids.
 */
async function buildCombinedPreviewTx(client, companyId, rawSessionIds) {
  const uniqueSessionIds = [...new Set((rawSessionIds || []).filter(Boolean))];
  if (uniqueSessionIds.length === 0) {
    throw new TableError('At least one dining session is required for combined billing.', 'VALIDATION_ERROR', 400);
  }
  for (const id of uniqueSessionIds) assertUuid(id, 'sessionId');

  const sortedIds = [...uniqueSessionIds].sort();
  const sessRes = await client.query(
    `SELECT s.*, t.table_number, COALESCE(s.group_label_snapshot, g.display_label, t.name) AS display_label
     FROM table_sessions s
     JOIN restaurant_tables t ON t.id = s.table_id
     LEFT JOIN table_billing_groups g ON g.id = s.billing_group_id
     WHERE s.id = ANY($1::uuid[]) AND s.company_id = $2
     ORDER BY s.id ASC
     FOR UPDATE OF s`,
    [sortedIds, companyId]
  );

  if (sessRes.rows.length !== uniqueSessionIds.length) {
    throw new TableError('One or more selected dining sessions were not found.', 'SESSION_NOT_FOUND', 404);
  }

  for (const s of sessRes.rows) {
    await assertSessionSafeToMergeOrConsolidateTx(client, companyId, s);
  }

  const itemsRes = await client.query(
    `SELECT i.*, p.name AS product_name, p.brand_id, b.name AS brand_name
     FROM table_order_items i
     JOIN products p ON p.id = i.product_id
     LEFT JOIN brands b ON b.id = p.brand_id
     WHERE i.session_id = ANY($1::uuid[]) AND i.company_id = $2
       AND i.kot_status != 'CANCELLED' AND i.quantity > 0
     ORDER BY i.created_at ASC`,
    [sortedIds, companyId]
  );

  if (itemsRes.rows.length === 0) {
    throw new TableError('Selected sessions have no active billable items.', 'EMPTY_ORDER', 400);
  }

  const itemsBySession = new Map();
  for (const it of itemsRes.rows) {
    if (!itemsBySession.has(it.session_id)) itemsBySession.set(it.session_id, []);
    itemsBySession.get(it.session_id).push(it);
  }

  const sessionBreakdowns = sessRes.rows.map((s) => {
    const sItems = itemsBySession.get(s.id) || [];
    const sub = sItems.reduce((sum, it) => sum + Number(it.unit_price) * Number(it.quantity), 0);
    return {
      sessionId: s.id,
      tableId: s.table_id,
      billingGroupId: s.billing_group_id,
      label: s.display_label,
      customerName: s.customer_name || null,
      status: s.status,
      itemCount: sItems.reduce((sum, it) => sum + Number(it.quantity), 0),
      subtotal: sub.toFixed(2)
    };
  });

  const cartItems = itemsRes.rows.map((it) => ({
    productId: it.product_id,
    quantity: Number(it.quantity),
    discountAmount: 0
  }));

  const taxPreview = await calculateCartPreview(companyId, { items: cartItems });

  return {
    sessionIds: sortedIds,
    sessions: sessionBreakdowns,
    consolidatedLabel: formatGroupLabel(sessionBreakdowns.map((b) => b.label)),
    items: itemsRes.rows.map((it) => ({
      id: it.id,
      sessionId: it.session_id,
      productId: it.product_id,
      productName: it.product_name,
      brandName: it.brand_name || null,
      quantity: Number(it.quantity),
      unitPrice: Number(it.unit_price).toFixed(2)
    })),
    cartItemsPayload: cartItems,
    totals: taxPreview
  };
}

async function previewCombinedBill(companyId, sessionIds = []) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const preview = await buildCombinedPreviewTx(client, companyId, sessionIds);
    await client.query('COMMIT');
    return preview;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Waiter or Cashier requests combined billing across 2+ active unpaid sessions.
 */
async function requestCombinedBill(companyId, { sessionIds = [], notes = null }, userId) {
  const uniqueIds = [...new Set((sessionIds || []).filter(Boolean))];
  if (uniqueIds.length < 2) {
    throw new TableError('Select at least 2 active dining sessions to request a combined bill.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const preview = await buildCombinedPreviewTx(client, companyId, uniqueIds);

    await client.query(
      `UPDATE table_sessions
       SET status = CASE WHEN status IN ('OCCUPIED', 'ORDER_PENDING') THEN 'BILL_REQUESTED' ELSE status END,
           bill_requested_at = COALESCE(bill_requested_at, CURRENT_TIMESTAMP),
           updated_at = clock_timestamp()
       WHERE id = ANY($1::uuid[]) AND company_id = $2`,
      [preview.sessionIds, companyId]
    );

    const reqInsert = await client.query(
      `INSERT INTO combined_bill_requests (
         company_id, requested_by, status, session_ids, summary_snapshot, requested_total
       ) VALUES ($1, $2, 'PENDING', $3::jsonb, $4::jsonb, $5)
       RETURNING *`,
      [
        companyId,
        userId,
        JSON.stringify(preview.sessionIds),
        JSON.stringify({
          consolidatedLabel: preview.consolidatedLabel,
          sessions: preview.sessions,
          notes: notes || null
        }),
        Number(preview.totals?.grandTotal || 0).toFixed(2)
      ]
    );

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'COMBINE_BILL_REQUEST',
      sourceTableIds: preview.sessions.map((s) => s.tableId),
      affectedSessionIds: preview.sessionIds,
      performedBy: userId,
      reason: notes,
      details: { requestId: reqInsert.rows[0].id, consolidatedLabel: preview.consolidatedLabel, requestedTotal: reqInsert.rows[0].requested_total }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'billing.combined_requested',
      aggregateId: reqInsert.rows[0].id,
      payload: {
        requestId: reqInsert.rows[0].id,
        sessionIds: preview.sessionIds,
        consolidatedLabel: preview.consolidatedLabel,
        requestedTotal: reqInsert.rows[0].requested_total
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: preview.sessions[0]?.tableId || null,
      payload: { action: 'COMBINE_BILL_REQUEST', sessionIds: preview.sessionIds }
    });

    await client.query('COMMIT');
    return { request: reqInsert.rows[0], preview };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listCombinedBillRequests(companyId, { status = 'PENDING' } = {}) {
  const activeFilter = status === 'PENDING'
    ? `AND NOT EXISTS (
         SELECT 1 FROM table_sessions ts
         WHERE r.session_ids ? ts.id::text
           AND (ts.closed_at IS NOT NULL OR ts.invoice_id IS NOT NULL OR ts.status IN ('COMPLETED', 'CLOSED', 'CANCELLED'))
       )`
    : '';
  const res = await pool.query(
    `SELECT r.*, u.full_name AS requested_by_name, u.username AS requested_by_username
     FROM combined_bill_requests r
     LEFT JOIN users u ON u.id = r.requested_by
     WHERE r.company_id = $1 AND ($2::text IS NULL OR r.status = $2) ${activeFilter}
     ORDER BY r.created_at DESC
     LIMIT 50`,
    [companyId, status || null]
  );
  return res.rows;
}

/**
 * Cashier settles 2+ unpaid dining sessions into ONE consolidated invoice.
 * Preserves all items, releases tables, closes sessions & merged groups,
 * deducts inventory once, and preserves independent customer associations.
 */
async function checkoutCombinedSessions(companyId, {
  sessionIds = [],
  combinedBillRequestId = null,
  tenders,
  idempotencyKey = null,
  counterCode = 'COUNTER-01',
  customerName = null
}, cashierId) {
  if (!tenders || !Array.isArray(tenders) || tenders.length === 0) {
    throw new TableError('Payment tenders are required to complete consolidated checkout.', 'PAYMENT_TENDERS_REQUIRED', 400);
  }
  if (combinedBillRequestId) assertUuid(combinedBillRequestId, 'combinedBillRequestId');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const preview = await buildCombinedPreviewTx(client, companyId, sessionIds);
    const primarySession = preview.sessions[0];
    const resolvedCustomerName = customerName
      || preview.sessions.find((s) => s.customerName)?.customerName
      || null;

    const shortSnapshot = String(preview.consolidatedLabel || '').slice(0, 20);
    const invoicePayload = {
      orderType: 'DINE_IN',
      consumeTableSessionId: primarySession.sessionId,
      consumeTableSessionIds: preview.sessionIds,
      tableNumberSnapshot: shortSnapshot,
      items: preview.cartItemsPayload,
      tenders,
      counterCode,
      customerName: resolvedCustomerName,
      notes: `Consolidated Settlement: ${preview.consolidatedLabel}`
    };

    const invoiceKey = idempotencyKey ? `comb-inv-${idempotencyKey}` : null;
    const settledInvoice = await createInvoice(companyId, cashierId, invoicePayload, invoiceKey);

    if (settledInvoice.payment_status !== 'PAID') {
      throw new TableError('Consolidated payment could not be settled. Sessions remain open.', 'PAYMENT_INCOMPLETE', 400);
    }

    await client.query(
      `UPDATE invoices
       SET order_type = 'DINE_IN',
           table_session_id = $1,
           table_number_snapshot = $2,
           is_consolidated = TRUE,
           consolidated_label = $3
       WHERE id = $4`,
      [primarySession.sessionId, shortSnapshot, preview.consolidatedLabel, settledInvoice.id]
    );

    for (const s of preview.sessions) {
      await client.query(
        `INSERT INTO consolidated_invoice_sessions (
           company_id, invoice_id, table_session_id, table_id, billing_group_id,
           group_label_snapshot, customer_name_snapshot, session_subtotal
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (invoice_id, table_session_id) DO NOTHING`,
        [
          companyId,
          settledInvoice.id,
          s.sessionId,
          s.tableId,
          s.billingGroupId,
          s.label,
          s.customerName,
          s.subtotal
        ]
      );
    }

    // Close all included sessions
    await client.query(
      `UPDATE table_sessions
       SET status = 'COMPLETED',
           invoice_id = $1,
           closed_at = CURRENT_TIMESTAMP,
           updated_at = clock_timestamp()
       WHERE id = ANY($2::uuid[]) AND company_id = $3`,
      [settledInvoice.id, preview.sessionIds, companyId]
    );

    // Close any active merged dining groups belonging to these sessions
    const closedDgRes = await client.query(
      `UPDATE table_dining_groups
       SET status = 'CLOSED', closed_at = CURRENT_TIMESTAMP, updated_at = clock_timestamp()
       WHERE table_session_id = ANY($1::uuid[]) AND company_id = $2 AND status = 'ACTIVE'
       RETURNING id`,
      [preview.sessionIds, companyId]
    );
    if (closedDgRes.rows.length > 0) {
      await client.query(
        `UPDATE table_dining_group_members
         SET released_at = CURRENT_TIMESTAMP
         WHERE dining_group_id = ANY($1::uuid[]) AND released_at IS NULL`,
        [closedDgRes.rows.map((r) => r.id)]
      );
    }

    // Invalidate QR guest sessions and expire pending QR requests & service calls
    const closedGsRes = await client.query(
      `UPDATE qr_guest_sessions
       SET is_active = FALSE
       WHERE authorized_table_session_id = ANY($1::uuid[]) AND company_id = $2
       RETURNING id`,
      [preview.sessionIds, companyId]
    );
    const closedGsIds = closedGsRes.rows.map((r) => r.id);
    if (closedGsIds.length > 0) {
      await client.query(
        `UPDATE qr_order_requests
         SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
         WHERE qr_guest_session_id = ANY($1::uuid[]) AND company_id = $2
           AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')`,
        [closedGsIds, companyId]
      );
    }
    const resolvedCallsRes = await client.query(
      `UPDATE waiter_service_calls
       SET status = 'RESOLVED',
           resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE company_id = $2
         AND status IN ('PENDING', 'ACKNOWLEDGED')
         AND (
           table_session_id = ANY($1::uuid[])
           OR ($3::uuid[] IS NOT NULL AND cardinality($3::uuid[]) > 0 AND qr_guest_session_id = ANY($3::uuid[]))
         )
       RETURNING id, qr_guest_session_id, table_id, billing_group_id, table_session_id`,
      [preview.sessionIds, companyId, closedGsIds.length > 0 ? closedGsIds : null]
    );

    // Link KOTs to consolidated invoice
    await client.query(
      `UPDATE kots SET invoice_id = $1 WHERE table_session_id = ANY($2::uuid[]) AND invoice_id IS NULL`,
      [settledInvoice.id, preview.sessionIds]
    );

    // Mark the matching combined_bill_request AND any overlapping PENDING requests for these settled sessions as SETTLED
    await client.query(
      `UPDATE combined_bill_requests
       SET status = 'SETTLED',
           invoice_id = $1,
           settled_by = $2,
           settled_at = CURRENT_TIMESTAMP,
           updated_at = clock_timestamp()
       WHERE company_id = $3
         AND status = 'PENDING'
         AND (
           ($4::uuid IS NOT NULL AND id = $4::uuid)
           OR session_ids ?| $5::text[]
         )`,
      [settledInvoice.id, cashierId, companyId, combinedBillRequestId || null, preview.sessionIds]
    );

    await recordTableOpHistoryTx(client, {
      companyId,
      operationType: 'CONSOLIDATED_CHECKOUT',
      sourceTableIds: preview.sessions.map((s) => s.tableId),
      affectedSessionIds: preview.sessionIds,
      invoiceId: settledInvoice.id,
      performedBy: cashierId,
      details: {
        consolidatedLabel: preview.consolidatedLabel,
        invoiceNumber: settledInvoice.invoiceNumber || settledInvoice.invoice_number,
        grandTotal: settledInvoice.grandTotal || settledInvoice.grand_total
      }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'billing.combined_completed',
      aggregateId: settledInvoice.id,
      tableSessionId: primarySession.sessionId,
      payload: {
        invoiceId: settledInvoice.id,
        sessionIds: preview.sessionIds,
        consolidatedLabel: preview.consolidatedLabel
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'sale.completed',
      aggregateId: settledInvoice.id,
      tableSessionId: primarySession.sessionId,
      payload: {
        invoiceId: settledInvoice.id,
        sessionIds: preview.sessionIds,
        isConsolidated: true
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: primarySession.tableId,
      payload: { action: 'CONSOLIDATED_CHECKOUT', sessionIds: preview.sessionIds }
    });
    for (const s of preview.sessions) {
      await publishEventTx(client, {
        companyId,
        eventType: 'order.updated',
        aggregateId: s.sessionId,
        tableSessionId: s.sessionId,
        payload: { sessionId: s.sessionId, status: 'CLOSED', guestSessionIds: closedGsIds }
      });
    }
    for (const sc of resolvedCallsRes.rows) {
      await publishEventTx(client, {
        companyId,
        eventType: 'service_call.updated',
        aggregateId: sc.id,
        tableSessionId: sc.table_session_id,
        payload: {
          id: sc.id,
          status: 'RESOLVED',
          tableId: sc.table_id,
          billingGroupId: sc.billing_group_id,
          guestSessionId: sc.qr_guest_session_id
        }
      });
    }

    await client.query('COMMIT');
    return {
      invoice: {
        ...settledInvoice,
        is_consolidated: true,
        consolidated_label: preview.consolidatedLabel,
        table_number_snapshot: preview.consolidatedLabel
      },
      settledSessions: preview.sessions
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listTableOperationHistory(companyId, { limit = 50 } = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const res = await pool.query(
    `SELECT h.*, u.full_name AS performed_by_name, u.username AS performed_by_username,
            i.invoice_number
     FROM table_operation_history h
     LEFT JOIN users u ON u.id = h.performed_by
     LEFT JOIN invoices i ON i.id = h.invoice_id
     WHERE h.company_id = $1
     ORDER BY h.created_at DESC
     LIMIT $2`,
    [companyId, safeLimit]
  );
  return res.rows;
}

module.exports = {
  mergeTables,
  extendDiningGroup,
  releaseTableFromDiningGroup,
  reconfigureDiningGroup,
  transferTableSession,
  previewCombinedBill,
  requestCombinedBill,
  listCombinedBillRequests,
  checkoutCombinedSessions,
  listTableOperationHistory
};
