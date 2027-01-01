/**
 * Cafe Cloud POS - Restaurant Table Service & Waiter Ordering Engine
 * Handles table sessions, waiter product ordering, multiple KOT ticket batches,
 * customer bill requests, and cashier table settlements.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { createInvoice } = require('./billing.service');
const { recordAuditEvent } = require('./audit.service');
const { dispatchKotToKitchenPrinters, dispatchCancellationKot } = require('./kot.service');
const { normalizeRole } = require('../middleware/authorize');
const { publishEventTx } = require('./realtime-events.service');
const { syncOrderLineReservationTx, releaseOrderLineReservationTx } = require('./stock-lifecycle.service');
const { assertCloudWriteAllowedTx } = require('./hybrid-gateway.service');
const { maybeEnqueueLocalOutboxTx } = require('./hybrid-sync.service');
const { recordReplicaDeltaTx } = require('./replica-delta.service');

class TableError extends Error {
  constructor(message, code = 'TABLE_ERROR', statusCode = 400) {
    super(message);
    this.name = 'TableError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function formatPrintTableNumber(label) {
  if (!label) return null;
  const cleaned = String(label).replace(/^Table\s+/i, '').trim();
  return cleaned || String(label).trim();
}

function getGroupSuffix(groupIndex, totalCount) {
  if (totalCount <= 1) return '';
  return String.fromCharCode(64 + groupIndex);
}

function getGroupDisplayLabel(tableNumber, tableName, groupIndex, totalCount) {
  const baseName = (tableName && String(tableName).trim()) ? String(tableName).trim() : `Table ${tableNumber}`;
  if (totalCount <= 1) return baseName;
  return `${baseName}${getGroupSuffix(groupIndex, totalCount)}`;
}

async function syncTableBillingGroupsTx(dbClient, companyId, tableId, tableNumber, tableName, targetCount) {
  const count = Number(targetCount);
  if (!Number.isInteger(count) || count < 1 || count > 26) {
    throw new TableError('Billing groups count must be a whole number between 1 and 26.', 'VALIDATION_FAILED', 400);
  }

  const existingGroupsRes = await dbClient.query(
    `SELECT id, group_index, group_suffix, display_label, is_active
     FROM table_billing_groups
     WHERE table_id = $1 AND company_id = $2
     ORDER BY group_index ASC
     FOR UPDATE`,
    [tableId, companyId]
  );

  const existingByIndex = new Map();
  for (const g of existingGroupsRes.rows) {
    existingByIndex.set(Number(g.group_index), g);
  }

  const groupsToDeactivate = existingGroupsRes.rows.filter((g) => g.is_active && Number(g.group_index) > count);
  if (groupsToDeactivate.length > 0) {
    const deactivateIds = groupsToDeactivate.map((g) => g.id);
    const activeSessionsRes = await dbClient.query(
      `SELECT g.display_label
       FROM table_sessions ts
       JOIN table_billing_groups g ON g.id = ts.billing_group_id
       WHERE ts.billing_group_id = ANY($1::uuid[]) AND ts.company_id = $2 AND ts.closed_at IS NULL
       LIMIT 1`,
      [deactivateIds, companyId]
    );
    if (activeSessionsRes.rows.length > 0) {
      throw new TableError(
        `Cannot reduce billing groups: ${activeSessionsRes.rows[0].display_label} has an active order or open session.`,
        'GROUP_IN_USE',
        409
      );
    }

    const unsettledInvoicesRes = await dbClient.query(
      `SELECT g.display_label
       FROM invoices inv
       JOIN table_sessions ts ON ts.id = inv.table_session_id
       JOIN table_billing_groups g ON g.id = ts.billing_group_id
       WHERE ts.billing_group_id = ANY($1::uuid[])
         AND inv.company_id = $2
         AND inv.payment_status IN ('PENDING', 'PARTIAL')
         AND COALESCE(inv.is_deleted, FALSE) = FALSE
       LIMIT 1`,
      [deactivateIds, companyId]
    );
    if (unsettledInvoicesRes.rows.length > 0) {
      throw new TableError(
        `Cannot reduce billing groups: ${unsettledInvoicesRes.rows[0].display_label} has an unsettled payment.`,
        'GROUP_IN_USE',
        409
      );
    }

    await dbClient.query(
      `UPDATE table_billing_groups
       SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
       WHERE id = ANY($1::uuid[]) AND company_id = $2`,
      [deactivateIds, companyId]
    );
  }

  const activeGroups = [];
  for (let idx = 1; idx <= count; idx++) {
    const suffix = getGroupSuffix(idx, count);
    const label = getGroupDisplayLabel(tableNumber, tableName, idx, count);
    const existing = existingByIndex.get(idx);
    if (existing) {
      const upd = await dbClient.query(
        `UPDATE table_billing_groups
         SET is_active = TRUE, group_suffix = $1, display_label = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND company_id = $4
         RETURNING id, group_index, group_suffix, display_label, is_active`,
        [suffix, label, existing.id, companyId]
      );
      activeGroups.push(upd.rows[0]);
      // Keep any currently open session's group_label_snapshot aligned with the updated label
      await dbClient.query(
        `UPDATE table_sessions
         SET group_label_snapshot = $1, updated_at = CURRENT_TIMESTAMP
         WHERE billing_group_id = $2 AND company_id = $3 AND closed_at IS NULL`,
        [label, existing.id, companyId]
      );
    } else {
      const ins = await dbClient.query(
        `INSERT INTO table_billing_groups (
           company_id, table_id, group_index, group_suffix, display_label, is_active
         ) VALUES ($1, $2, $3, $4, $5, TRUE)
         RETURNING id, group_index, group_suffix, display_label, is_active`,
        [companyId, tableId, idx, suffix, label]
      );
      activeGroups.push(ins.rows[0]);
    }
  }

  return activeGroups.map((g) => ({
    id: g.id,
    groupIndex: Number(g.group_index),
    groupSuffix: g.group_suffix,
    displayLabel: g.display_label
  }));
}

function buildSessionSummaryFromRow(row) {
  if (!row.session_id) return null;
  let elapsedMinutes = 0;
  if (row.started_at) {
    const diffMs = Math.max(0, Date.now() - new Date(row.started_at).getTime());
    elapsedMinutes = Math.floor(diffMs / 60000);
  }
  return {
    id: row.session_id,
    billingGroupId: row.billing_group_id,
    groupLabel: row.group_label || row.group_display_label || row.name,
    status: row.session_status || 'OCCUPIED',
    waiterId: row.waiter_id,
    waiterName: row.waiter_name || row.waiter_username || 'Staff',
    customerName: row.customer_name || null,
    guestCount: row.guest_count,
    notes: row.session_notes,
    startedAt: row.started_at,
    billRequestedAt: row.bill_requested_at,
    timeSinceOrderStarted: `${elapsedMinutes}m`,
    elapsedMinutes,
    currentOrderAmount: Number(row.current_order_amount || 0).toFixed(2),
    orderedItemsCount: Number(row.ordered_items_count || 0),
    kotCount: Number(row.kot_count || 0),
    latestKotNumber: row.latest_kot_number || null,
    orderCreationTime: row.started_at
      ? new Date(row.started_at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true })
      : null,
    hasUnsentKotItems: Boolean(row.has_unsent_kot_items),
    invoiceId: row.invoice_id
  };
}

/**
 * Lists all restaurant tables for a company with their live statuses,
 * billing groups, active sessions, waiter assignments, order amounts, item counts, and elapsed times.
 */
async function getActiveDiningGroupsMap(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT dg.id AS dining_group_id,
            dg.primary_table_id,
            dg.primary_billing_group_id,
            dg.table_session_id,
            dg.display_label,
            m.table_id,
            m.billing_group_id,
            m.is_primary,
            g.display_label AS member_group_label,
            t.table_number
     FROM table_dining_groups dg
     JOIN table_dining_group_members m ON m.dining_group_id = dg.id AND m.released_at IS NULL
     JOIN table_billing_groups g ON g.id = m.billing_group_id
     JOIN restaurant_tables t ON t.id = m.table_id
     WHERE dg.company_id = $1 AND dg.status = 'ACTIVE'
     ORDER BY t.table_number ASC, g.group_index ASC`,
    [companyId]
  );

  const byGroupId = new Map();
  for (const r of res.rows) {
    if (!byGroupId.has(r.dining_group_id)) {
      byGroupId.set(r.dining_group_id, {
        id: r.dining_group_id,
        displayLabel: r.display_label,
        primaryTableId: r.primary_table_id,
        primaryBillingGroupId: r.primary_billing_group_id,
        tableSessionId: r.table_session_id,
        memberTableIds: [],
        memberBillingGroupIds: [],
        memberLabels: []
      });
    }
    const dg = byGroupId.get(r.dining_group_id);
    if (!dg.memberTableIds.includes(r.table_id)) dg.memberTableIds.push(r.table_id);
    if (!dg.memberBillingGroupIds.includes(r.billing_group_id)) dg.memberBillingGroupIds.push(r.billing_group_id);
    dg.memberLabels.push(r.member_group_label);
  }

  const byBillingGroupId = new Map();
  const bySessionId = new Map();
  for (const dg of byGroupId.values()) {
    if (dg.tableSessionId) bySessionId.set(dg.tableSessionId, dg);
    for (const bgId of dg.memberBillingGroupIds) {
      byBillingGroupId.set(bgId, {
        ...dg,
        isPrimary: bgId === dg.primaryBillingGroupId
      });
    }
  }

  return { byBillingGroupId, bySessionId };
}

/**
 * Lists all active tables for a company with their active dining sessions and summary totals.
 */
async function listTables(companyId, dbPool = pool) {
  const result = await dbPool.query(
    `SELECT 
        t.id,
        t.company_id,
        t.table_number,
        t.name,
        t.capacity,
        t.is_active,
        COALESCE(t.billing_group_count, 1)::INT AS billing_group_count,
        g.id AS group_id,
        g.group_index,
        g.group_suffix,
        g.display_label AS group_display_label,
        s.id AS session_id,
        s.billing_group_id,
        s.group_label_snapshot AS group_label,
        s.status AS session_status,
        s.waiter_id,
        s.customer_name,
        u.full_name AS waiter_name,
        u.username AS waiter_username,
        s.guest_count,
        s.notes AS session_notes,
        s.started_at,
        s.bill_requested_at,
        s.invoice_id,
        COALESCE(SUM(i.quantity * i.unit_price), 0)::NUMERIC(12, 2) AS current_order_amount,
        COALESCE(SUM(i.quantity), 0)::INT AS ordered_items_count,
        COUNT(DISTINCT i.kot_id) AS kot_count,
        BOOL_OR(i.kot_status = 'PENDING' AND i.is_kitchen_item = TRUE) AS has_unsent_kot_items,
        (
          SELECT k.kot_number 
          FROM kots k 
          WHERE k.table_session_id = s.id 
          ORDER BY k.created_at DESC 
          LIMIT 1
        ) AS latest_kot_number
     FROM restaurant_tables t
     LEFT JOIN table_billing_groups g ON t.id = g.table_id AND g.is_active = TRUE
     LEFT JOIN table_sessions s ON g.id = s.billing_group_id AND s.closed_at IS NULL
     LEFT JOIN users u ON s.waiter_id = u.id
     LEFT JOIN table_order_items i ON s.id = i.session_id AND i.kot_status != 'CANCELLED'
     WHERE t.company_id = $1 AND t.is_active = TRUE
     GROUP BY t.id, g.id, s.id, u.id
     ORDER BY t.table_number ASC, g.group_index ASC`,
    [companyId]
  );

  const tablesMap = new Map();
  const sessionSummaryById = new Map();

  for (const row of result.rows) {
    if (!tablesMap.has(row.id)) {
      tablesMap.set(row.id, {
        id: row.id,
        companyId: row.company_id,
        tableNumber: row.table_number,
        name: row.name,
        capacity: row.capacity,
        billingGroupCount: Number(row.billing_group_count || 1),
        billingGroups: []
      });
    }

    const tableObj = tablesMap.get(row.id);
    if (row.group_id) {
      const sessionSummary = buildSessionSummaryFromRow(row);
      if (sessionSummary) {
        sessionSummaryById.set(sessionSummary.id, sessionSummary);
      }
      tableObj.billingGroups.push({
        id: row.group_id,
        groupIndex: Number(row.group_index),
        groupSuffix: row.group_suffix || '',
        displayLabel: row.group_display_label,
        status: sessionSummary ? sessionSummary.status : 'AVAILABLE',
        activeSession: sessionSummary
      });
    }
  }

  const { byBillingGroupId } = await getActiveDiningGroupsMap(companyId, dbPool);
  for (const t of tablesMap.values()) {
    for (const g of t.billingGroups) {
      const dg = byBillingGroupId.get(g.id);
      if (dg) {
        g.diningGroup = dg;
        if (!g.activeSession && dg.tableSessionId && sessionSummaryById.has(dg.tableSessionId)) {
          g.activeSession = {
            ...sessionSummaryById.get(dg.tableSessionId),
            isMergedMember: true,
            diningGroupId: dg.id,
            diningGroupLabel: dg.displayLabel
          };
          g.status = g.activeSession.status;
        } else if (g.activeSession) {
          g.activeSession = {
            ...g.activeSession,
            isMergedMember: !dg.isPrimary,
            diningGroupId: dg.id,
            diningGroupLabel: dg.displayLabel
          };
        }
      }
    }
  }

  const visitorsRes = await dbPool.query(
    `SELECT id, table_id, customer_name, requested_billing_group_id, confirmed_table_at
     FROM qr_guest_sessions
     WHERE company_id = $1
       AND is_active = TRUE
       AND authorized_table_session_id IS NULL
       AND expires_at > CURRENT_TIMESTAMP
       AND customer_name IS NOT NULL
     ORDER BY confirmed_table_at ASC`,
    [companyId]
  );
  const visitorsByTable = new Map();
  for (const v of visitorsRes.rows) {
    if (!visitorsByTable.has(v.table_id)) visitorsByTable.set(v.table_id, []);
    visitorsByTable.get(v.table_id).push({
      guestSessionId: v.id,
      customerName: v.customer_name,
      requestedBillingGroupId: v.requested_billing_group_id || null
    });
  }

  return Array.from(tablesMap.values()).map((t) => {
    const activeGroups = t.billingGroups.filter((g) => Boolean(g.activeSession));
    const activeGroupCount = activeGroups.length;
    const totalOrderAmount = activeGroups.reduce((sum, g) => sum + Number(g.activeSession.currentOrderAmount || 0), 0);
    const totalOrderedItemsCount = activeGroups.reduce((sum, g) => sum + Number(g.activeSession.orderedItemsCount || 0), 0);

    let status = 'AVAILABLE';
    if (activeGroupCount > 0) {
      if (t.billingGroupCount === 1) {
        status = activeGroups[0].status;
      } else if (activeGroups.some((g) => g.status === 'PAYMENT_PENDING')) {
        status = 'PAYMENT_PENDING';
      } else if (activeGroups.some((g) => g.status === 'BILL_REQUESTED')) {
        status = 'BILL_REQUESTED';
      } else if (activeGroups.some((g) => g.status === 'ORDER_PENDING')) {
        status = 'ORDER_PENDING';
      } else {
        status = 'OCCUPIED';
      }
    }

    const singleActiveSession = t.billingGroupCount === 1 ? (t.billingGroups[0]?.activeSession || null) : null;
    const singleDiningGroup = t.billingGroupCount === 1 ? (t.billingGroups[0]?.diningGroup || null) : null;

    return {
      ...t,
      status,
      activeGroupCount,
      occupiedSummary: `${activeGroupCount}/${t.billingGroupCount}`,
      totalOrderAmount: t.billingGroupCount === 1 ? totalOrderAmount.toFixed(2) : null,
      totalOrderedItemsCount: t.billingGroupCount === 1 ? totalOrderedItemsCount : 0,
      diningGroup: singleDiningGroup,
      activeSession: singleActiveSession,
      menuVisitors: visitorsByTable.get(t.id) || []
    };
  });
}

/**
 * Retrieves a single table with its billing groups and active session(s).
 */
async function getTableById(companyId, tableId, dbPool = pool, options = {}) {
  const tableRes = await dbPool.query(
    `SELECT t.id, t.company_id, t.table_number, t.name, t.capacity, t.is_active,
            COALESCE(t.billing_group_count, 1)::INT AS billing_group_count
     FROM restaurant_tables t
     WHERE t.id = $1 AND t.company_id = $2`,
    [tableId, companyId]
  );

  if (tableRes.rows.length === 0) {
    throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
  }

  const table = tableRes.rows[0];
  const billingGroupCount = Number(table.billing_group_count || 1);

  const groupsRes = await dbPool.query(
    `SELECT g.id AS group_id, g.group_index, g.group_suffix, g.display_label AS group_display_label,
            s.id AS session_id, s.billing_group_id, s.group_label_snapshot AS group_label,
            s.status AS session_status, s.waiter_id, s.customer_name, s.guest_count, s.notes AS session_notes,
            s.invoice_id, s.started_at, s.bill_requested_at,
            u.full_name AS waiter_name, u.username AS waiter_username,
            COALESCE(SUM(i.quantity * i.unit_price), 0)::NUMERIC(12, 2) AS current_order_amount,
            COALESCE(SUM(i.quantity), 0)::INT AS ordered_items_count,
            COUNT(DISTINCT i.kot_id) AS kot_count,
            BOOL_OR(i.kot_status = 'PENDING' AND i.is_kitchen_item = TRUE) AS has_unsent_kot_items
     FROM table_billing_groups g
     LEFT JOIN table_sessions s ON g.id = s.billing_group_id AND s.closed_at IS NULL
     LEFT JOIN users u ON s.waiter_id = u.id
     LEFT JOIN table_order_items i ON s.id = i.session_id AND i.kot_status != 'CANCELLED'
     WHERE g.table_id = $1 AND g.company_id = $2 AND g.is_active = TRUE
     GROUP BY g.id, s.id, u.id
     ORDER BY g.group_index ASC`,
    [tableId, companyId]
  );

  const { byBillingGroupId } = await getActiveDiningGroupsMap(companyId, dbPool);

  const billingGroups = groupsRes.rows.map((row) => {
    const summary = buildSessionSummaryFromRow(row);
    const dg = byBillingGroupId.get(row.group_id) || null;
    return {
      id: row.group_id,
      groupIndex: Number(row.group_index),
      groupSuffix: row.group_suffix || '',
      displayLabel: row.group_display_label,
      diningGroup: dg,
      status: summary ? summary.status : (dg?.tableSessionId ? 'OCCUPIED' : 'AVAILABLE'),
      activeSession: summary
    };
  });

  const targetGroupId = options.billingGroupId || (billingGroupCount === 1 ? billingGroups[0]?.id : null);
  let targetGroup = targetGroupId ? billingGroups.find((g) => g.id === targetGroupId) : null;
  if (options.billingGroupId && !targetGroup) {
    throw new TableError('Billing group not found for this table.', 'BILLING_GROUP_NOT_FOUND', 404);
  }

  let activeSession = null;
  const resolvedSessionId = targetGroup?.activeSession?.id || targetGroup?.diningGroup?.tableSessionId || null;
  if (targetGroup && resolvedSessionId) {
    let s = targetGroup.activeSession;
    if (!s) {
      const sharedRes = await dbPool.query(
        `SELECT s.id AS session_id, s.billing_group_id, s.group_label_snapshot AS group_label,
                s.status AS session_status, s.waiter_id, s.customer_name, s.guest_count, s.notes AS session_notes,
                s.invoice_id, s.started_at, s.bill_requested_at,
                u.full_name AS waiter_name, u.username AS waiter_username
         FROM table_sessions s
         LEFT JOIN users u ON s.waiter_id = u.id
         WHERE s.id = $1 AND s.company_id = $2 AND s.closed_at IS NULL`,
        [resolvedSessionId, companyId]
      );
      if (sharedRes.rows[0]) {
        s = buildSessionSummaryFromRow(sharedRes.rows[0]);
        targetGroup.activeSession = s;
        targetGroup.status = s.status;
      }
    }
    if (s) {
      const items = await getSessionItems(companyId, s.id, dbPool);
      const totalAmount = items.reduce((sum, i) => sum + (Number(i.unitPrice) * i.quantity), 0);
      const totalItems = items.reduce((sum, i) => sum + i.quantity, 0);

      activeSession = {
        id: s.id,
        billingGroupId: s.billingGroupId || targetGroup.id,
        groupLabel: targetGroup.diningGroup ? targetGroup.diningGroup.displayLabel : targetGroup.displayLabel,
        diningGroupId: targetGroup.diningGroup?.id || null,
        diningGroup: targetGroup.diningGroup || null,
        waiterId: s.waiterId,
        waiterName: s.waiterName,
        customerName: s.customerName || null,
        status: s.status,
        guestCount: s.guestCount,
        notes: s.notes,
        invoiceId: s.invoiceId,
        startedAt: s.startedAt,
        billRequestedAt: s.billRequestedAt,
        timeSinceOrderStarted: s.timeSinceOrderStarted,
        elapsedMinutes: s.elapsedMinutes,
        items,
        totalAmount: totalAmount.toFixed(2),
        orderedItemsCount: totalItems
      };
    }
  }

  const activeGroupCount = billingGroups.filter((g) => Boolean(g.activeSession)).length;
  let status = 'AVAILABLE';
  if (targetGroup) {
    status = activeSession ? activeSession.status : 'AVAILABLE';
  } else if (activeGroupCount > 0) {
    status = billingGroups.some((g) => g.status === 'BILL_REQUESTED') ? 'BILL_REQUESTED' : 'OCCUPIED';
  }

  const visitorsRes = await dbPool.query(
    `SELECT id, customer_name, requested_billing_group_id, confirmed_table_at
     FROM qr_guest_sessions
     WHERE company_id = $1 AND table_id = $2
       AND is_active = TRUE
       AND authorized_table_session_id IS NULL
       AND expires_at > CURRENT_TIMESTAMP
       AND customer_name IS NOT NULL
     ORDER BY confirmed_table_at ASC`,
    [companyId, tableId]
  );

  return {
    id: table.id,
    companyId: table.company_id,
    tableNumber: table.table_number,
    name: table.name,
    capacity: table.capacity,
    billingGroupCount,
    activeGroupCount,
    occupiedSummary: `${activeGroupCount}/${billingGroupCount}`,
    billingGroups,
    selectedBillingGroupId: targetGroup?.id || null,
    selectedGroupLabel: targetGroup?.displayLabel || null,
    status,
    activeSession,
    menuVisitors: visitorsRes.rows.map((v) => ({
      guestSessionId: v.id,
      customerName: v.customer_name,
      requestedBillingGroupId: v.requested_billing_group_id || null
    }))
  };
}

/**
 * Internal helper to retrieve line items for a table session.
 */
async function getSessionItems(companyId, sessionId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT i.id, i.company_id, i.session_id, i.product_id, i.brand_id,
            i.product_name_snapshot, i.brand_name_snapshot, i.unit_price,
            i.quantity, i.sent_quantity, i.is_kitchen_item, i.notes, i.kot_status,
            i.kot_id, i.kot_batch_number, i.created_at,
            k.kot_number
     FROM table_order_items i
     LEFT JOIN kots k ON i.kot_id = k.id
     WHERE i.session_id = $1 AND i.company_id = $2
       AND i.kot_status != 'CANCELLED'
       AND i.quantity > 0
     ORDER BY i.created_at ASC`,
    [sessionId, companyId]
  );

  return res.rows.map((r) => {
    const qty = parseInt(r.quantity, 10) || 0;
    const sentQty = parseInt(r.sent_quantity, 10) || 0;
    const pendingQty = Math.max(0, qty - sentQty);
    return {
      id: r.id,
      productId: r.product_id,
      brandId: r.brand_id,
      productName: r.product_name_snapshot,
      brandName: r.brand_name_snapshot,
      unitPrice: Number(r.unit_price).toFixed(2),
      quantity: qty,
      sentQuantity: sentQty,
      pendingQuantity: pendingQty,
      lineTotal: (Number(r.unit_price) * qty).toFixed(2),
      isKitchenItem: Boolean(r.is_kitchen_item),
      notes: r.notes || '',
      kotStatus: r.kot_status, // 'PENDING', 'PARTIALLY_SENT', 'SENT', 'CANCELLED'
      kotId: r.kot_id,
      kotNumber: r.kot_number || null,
      kotBatchNumber: r.kot_batch_number || null,
      createdAt: r.created_at
    };
  });
}

/**
 * Opens a new dining session for a table.
 * Strictly prevents two waiters from occupying the same table simultaneously using row locks.
 */
async function openTableSession(companyId, tableId, waiterId, options = {}, client = null) {
  const isPool = !client || typeof client.release !== 'function';
  const dbClient = isPool ? await (client || pool).connect() : client;
  const shouldCommit = isPool;

  try {
    if (shouldCommit) await dbClient.query('BEGIN');
    await assertCloudWriteAllowedTx(dbClient, companyId);

    // 1. Lock table row to eliminate race conditions
    const tableRes = await dbClient.query(
      `SELECT id, table_number, name, is_active, COALESCE(billing_group_count, 1)::INT AS billing_group_count
       FROM restaurant_tables
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [tableId, companyId]
    );

    if (tableRes.rows.length === 0) {
      throw new TableError('Table not found or belongs to another outlet.', 'TABLE_NOT_FOUND', 404);
    }

    const table = tableRes.rows[0];
    if (!table.is_active) {
      throw new TableError('Table is currently marked inactive.', 'TABLE_INACTIVE', 400);
    }

    // 2. Resolve target billing group (do not silently pick an arbitrary group if > 1 exist)
    const groupsRes = await dbClient.query(
      `SELECT id, group_index, group_suffix, display_label, is_active
       FROM table_billing_groups
       WHERE table_id = $1 AND company_id = $2 AND is_active = TRUE
       ORDER BY group_index ASC
       FOR UPDATE`,
      [tableId, companyId]
    );

    let targetGroup = null;
    if (options.billingGroupId) {
      targetGroup = groupsRes.rows.find((g) => g.id === options.billingGroupId) || null;
      if (!targetGroup) {
        throw new TableError('Selected billing group was not found or is inactive.', 'BILLING_GROUP_NOT_FOUND', 404);
      }
    } else if (groupsRes.rows.length === 1) {
      targetGroup = groupsRes.rows[0];
    } else if (groupsRes.rows.length > 1) {
      throw new TableError(
        `Table ${table.table_number} has ${groupsRes.rows.length} billing groups. Please select a specific billing group.`,
        'BILLING_GROUP_REQUIRED',
        400
      );
    } else {
      throw new TableError(`Table ${table.table_number} has no active billing groups configured.`, 'BILLING_GROUP_NOT_FOUND', 404);
    }

    // 3. Assert no active unclosed session exists for this billing group
    const activeRes = await dbClient.query(
      `SELECT id, waiter_id, status FROM table_sessions
       WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL
       LIMIT 1`,
      [targetGroup.id, companyId]
    );

    if (activeRes.rows.length > 0) {
      throw new TableError(`${targetGroup.display_label} is already occupied by another session.`, 'TABLE_ALREADY_OCCUPIED', 409);
    }

    const mergedMemberRes = await dbClient.query(
      `SELECT dg.id, dg.display_label
       FROM table_dining_group_members m
       JOIN table_dining_groups dg ON dg.id = m.dining_group_id
       WHERE m.billing_group_id = $1 AND m.company_id = $2 AND m.released_at IS NULL AND dg.status = 'ACTIVE'
       LIMIT 1`,
      [targetGroup.id, companyId]
    );
    if (mergedMemberRes.rows.length > 0) {
      throw new TableError(
        `${targetGroup.display_label} is currently part of merged dining group "${mergedMemberRes.rows[0].display_label}".`,
        'TABLE_IN_MERGED_GROUP',
        409
      );
    }

    if (!options.allowQrApproval) {
      const qrRes = await dbClient.query(
        `SELECT id FROM qr_order_requests
         WHERE requested_billing_group_id = $1
           AND company_id = $2
           AND is_initial_reservation = TRUE
           AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
           AND expires_at > CURRENT_TIMESTAMP
         LIMIT 1`,
        [targetGroup.id, companyId]
      );
      if (qrRes.rows.length > 0) {
        throw new TableError(`${targetGroup.display_label} is reserved for an incoming QR menu order awaiting waiter approval.`, 'GROUP_RESERVED', 409);
      }
    }

    const guestCount = Math.max(1, parseInt(options.guestCount || 2, 10));
    const notes = options.notes ? String(options.notes).trim() : null;
    const customerName = options.customerName
      ? String(options.customerName).replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || null
      : null;

    let session;
    try {
      const sessionRes = await dbClient.query(
        `INSERT INTO table_sessions (
            company_id, table_id, billing_group_id, group_label_snapshot, waiter_id, customer_name, status, guest_count, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, 'OCCUPIED', $7, $8)
         RETURNING id, company_id, table_id, billing_group_id, group_label_snapshot, waiter_id, customer_name, status, guest_count, notes, started_at`,
        [companyId, tableId, targetGroup.id, targetGroup.display_label, waiterId, customerName, guestCount, notes]
      );
      session = sessionRes.rows[0];
    } catch (insErr) {
      if (insErr.code === '23505') {
        throw new TableError(`${targetGroup.display_label} is already occupied by another session.`, 'TABLE_ALREADY_OCCUPIED', 409);
      }
      throw insErr;
    }

    await recordAuditEvent({
      companyId,
      userId: waiterId,
      action: 'TABLE_SESSION_OPENED',
      entityType: 'TABLE_SESSION',
      entityId: session.id,
      newValues: {
        tableId,
        tableNumber: table.table_number,
        billingGroupId: targetGroup.id,
        groupLabel: targetGroup.display_label,
        guestCount
      }
    }, dbClient);

    await publishEventTx(dbClient, {
      companyId,
      eventType: 'table.updated',
      aggregateId: tableId,
      tableSessionId: session.id,
      payload: {
        tableId,
        tableNumber: table.table_number,
        billingGroupId: targetGroup.id,
        groupLabel: targetGroup.display_label,
        sessionId: session.id,
        status: 'OCCUPIED'
      }
    });

    await maybeEnqueueLocalOutboxTx(dbClient, {
      companyId,
      aggregateType: 'TABLE_SESSION',
      aggregateId: session.id,
      operationType: 'TABLE_SESSION_SYNC',
      payload: { session, billingGroup: targetGroup }
    });
    await recordReplicaDeltaTx(dbClient, {
      companyId,
      entityType: 'TABLE_SESSION',
      entityId: session.id,
      payload: { session, billingGroup: targetGroup }
    });

    if (shouldCommit) await dbClient.query('COMMIT');

    return {
      sessionId: session.id,
      tableId: session.table_id,
      billingGroupId: session.billing_group_id,
      groupLabel: targetGroup.display_label,
      tableNumber: table.table_number,
      tableName: targetGroup.display_label,
      waiterId: session.waiter_id,
      status: session.status,
      guestCount: session.guest_count,
      startedAt: session.started_at,
      items: []
    };
  } catch (err) {
    if (shouldCommit) await dbClient.query('ROLLBACK');
    throw err;
  } finally {
    if (shouldCommit) dbClient.release();
  }
}

/**
 * Adds or updates ordered products in a table session.
 * Correctly snapshot-isolates products, brands, unit prices, and kitchen eligibility.
 */
async function addOrUpdateTableItems(companyId, sessionId, userId, items, client = null) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new TableError('At least one product item is required.', 'ITEMS_REQUIRED', 400);
  }

  const dbClient = client || await pool.connect();
  const shouldCommit = !client;

  try {
    if (shouldCommit) await dbClient.query('BEGIN');
    await assertCloudWriteAllowedTx(dbClient, companyId);

    // 1. Lock and validate session
    const sessionRes = await dbClient.query(
      `SELECT s.id, s.company_id, s.table_id, s.billing_group_id, s.waiter_id, s.status, s.closed_at,
              t.table_number, COALESCE(s.group_label_snapshot, t.name) AS table_name
       FROM table_sessions s
       JOIN restaurant_tables t ON s.table_id = t.id
       WHERE s.id = $1 AND s.company_id = $2
       FOR UPDATE OF s`,
      [sessionId, companyId]
    );

    if (sessionRes.rows.length === 0) {
      throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
    }

    const session = sessionRes.rows[0];

    if (session.closed_at) {
      throw new TableError('Cannot add items to a closed table session.', 'SESSION_CLOSED', 400);
    }

    if (session.status === 'BILL_REQUESTED') {
      throw new TableError('Bill has already been requested for this table. Reopen order to add items.', 'BILL_ALREADY_REQUESTED', 400);
    }

    // 2. Process each line item
    for (const item of items) {
      const productId = item.productId || item.product_id;
      const quantity = parseInt(item.quantity, 10);
      const notes = item.notes ? String(item.notes).trim() : null;

      if (!productId && !item.itemId && !item.id) {
        throw new TableError('Product ID is required for each item.', 'INVALID_PRODUCT', 400);
      }
      if (isNaN(quantity) || (quantity <= 0 && !item.replaceQuantity && !item.setQuantity)) {
        throw new TableError('Quantity must be a positive integer.', 'INVALID_QUANTITY', 400);
      }

      // Check if item already exists in session (not cancelled)
      let existingItemRes;
      if (item.itemId || item.id) {
        existingItemRes = await dbClient.query(
          `SELECT id, product_id, product_name_snapshot, brand_name_snapshot, is_kitchen_item,
                  quantity, sent_quantity, notes, kot_status
           FROM table_order_items
           WHERE id = $1 AND session_id = $2 AND company_id = $3 AND kot_status != 'CANCELLED'`,
          [item.itemId || item.id, sessionId, companyId]
        );
      } else {
        existingItemRes = await dbClient.query(
          `SELECT id, product_id, product_name_snapshot, brand_name_snapshot, is_kitchen_item,
                  quantity, sent_quantity, notes, kot_status
           FROM table_order_items
           WHERE session_id = $1 AND product_id = $2 AND kot_status != 'CANCELLED'
             AND COALESCE(notes, '') = COALESCE($3, '')
           ORDER BY created_at ASC
           LIMIT 1`,
          [sessionId, productId, notes]
        );
      }

      if (existingItemRes.rows.length > 0) {
        const existing = existingItemRes.rows[0];
        const newNotes = item.notes !== undefined ? (item.notes ? String(item.notes).trim() : null) : existing.notes;
        let newQuantity;
        if (item.replaceQuantity || item.setQuantity) {
          newQuantity = quantity;
        } else {
          newQuantity = existing.quantity + quantity;
        }

        if (newQuantity < 0) {
          throw new TableError('Quantity cannot be negative.', 'INVALID_QUANTITY', 400);
        }

        const prevSent = parseInt(existing.sent_quantity, 10) || 0;

        // Requirement F: If quantity is reduced below what was already sent to the kitchen,
        // create a KOT cancellation/correction ticket with audit history.
        if (newQuantity < prevSent && existing.is_kitchen_item) {
          const reducedQty = prevSent - newQuantity;
          if (reducedQty > 0) {
            const printerRes = await dbClient.query(
              `SELECT id, printer_name, characters_per_line, paper_width_mm
               FROM printers
               WHERE company_id = $1 AND is_active = TRUE AND printer_role = 'KITCHEN_KOT'
               LIMIT 1`,
              [companyId]
            );

            let cancelJobId = null;
            if (printerRes.rows.length > 0) {
              const printer = printerRes.rows[0];
              cancelJobId = crypto.randomUUID();
              const cancelPayload = {
                jobType: 'KOT_CANCELLATION',
                title: '*** KOT CANCELLATION / REDUCTION ***',
                header: "Seri's Hub & 8it Cafe",
                tableNumber: formatPrintTableNumber(session.table_name),
                waiterName: session.waiter_name || session.waiter_username || 'Staff',
                cancellationReason: item.reason || item.notes || `Quantity reduced from ${prevSent} to ${newQuantity} by waiter`,
                createdAt: new Date().toISOString(),
                items: [
                  {
                    brandName: existing.brand_name_snapshot,
                    itemName: existing.product_name_snapshot,
                    quantity: reducedQty,
                    notes: `REDUCED (New total: ${newQuantity})`
                  }
                ]
              };

              await dbClient.query(
                `INSERT INTO print_jobs (
                    id, company_id, printer_id, payload, job_type, status, attempts_count, created_at
                 ) VALUES ($1, $2, $3, $4, 'KOT_CANCELLATION', 'PENDING', 0, clock_timestamp())`,
                [cancelJobId, companyId, printer.id, JSON.stringify(cancelPayload)]
              );

              await publishEventTx(dbClient, {
                companyId,
                eventType: 'print_job.available',
                aggregateId: cancelJobId,
                tableSessionId: sessionId,
                payload: {
                  jobId: cancelJobId,
                  printerId: printer.id,
                  jobType: 'KOT_CANCELLATION'
                }
              });
              await publishEventTx(dbClient, {
                companyId,
                eventType: 'kot.cancelled',
                aggregateId: existing.id,
                tableSessionId: sessionId,
                payload: {
                  sessionId,
                  itemName: existing.product_name_snapshot,
                  reducedQuantity: reducedQty
                }
              });
            }

            await recordAuditEvent({
              companyId,
              userId,
              action: 'TABLE_KOT_QUANTITY_REDUCED',
              entityType: 'TABLE_ORDER_ITEM',
              entityId: existing.id,
              newValues: {
                productName: existing.product_name_snapshot,
                previousQuantity: existing.quantity,
                previousSent: prevSent,
                newQuantity,
                reducedQuantity: reducedQty,
                cancelJobId
              }
            }, dbClient);
          }
        }

        // Determine new kot_status
        let newKotStatus;
        if (newQuantity === 0) {
          newKotStatus = 'CANCELLED';
        } else if (newQuantity > prevSent) {
          newKotStatus = prevSent > 0 ? 'PARTIALLY_SENT' : 'PENDING';
        } else {
          newKotStatus = 'SENT';
        }

        const newSentQty = Math.min(newQuantity, prevSent);
        await dbClient.query(
          `UPDATE table_order_items
           SET quantity = $1, sent_quantity = $2, notes = $3, kot_status = $4, updated_at = CURRENT_TIMESTAMP
           WHERE id = $5`,
          [newQuantity, newSentQty, newNotes, newKotStatus, existing.id]
        );

        await syncOrderLineReservationTx(dbClient, {
          companyId,
          sourceType: 'TABLE_ORDER_ITEM',
          sourceId: existing.id,
          tableSessionId: sessionId,
          billingGroupId: session.billing_group_id || null,
          productId: existing.product_id,
          orderedQuantity: newQuantity,
          orderType: 'DINE_IN',
          variantName: existing.variant_name || null,
          modifierIds: Array.isArray(existing.modifier_ids) ? existing.modifier_ids : [],
          boundRecipeVersion: existing.recipe_version || null,
          userId
        });
      } else {
        if (quantity <= 0) {
          throw new TableError('Quantity must be a positive integer.', 'INVALID_QUANTITY', 400);
        }

        // Lookup product and brand details
        const prodRes = await dbClient.query(
          `SELECT p.id, p.name, p.base_price AS selling_price, p.is_kitchen_item, p.is_active,
                  b.id AS brand_id, b.name AS brand_name, b.is_active AS brand_active
           FROM products p
           JOIN brands b ON p.brand_id = b.id
           WHERE p.id = $1 AND p.company_id = $2`,
          [productId, companyId]
        );

        if (prodRes.rows.length === 0) {
          throw new TableError(`Product not found: ${productId}`, 'PRODUCT_NOT_FOUND', 404);
        }

        const prod = prodRes.rows[0];
        if (!prod.is_active || !prod.brand_active) {
          throw new TableError(`Product ${prod.name} or its brand is inactive.`, 'PRODUCT_INACTIVE', 400);
        }

        // Insert new line item with sent_quantity = 0, kot_status = 'PENDING'
        const insOrderItemRes = await dbClient.query(
          `INSERT INTO table_order_items (
              company_id, session_id, product_id, brand_id,
              product_name_snapshot, brand_name_snapshot, unit_price,
              quantity, sent_quantity, is_kitchen_item, notes, kot_status
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $10, 'PENDING')
           RETURNING id`,
          [
            companyId,
            sessionId,
            prod.id,
            prod.brand_id,
            prod.name,
            prod.brand_name,
            prod.selling_price,
            quantity,
            true,
            notes
          ]
        );

        await syncOrderLineReservationTx(dbClient, {
          companyId,
          sourceType: 'TABLE_ORDER_ITEM',
          sourceId: insOrderItemRes.rows[0].id,
          tableSessionId: sessionId,
          billingGroupId: session.billing_group_id || null,
          productId: prod.id,
          orderedQuantity: quantity,
          orderType: 'DINE_IN',
          userId
        });
      }
    }

    // 3. Update session status to ORDER_PENDING if kitchen items pending, or OCCUPIED
    const pendingKitchenRes = await dbClient.query(
      `SELECT 1 FROM table_order_items
       WHERE session_id = $1 AND quantity > sent_quantity AND kot_status != 'CANCELLED'
       LIMIT 1`,
      [sessionId]
    );

    const newStatus = pendingKitchenRes.rows.length > 0 ? 'ORDER_PENDING' : 'OCCUPIED';
    await dbClient.query(
      `UPDATE table_sessions
       SET status = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [newStatus, sessionId]
    );

    await recordAuditEvent({
      companyId,
      userId,
      action: 'TABLE_ITEMS_UPDATED',
      entityType: 'TABLE_SESSION',
      entityId: sessionId,
      newValues: { itemsCount: items.length }
    }, dbClient);

    const updatedItems = await getSessionItems(companyId, sessionId, dbClient);

    await publishEventTx(dbClient, {
      companyId,
      eventType: 'table.updated',
      aggregateId: session.table_id || sessionId,
      tableSessionId: sessionId,
      payload: {
        tableId: session.table_id,
        billingGroupId: session.billing_group_id || null,
        sessionId,
        tableNumber: session.table_number,
        status: newStatus
      }
    });
    await publishEventTx(dbClient, {
      companyId,
      eventType: 'order.updated',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: { sessionId, status: newStatus }
    });
    const sessItemsSnap = await dbClient.query(`SELECT * FROM table_sessions WHERE id = $1 AND company_id = $2`, [sessionId, companyId]);
    const itemRowsSnap = await dbClient.query(`SELECT * FROM table_order_items WHERE session_id = $1`, [sessionId]);
    if (sessItemsSnap.rows.length > 0) {
      await recordReplicaDeltaTx(dbClient, {
        companyId,
        entityType: 'TABLE_SESSION',
        entityId: sessionId,
        payload: { session: sessItemsSnap.rows[0], items: itemRowsSnap.rows }
      });
    }

    if (shouldCommit) await dbClient.query('COMMIT');

    return {
      sessionId,
      tableNumber: session.table_number,
      status: newStatus,
      items: updatedItems
    };
  } catch (err) {
    if (shouldCommit) await dbClient.query('ROLLBACK');
    throw err;
  } finally {
    if (shouldCommit) dbClient.release();
  }
}

/**
 * Removes an unsent item from a table order or dispatches a cancellation ticket
 * if the item was already sent to the kitchen.
 */
async function removeTableItem(companyId, sessionId, itemId, userId, dbPool = pool) {
  const itemRes = await dbPool.query(
    `SELECT i.id, i.session_id, i.product_name_snapshot, i.brand_name_snapshot, i.is_kitchen_item,
            i.quantity, i.sent_quantity, i.kot_status,
            s.table_id, t.name as table_name, u.full_name as waiter_name, u.username as waiter_username
     FROM table_order_items i
     JOIN table_sessions s ON i.session_id = s.id
     JOIN restaurant_tables t ON s.table_id = t.id
     JOIN users u ON s.waiter_id = u.id
     WHERE i.id = $1 AND i.session_id = $2 AND i.company_id = $3`,
    [itemId, sessionId, companyId]
  );

  if (itemRes.rows.length === 0) {
    throw new TableError('Item not found in this table session.', 'ITEM_NOT_FOUND', 404);
  }

  const item = itemRes.rows[0];
  const sentQty = parseInt(item.sent_quantity, 10) || 0;

  if (item.kot_status === 'SENT' || sentQty > 0) {
    throw new TableError('Items already sent to kitchen cannot be removed directly.', 'ITEM_ALREADY_SENT', 400);
  }

  await dbPool.query(
    `DELETE FROM table_order_items WHERE id = $1`,
    [itemId]
  );

  await recordAuditEvent({
    companyId,
    userId,
    action: 'TABLE_ITEM_REMOVED',
    entityType: 'TABLE_ORDER_ITEM',
    entityId: itemId,
    newValues: { productName: item.product_name_snapshot, quantity: item.quantity }
  }, dbPool);

  // Re-evaluate pending status
  const pendingKitchenRes = await dbPool.query(
    `SELECT 1 FROM table_order_items
     WHERE session_id = $1 AND quantity > sent_quantity AND kot_status != 'CANCELLED'
     LIMIT 1`,
    [sessionId]
  );

  const newStatus = pendingKitchenRes.rows.length > 0 ? 'ORDER_PENDING' : 'OCCUPIED';
  await dbPool.query(
    `UPDATE table_sessions SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
    [newStatus, sessionId]
  );

  return { success: true, removedItemId: itemId, newStatus };
}

/**
 * Sends a KOT batch for newly added or increased kitchen items in the table session (Incremental KOT).
 * Excludes packaged retail items.
 * Uses atomic row locking, sequence-based KOT numbering, and idempotency.
 */
async function sendKotForTableSession(companyId, sessionId, waiterId, idempotencyKey = null, client = null, kotOptions = {}) {
  const dbClient = client || await pool.connect();
  const shouldCommit = !client;

  try {
    if (shouldCommit) await dbClient.query('BEGIN');
    await assertCloudWriteAllowedTx(dbClient, companyId);

    // 1. Concurrency lock on session (Requirement E)
    const sessionLockHash = crypto.createHash('sha256').update(`${companyId}:session:${sessionId}`).digest().readInt32BE(0);
    await dbClient.query('SELECT pg_advisory_xact_lock($1)', [sessionLockHash]);

    // 2. Check idempotency key if provided
    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:${idempotencyKey}`).digest().readInt32BE(0);
      await dbClient.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);

      const existingIdemp = await dbClient.query(
        `SELECT response_status_code, response_body
         FROM idempotency_keys
         WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );

      if (existingIdemp.rows.length > 0) {
        if (shouldCommit) await dbClient.query('COMMIT');
        return existingIdemp.rows[0].response_body;
      }
    }

    // 3. Lock table session
    const sessionRes = await dbClient.query(
      `SELECT s.id, s.company_id, s.table_id, s.billing_group_id, s.waiter_id, s.status, s.closed_at,
              t.table_number, COALESCE(s.group_label_snapshot, t.name) AS table_name,
              u.full_name AS waiter_name, u.username AS waiter_username
       FROM table_sessions s
       JOIN restaurant_tables t ON s.table_id = t.id
       JOIN users u ON s.waiter_id = u.id
       WHERE s.id = $1 AND s.company_id = $2
       FOR UPDATE OF s`,
      [sessionId, companyId]
    );

    if (sessionRes.rows.length === 0) {
      throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
    }

    const session = sessionRes.rows[0];

    if (session.closed_at) {
      throw new TableError('Cannot send KOT for a closed table session.', 'SESSION_CLOSED', 400);
    }

    // 4. Find all kitchen-eligible items for this session FOR UPDATE
    const allKitchenItemsRes = await dbClient.query(
      `SELECT toi.id, toi.product_id, toi.brand_id, toi.brand_name_snapshot, toi.product_name_snapshot,
              toi.quantity, toi.sent_quantity, toi.notes, toi.kot_status,
              p.category_id
       FROM table_order_items toi
       LEFT JOIN products p ON toi.product_id = p.id
       WHERE toi.session_id = $1 AND toi.company_id = $2
         AND toi.kot_status != 'CANCELLED'
       ORDER BY toi.created_at ASC
       FOR UPDATE OF toi`,
      [sessionId, companyId]
    );

    // 5. Calculate quantity differences:
    // quantity_to_send = current_ordered_quantity - previously_sent_quantity
    // Only send an item when quantity_to_send > 0.
    const itemsToDispatch = [];
    for (const item of allKitchenItemsRes.rows) {
      const currentQty = parseInt(item.quantity, 10) || 0;
      const sentQty = parseInt(item.sent_quantity, 10) || 0;
      const deltaQty = currentQty - sentQty;

      if (deltaQty > 0) {
        itemsToDispatch.push({
          orderItemId: item.id,
          productId: item.product_id,
          brandId: item.brand_id,
          brandName: item.brand_name_snapshot,
          itemName: item.product_name_snapshot,
          quantity: deltaQty,
          notes: item.notes || null,
          categoryId: item.category_id,
          totalQtyAfter: currentQty
        });
      }
    }

    // 6. If no new kitchen items to send:
    if (itemsToDispatch.length === 0) {
      throw new TableError('No items pending to be sent to kitchen.', 'NO_PENDING_KITCHEN_ITEMS', 400);
    }

    // 7. Calculate next batch number:
    const batchRes = await dbClient.query(
      `SELECT COALESCE(MAX(batch_number), 0) + 1 AS next_batch
       FROM kots
       WHERE table_session_id = $1 AND company_id = $2`,
      [sessionId, companyId]
    );
    const batchNumber = parseInt(batchRes.rows[0].next_batch, 10);
    const isAdditional = batchNumber > 1;

    // 8. Generate concurrency-safe distinct daily Dine-In KOT number (Finding 10)
    const kotId = crypto.randomUUID();
    const { generateDailyKotNumber } = require('./kot.service');
    const kotNumber = await generateDailyKotNumber(dbClient, companyId, 'DINE_IN');
    const waiterName = session.waiter_name || session.waiter_username || 'Staff';

    // 9. Insert KOT record with is_additional flag
    await dbClient.query(
      `INSERT INTO kots (
          id, company_id, invoice_id, table_session_id, table_id, waiter_id,
          batch_number, kot_number, cashier_id, table_number_snapshot, waiter_name_snapshot,
          order_type, is_reprint, reprint_count, is_additional
       ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $5, $8, $9, 'DINE_IN', FALSE, 0, $10)`,
      [
        kotId,
        companyId,
        sessionId,
        session.table_id,
        waiterId,
        batchNumber,
        kotNumber,
        session.table_name,
        waiterName,
        isAdditional
      ]
    );

    // 10. Insert KOT items and link to table order items
    for (const item of itemsToDispatch) {
      await dbClient.query(
        `INSERT INTO kot_items (
            id, kot_id, invoice_item_id, table_order_item_id, brand_id,
            brand_name_snapshot, item_name_snapshot, quantity, preparation_notes
         ) VALUES ($1, $2, NULL, $3, $4, $5, $6, $7, $8)`,
        [
          crypto.randomUUID(),
          kotId,
          item.orderItemId,
          item.brandId,
          item.brandName,
          item.itemName,
          item.quantity,
          item.notes || null
        ]
      );

      // Transactionally update sent_quantity to current total quantity and mark SENT
      await dbClient.query(
        `UPDATE table_order_items
         SET sent_quantity = $1, kot_status = 'SENT', kot_id = $2, kot_batch_number = $3,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $4`,
        [item.totalQtyAfter, kotId, batchNumber, item.orderItemId]
      );
    }

    // 11. Queue print job for kitchen thermal printer(s) with category routing (Finding 16)
    const printerItems = itemsToDispatch.map(i => ({
      brandName: i.brandName,
      itemName: i.itemName,
      quantity: i.quantity,
      notes: i.notes,
      categoryId: i.categoryId
    }));

    const watermarkText = kotOptions.orderSource === 'QR_MENU'
      ? (isAdditional ? `** ADDITIONAL QR ORDER (BATCH #${batchNumber}) **` : '** SOURCE: QR MENU **')
      : (isAdditional ? `** ADDITIONAL ORDER (BATCH #${batchNumber}) **` : null);

    const dispatchResult = await dispatchKotToKitchenPrinters(dbClient, {
      companyId,
      kotId,
      kotNumber,
      orderType: 'DINE_IN',
      tableNumber: formatPrintTableNumber(session.table_name),
      waiterName,
      batchNumber,
      isReprint: false,
      items: printerItems,
      watermark: watermarkText
    });

    // 12. Update table session status to OCCUPIED
    await dbClient.query(
      `UPDATE table_sessions
       SET status = 'OCCUPIED', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [sessionId]
    );

    const responsePayload = {
      success: true,
      kotId,
      kotNumber,
      batchNumber,
      isAdditional,
      tableNumber: session.table_number,
      tableName: session.table_name,
      waiterName,
      itemCount: itemsToDispatch.length,
      itemsCount: itemsToDispatch.length,
      jobStatus: dispatchResult.status === 'NO_ACTIVE_PRINTER' ? 'READY' : 'PENDING',
      printJobId: dispatchResult.printJobs?.[0]?.printJobId || null,
      printJobs: dispatchResult.printJobs || [],
      items: itemsToDispatch.map((r) => ({
        id: r.orderItemId,
        brandId: r.brandId,
        brandName: r.brandName,
        productName: r.itemName,
        quantity: r.quantity,
        notes: r.notes
      })),
      message: isAdditional
        ? `Additional KOT #${kotNumber} (Batch #${batchNumber}) sent to kitchen (${itemsToDispatch.length} items).`
        : `KOT #${kotNumber} successfully dispatched to kitchen.`
    };

    // 13. Store idempotency record if key provided
    if (idempotencyKey) {
      const hash = crypto.createHash('sha256').update(JSON.stringify({ sessionId, waiterId })).digest('hex');
      await dbClient.query(
        `INSERT INTO idempotency_keys (
            id, company_id, user_id, key, request_path, request_params_hash,
            response_status_code, response_body, status, expires_at
         ) VALUES (
            $1, $2, $3, $4, $5, $6,
            201, $7, 'COMPLETED', CURRENT_TIMESTAMP + INTERVAL '24 hours'
         )
         ON CONFLICT (company_id, key) DO NOTHING`,
        [crypto.randomUUID(), companyId, waiterId, idempotencyKey, `/api/v1/tables/sessions/${sessionId}/send-kot`, hash, JSON.stringify(responsePayload)]
      );
    }

    await recordAuditEvent({
      companyId,
      userId: waiterId,
      action: isAdditional ? 'TABLE_KOT_ADDITIONAL_SENT' : 'TABLE_KOT_SENT',
      entityType: 'KOT',
      entityId: kotId,
      newValues: { tableId: session.table_id, sessionId, kotNumber, batchNumber, isAdditional, itemsCount: itemsToDispatch.length }
    }, dbClient);

    await publishEventTx(dbClient, {
      companyId,
      eventType: 'kot.created',
      aggregateId: kotId,
      tableSessionId: sessionId,
      payload: {
        kotId,
        kotNumber,
        batchNumber,
        tableId: session.table_id,
        sessionId
      }
    });
    await publishEventTx(dbClient, {
      companyId,
      eventType: 'table.updated',
      aggregateId: session.table_id,
      tableSessionId: sessionId,
      payload: { tableId: session.table_id, sessionId, status: 'KOT_SENT' }
    });
    await publishEventTx(dbClient, {
      companyId,
      eventType: 'order.updated',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: { sessionId, status: 'KOT_SENT' }
    });

    const kotRowRes = await dbClient.query(`SELECT * FROM kots WHERE id = $1 AND company_id = $2`, [kotId, companyId]);
    if (kotRowRes.rows.length > 0) {
      const kotItemsRes = await dbClient.query(`SELECT * FROM kot_items WHERE kot_id = $1`, [kotId]);
      await maybeEnqueueLocalOutboxTx(dbClient, {
        companyId,
        aggregateType: 'KOT',
        aggregateId: kotId,
        operationType: 'KOT_SYNC',
        payload: { kot: kotRowRes.rows[0], items: kotItemsRes.rows }
      });
      await recordReplicaDeltaTx(dbClient, {
        companyId,
        entityType: 'KOT',
        entityId: kotId,
        payload: {
          kot: kotRowRes.rows[0],
          items: kotItemsRes.rows,
          sequenceHwm: { kotNumber: kotRowRes.rows[0]?.kot_number || null }
        }
      });
    }

    if (shouldCommit) await dbClient.query('COMMIT');

    return responsePayload;
  } catch (err) {
    if (shouldCommit) await dbClient.query('ROLLBACK');
    throw err;
  } finally {
    if (shouldCommit) dbClient.release();
  }
}

/**
 * Marks a table session as BILL_REQUESTED.
 * Alerts cashier and locks accidental changes by waiter.
 */
async function requestBillForTable(companyId, sessionId, waiterId, dbPool = pool) {
  const sessionRes = await dbPool.query(
    `SELECT s.id, s.table_id, s.status, s.closed_at, t.table_number
     FROM table_sessions s
     JOIN restaurant_tables t ON s.table_id = t.id
     WHERE s.id = $1 AND s.company_id = $2`,
    [sessionId, companyId]
  );

  if (sessionRes.rows.length === 0) {
    throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
  }

  const session = sessionRes.rows[0];

  if (session.closed_at) {
    throw new TableError('Table session is already closed.', 'SESSION_CLOSED', 400);
  }

  // Update status to BILL_REQUESTED
  await dbPool.query(
    `UPDATE table_sessions
     SET status = 'BILL_REQUESTED', bill_requested_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1`,
    [sessionId]
  );

  await recordAuditEvent({
    companyId,
    userId: waiterId,
    action: 'TABLE_BILL_REQUESTED',
    entityType: 'TABLE_SESSION',
    entityId: sessionId,
    newValues: { tableNumber: session.table_number }
  }, dbPool);

  return {
    success: true,
    sessionId,
    tableNumber: session.table_number,
    status: 'BILL_REQUESTED'
  };
}

/**
 * Reopens an order that was in BILL_REQUESTED state to allow additional ordering.
 */
async function reopenTableOrder(companyId, sessionId, userId, dbPool = pool) {
  const res = await dbPool.query(
    `UPDATE table_sessions
     SET status = 'OCCUPIED', updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND company_id = $2 AND closed_at IS NULL
     RETURNING id, status`,
    [sessionId, companyId]
  );

  if (res.rows.length === 0) {
    throw new TableError('Active table session not found.', 'SESSION_NOT_FOUND', 404);
  }

  return { success: true, sessionId, status: 'OCCUPIED' };
}

/**
 * Settles and closes a table session via Cashier checkout.
 * Atomically creates and settles the invoice, records payments, deducts inventory stock,
 * marks table session as COMPLETED, and safely sets table status back to AVAILABLE!
 */
async function checkoutTableSession(companyId, sessionId, cashierId, { tenders, idempotencyKey, counterCode = 'COUNTER-01', customerName, customer_name, expectedBillingGroupId = null }) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Lock and validate table session
    const sessionRes = await client.query(
      `SELECT s.id, s.company_id, s.table_id, s.billing_group_id, s.waiter_id, s.customer_name, s.status, s.closed_at, s.invoice_id,
              t.table_number, COALESCE(t.billing_group_count, 1)::INT AS billing_group_count,
              COALESCE(s.group_label_snapshot, t.name) AS table_name
       FROM table_sessions s
       JOIN restaurant_tables t ON s.table_id = t.id
       WHERE s.id = $1 AND s.company_id = $2
       FOR UPDATE OF s`,
      [sessionId, companyId]
    );

    if (sessionRes.rows.length === 0) {
      throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
    }

    const session = sessionRes.rows[0];

    if (Number(session.billing_group_count || 1) > 1 && !expectedBillingGroupId) {
      throw new TableError(
        'Billing group identity is required to checkout a multi-group table session.',
        'BILLING_GROUP_REQUIRED',
        400
      );
    }

    if (expectedBillingGroupId && session.billing_group_id !== expectedBillingGroupId) {
      throw new TableError(
        'Selected billing group does not match the target table session.',
        'BILLING_GROUP_MISMATCH',
        409
      );
    }

    if (session.closed_at) {
      throw new TableError('Table session is already closed and settled.', 'SESSION_ALREADY_CLOSED', 400);
    }

    // 2. Fetch all ordered products in this session
    const itemsRes = await client.query(
      `SELECT product_id, quantity, unit_price
       FROM table_order_items
       WHERE session_id = $1 AND company_id = $2 AND kot_status != 'CANCELLED'
       ORDER BY created_at ASC`,
      [sessionId, companyId]
    );

    if (itemsRes.rows.length === 0) {
      throw new TableError('Cannot checkout an empty table order with 0 items.', 'EMPTY_ORDER', 400);
    }

    if (!tenders || !Array.isArray(tenders) || tenders.length === 0) {
      throw new TableError('Payment tenders are required to complete table checkout.', 'PAYMENT_TENDERS_REQUIRED', 400);
    }

    // Format items payload for createInvoice
    const itemsPayload = itemsRes.rows.map((i) => ({
      productId: i.product_id,
      quantity: i.quantity,
      discountAmount: 0
    }));

    // 3. Create and atomically settle customer invoice using billing service
    // Pass counterCode & notes linking Table #
    const shortTableSnapshot = String(session.table_name || '').slice(0, 20);
    const invoicePayload = {
      orderType: 'DINE_IN',
      consumeTableSessionId: sessionId,
      tableNumberSnapshot: shortTableSnapshot,
      items: itemsPayload,
      tenders,
      counterCode,
      customerName: customerName || customer_name || session.customer_name || null,
      notes: `Dine-In Settlement: ${session.table_name}`
    };

    const invoiceKey = idempotencyKey ? `tbl-inv-${idempotencyKey}` : null;
    const settledInvoice = await createInvoice(companyId, cashierId, invoicePayload, invoiceKey);

    if (settledInvoice.payment_status !== 'PAID') {
      throw new TableError('Invoice payment could not be settled. Table remains open.', 'PAYMENT_INCOMPLETE', 400);
    }

    // 4. Close table session and link settled invoice
    await client.query(
      `UPDATE table_sessions
       SET status = 'COMPLETED',
           invoice_id = $1,
           closed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [settledInvoice.id, sessionId]
    );

    // Close any active merged dining group linked to this session and release its members
    const closedDgRes = await client.query(
      `UPDATE table_dining_groups
       SET status = 'CLOSED', closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
       WHERE table_session_id = $1 AND company_id = $2 AND status = 'ACTIVE'
       RETURNING id`,
      [sessionId, companyId]
    );
    if (closedDgRes.rows.length > 0) {
      await client.query(
        `UPDATE table_dining_group_members
         SET released_at = CURRENT_TIMESTAMP
         WHERE dining_group_id = ANY($1::uuid[]) AND released_at IS NULL`,
        [closedDgRes.rows.map((r) => r.id)]
      );
    }

    // Invalidate any QR guest sessions bound to this closed table session and expire their pending requests
    const closedGsRes = await client.query(
      `UPDATE qr_guest_sessions
       SET is_active = FALSE
       WHERE authorized_table_session_id = $1 AND company_id = $2
       RETURNING id`,
      [sessionId, companyId]
    );
    const closedGsIds = closedGsRes.rows.map((r) => r.id);
    if (closedGsIds.length > 0) {
      await client.query(
        `UPDATE qr_order_requests
         SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
         WHERE qr_guest_session_id = ANY($1::uuid[])
           AND company_id = $2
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
           table_session_id = $1
           OR ($3::uuid[] IS NOT NULL AND cardinality($3::uuid[]) > 0 AND qr_guest_session_id = ANY($3::uuid[]))
         )
       RETURNING id, qr_guest_session_id, table_id, billing_group_id`,
      [sessionId, companyId, closedGsIds.length > 0 ? closedGsIds : null]
    );

    // Ensure settled invoice has order_type = 'DINE_IN' and table references
    await client.query(
      `UPDATE invoices
       SET order_type = 'DINE_IN',
           table_session_id = $1,
           table_number_snapshot = $2
       WHERE id = $3`,
      [sessionId, shortTableSnapshot, settledInvoice.id]
    );

    // 5. Link any table KOTs that were missing invoice_id
    await client.query(
      `UPDATE kots
       SET invoice_id = $1
       WHERE table_session_id = $2 AND invoice_id IS NULL`,
      [settledInvoice.id, sessionId]
    );

    const closedCombRes = await client.query(
      `UPDATE combined_bill_requests
       SET status = 'SETTLED', invoice_id = $1, settled_by = $2, settled_at = CURRENT_TIMESTAMP, updated_at = clock_timestamp()
       WHERE company_id = $3 AND status = 'PENDING' AND $4::uuid = ANY(session_ids)
       RETURNING id`,
      [settledInvoice.id, cashierId, companyId, sessionId]
    );
    if (closedCombRes.rows.length > 0) {
      await publishEventTx(client, {
        companyId,
        eventType: 'billing.combined_completed',
        aggregateId: settledInvoice.id,
        tableSessionId: sessionId,
        payload: { invoiceId: settledInvoice.id, sessionIds: [sessionId] }
      });
    }

    await recordAuditEvent({
      companyId,
      userId: cashierId,
      action: 'TABLE_SESSION_SETTLED',
      entityType: 'TABLE_SESSION',
      entityId: sessionId,
      newValues: {
        tableNumber: session.table_number,
        invoiceId: settledInvoice.id,
        invoiceNumber: settledInvoice.invoiceNumber || settledInvoice.invoice_number,
        grandTotal: settledInvoice.grandTotal || settledInvoice.grand_total
      }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: session.table_id || sessionId,
      tableSessionId: sessionId,
      payload: {
        tableId: session.table_id,
        billingGroupId: session.billing_group_id || null,
        tableNumber: session.table_number,
        sessionId,
        status: 'AVAILABLE'
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'order.updated',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: {
        sessionId,
        status: 'CLOSED',
        guestSessionIds: closedGsIds
      }
    });
    for (const sc of resolvedCallsRes.rows) {
      await publishEventTx(client, {
        companyId,
        eventType: 'service_call.updated',
        aggregateId: sc.id,
        tableSessionId: sessionId,
        payload: {
          id: sc.id,
          status: 'RESOLVED',
          tableId: sc.table_id,
          billingGroupId: sc.billing_group_id,
          guestSessionId: sc.qr_guest_session_id
        }
      });
    }
    const settledSessRes = await client.query(`SELECT * FROM table_sessions WHERE id = $1 AND company_id = $2`, [sessionId, companyId]);
    if (settledSessRes.rows.length > 0) {
      await recordReplicaDeltaTx(client, {
        companyId,
        entityType: 'TABLE_SESSION',
        entityId: sessionId,
        payload: { session: settledSessRes.rows[0] }
      });
    }

    await client.query('COMMIT');

    return {
      success: true,
      message: `Table ${session.table_number} successfully settled and closed. Table is now AVAILABLE.`,
      tableNumber: session.table_number,
      tableName: session.table_name,
      sessionId,
      invoice: settledInvoice
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Retrieves KOT history for a specific table session.
 */
async function listKotsForSession(companyId, sessionId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT k.id, k.kot_number, k.batch_number, k.table_number_snapshot,
            k.waiter_name_snapshot, k.is_reprint, k.created_at,
            COUNT(i.id)::INT AS items_count
     FROM kots k
     LEFT JOIN kot_items i ON k.id = i.kot_id
     WHERE k.table_session_id = $1 AND k.company_id = $2
     GROUP BY k.id
     ORDER BY k.batch_number ASC, k.created_at ASC`,
    [sessionId, companyId]
  );

  return res.rows.map((r) => ({
    id: r.id,
    kotNumber: r.kot_number,
    batchNumber: r.batch_number,
    tableName: r.table_number_snapshot,
    waiterName: r.waiter_name_snapshot,
    isReprint: Boolean(r.is_reprint),
    itemsCount: r.items_count,
    createdAt: r.created_at
  }));
}

/**
 * Releases (cancels) an open table session that has no order items, returning the
 * table to AVAILABLE. Used when guests are seated by mistake or leave before ordering.
 * Sessions with any items must be settled through checkout instead.
 */
async function releaseEmptyTableSession(companyId, userId, sessionId, dbPool = pool) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(sessionId))) {
    throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
  }

  const sessionRes = await dbPool.query(
    `SELECT s.id, s.table_id, s.closed_at, t.table_number
     FROM table_sessions s
     JOIN restaurant_tables t ON t.id = s.table_id
     WHERE s.id = $1 AND s.company_id = $2`,
    [sessionId, companyId]
  );
  if (sessionRes.rows.length === 0) {
    throw new TableError('Table session not found.', 'SESSION_NOT_FOUND', 404);
  }
  const session = sessionRes.rows[0];
  if (session.closed_at) {
    throw new TableError('This table session is already closed.', 'SESSION_ALREADY_CLOSED', 400);
  }

  const itemsRes = await dbPool.query(
    `SELECT COUNT(*)::int AS n FROM table_order_items WHERE session_id = $1`,
    [sessionId]
  );
  if (itemsRes.rows[0].n > 0) {
    throw new TableError(
      `Table ${session.table_number} has order items. Settle the bill to close it.`,
      'SESSION_NOT_EMPTY',
      409
    );
  }

  const upd = await dbPool.query(
    `UPDATE table_sessions
     SET status = 'CANCELLED', closed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND company_id = $2 AND closed_at IS NULL
     RETURNING id`,
    [sessionId, companyId]
  );
  if (upd.rows.length === 0) {
    throw new TableError('This table session is already closed.', 'SESSION_ALREADY_CLOSED', 400);
  }

  await recordAuditEvent({
    companyId,
    userId,
    action: 'TABLE_SESSION_RELEASED',
    entityType: 'TABLE_SESSION',
    entityId: sessionId,
    newValues: { tableNumber: session.table_number, reason: 'Released with no order items' }
  }, dbPool);

  return { sessionId, tableNumber: session.table_number, released: true };
}

/**
 * Adds a restaurant table (admin). If the number belonged to a previously removed
 * (inactive) table, that table is restored instead, preserving its order history.
 * @param {string} companyId
 * @param {string} userId
 * @param {{ tableNumber?: number|string, name?: string }} data
 */
async function createTable(companyId, userId, data = {}, dbPool = pool) {
  let tableNumber = data.tableNumber;
  if (tableNumber === undefined || tableNumber === null || tableNumber === '') {
    const maxRes = await dbPool.query(
      `SELECT COALESCE(MAX(table_number), 0)::INT AS max_no
       FROM restaurant_tables WHERE company_id = $1 AND is_active = TRUE`,
      [companyId]
    );
    tableNumber = maxRes.rows[0].max_no + 1;
  }
  tableNumber = Number(tableNumber);
  if (!Number.isInteger(tableNumber) || tableNumber < 1 || tableNumber > 9999) {
    throw new TableError('Table number must be a whole number between 1 and 9999.', 'VALIDATION_FAILED', 400);
  }

  const rawName = typeof data.name === 'string' ? data.name.trim() : '';
  if (rawName.length > 50) {
    throw new TableError('Table name must be 50 characters or fewer.', 'VALIDATION_FAILED', 400);
  }
  const name = rawName || `Table ${tableNumber}`;

  const billingGroupCount = data.billingGroupCount !== undefined && data.billingGroupCount !== null && data.billingGroupCount !== ''
    ? Number(data.billingGroupCount)
    : 1;
  if (!Number.isInteger(billingGroupCount) || billingGroupCount < 1 || billingGroupCount > 26) {
    throw new TableError('Billing groups count must be a whole number between 1 and 26.', 'VALIDATION_FAILED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const existingRes = await client.query(
      `SELECT id, is_active FROM restaurant_tables WHERE company_id = $1 AND table_number = $2 FOR UPDATE`,
      [companyId, tableNumber]
    );

    let row;
    let restored = false;
    if (existingRes.rows.length > 0) {
      const existing = existingRes.rows[0];
      if (existing.is_active) {
        throw new TableError(`Table ${tableNumber} already exists.`, 'TABLE_EXISTS', 409);
      }
      const upd = await client.query(
        `UPDATE restaurant_tables
         SET is_active = TRUE, name = $3, billing_group_count = $4, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND company_id = $2
         RETURNING id, table_number, name, capacity, billing_group_count, is_active`,
        [existing.id, companyId, name, billingGroupCount]
      );
      row = upd.rows[0];
      restored = true;
    } else {
      try {
        const ins = await client.query(
          `INSERT INTO restaurant_tables (company_id, table_number, name, billing_group_count)
           VALUES ($1, $2, $3, $4)
           RETURNING id, table_number, name, capacity, billing_group_count, is_active`,
          [companyId, tableNumber, name, billingGroupCount]
        );
        row = ins.rows[0];
      } catch (err) {
        if (err.code === '23505') {
          throw new TableError(`Table ${tableNumber} already exists.`, 'TABLE_EXISTS', 409);
        }
        throw err;
      }
    }

    const billingGroups = await syncTableBillingGroupsTx(
      client,
      companyId,
      row.id,
      row.table_number,
      row.name,
      billingGroupCount
    );

    await recordAuditEvent({
      companyId,
      userId,
      action: restored ? 'TABLE_RESTORED' : 'TABLE_CREATED',
      entityType: 'RESTAURANT_TABLE',
      entityId: row.id,
      newValues: { tableNumber: row.table_number, name: row.name, billingGroupCount }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: row.id,
      payload: {
        tableId: row.id,
        tableNumber: row.table_number,
        billingGroupCount
      }
    });

    await client.query('COMMIT');

    return {
      id: row.id,
      tableNumber: row.table_number,
      name: row.name,
      capacity: row.capacity,
      billingGroupCount: Number(row.billing_group_count || 1),
      billingGroups,
      isActive: row.is_active,
      restored
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Updates an existing restaurant table's details and configurable billing group count.
 */
async function updateTable(companyId, userId, tableId, data = {}, dbPool = pool) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(tableId))) {
    throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const tableRes = await client.query(
      `SELECT id, table_number, name, capacity, COALESCE(billing_group_count, 1)::INT AS billing_group_count, is_active
       FROM restaurant_tables
       WHERE id = $1 AND company_id = $2 AND is_active = TRUE
       FOR UPDATE`,
      [tableId, companyId]
    );

    if (tableRes.rows.length === 0) {
      throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
    }

    const existing = tableRes.rows[0];
    let nextTableNumber = existing.table_number;
    if (data.tableNumber !== undefined && data.tableNumber !== null && data.tableNumber !== '') {
      nextTableNumber = Number(data.tableNumber);
      if (!Number.isInteger(nextTableNumber) || nextTableNumber < 1 || nextTableNumber > 9999) {
        throw new TableError('Table number must be a whole number between 1 and 9999.', 'VALIDATION_FAILED', 400);
      }
      if (nextTableNumber !== existing.table_number) {
        const dupRes = await client.query(
          `SELECT id FROM restaurant_tables WHERE company_id = $1 AND table_number = $2 AND id != $3`,
          [companyId, nextTableNumber, tableId]
        );
        if (dupRes.rows.length > 0) {
          throw new TableError(`Table ${nextTableNumber} already exists.`, 'TABLE_EXISTS', 409);
        }
      }
    }

    let nextName = existing.name;
    if (data.name !== undefined) {
      const trimmed = typeof data.name === 'string' ? data.name.trim() : '';
      if (trimmed.length > 50) {
        throw new TableError('Table name must be 50 characters or fewer.', 'VALIDATION_FAILED', 400);
      }
      nextName = trimmed || `Table ${nextTableNumber}`;
    } else if (nextTableNumber !== existing.table_number && existing.name === `Table ${existing.table_number}`) {
      nextName = `Table ${nextTableNumber}`;
    }

    const nextGroupCount = data.billingGroupCount !== undefined && data.billingGroupCount !== null && data.billingGroupCount !== ''
      ? Number(data.billingGroupCount)
      : existing.billing_group_count;

    if (!Number.isInteger(nextGroupCount) || nextGroupCount < 1 || nextGroupCount > 26) {
      throw new TableError('Billing groups count must be a whole number between 1 and 26.', 'VALIDATION_FAILED', 400);
    }

    const billingGroups = await syncTableBillingGroupsTx(
      client,
      companyId,
      tableId,
      nextTableNumber,
      nextName,
      nextGroupCount
    );

    const updRes = await client.query(
      `UPDATE restaurant_tables
       SET table_number = $1, name = $2, billing_group_count = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND company_id = $5
       RETURNING id, table_number, name, capacity, billing_group_count, is_active`,
      [nextTableNumber, nextName, nextGroupCount, tableId, companyId]
    );
    const updated = updRes.rows[0];

    await recordAuditEvent({
      companyId,
      userId,
      action: 'TABLE_UPDATED',
      entityType: 'RESTAURANT_TABLE',
      entityId: tableId,
      oldValues: {
        tableNumber: existing.table_number,
        name: existing.name,
        billingGroupCount: existing.billing_group_count
      },
      newValues: {
        tableNumber: updated.table_number,
        name: updated.name,
        billingGroupCount: Number(updated.billing_group_count)
      }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: tableId,
      payload: {
        tableId,
        tableNumber: updated.table_number,
        billingGroupCount: Number(updated.billing_group_count)
      }
    });

    await client.query('COMMIT');

    return {
      id: updated.id,
      tableNumber: updated.table_number,
      name: updated.name,
      capacity: updated.capacity,
      billingGroupCount: Number(updated.billing_group_count),
      billingGroups,
      isActive: updated.is_active
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Removes a restaurant table (admin). Tables keep their order history, so removal
 * deactivates the table rather than deleting rows. Refused while a session is open.
 */
async function deleteTable(companyId, userId, tableId, dbPool = pool) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(tableId))) {
    throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
  }
  const tableRes = await dbPool.query(
    `SELECT id, table_number, name FROM restaurant_tables
     WHERE id = $1 AND company_id = $2 AND is_active = TRUE`,
    [tableId, companyId]
  );
  if (tableRes.rows.length === 0) {
    throw new TableError('Table not found.', 'TABLE_NOT_FOUND', 404);
  }
  const table = tableRes.rows[0];

  const openRes = await dbPool.query(
    `SELECT 1 FROM table_sessions WHERE table_id = $1 AND company_id = $2 AND closed_at IS NULL LIMIT 1`,
    [tableId, companyId]
  );
  if (openRes.rows.length > 0) {
    throw new TableError(
      `Table ${table.table_number} has an open order. Settle or close it before removing the table.`,
      'TABLE_IN_USE',
      409
    );
  }

  await dbPool.query(
    `UPDATE restaurant_tables SET is_active = FALSE, updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND company_id = $2`,
    [tableId, companyId]
  );

  await recordAuditEvent({
    companyId,
    userId,
    action: 'TABLE_REMOVED',
    entityType: 'RESTAURANT_TABLE',
    entityId: tableId,
    oldValues: { tableNumber: table.table_number, name: table.name }
  }, dbPool);

  return { id: tableId, tableNumber: table.table_number, removed: true };
}

/**
 * Cancels an active dine-in table order (full order or specific items).
 * Waiters may only cancel their own assigned table sessions; ADMIN / STORE_MANAGER may cancel any.
 * Dispatches a KOT_CANCELLATION print job to active KITCHEN_KOT printers for items already sent to kitchen,
 * and records an append-only audit entry in order_cancellations & audit_logs.
 */
async function cancelDineInOrder(companyId, userId, userRole, sessionId, { reason, items = null, idempotencyKey = null, prepared = false, wasted = false } = {}, dbPool = pool) {
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new TableError('Cancellation reason is required.', 'CANCELLATION_REASON_REQUIRED', 400);
  }

  if (idempotencyKey) {
    const existingKey = await dbPool.query(
      `SELECT response_body FROM idempotency_keys WHERE company_id = $1 AND key = $2 AND status = 'COMPLETED'`,
      [companyId, idempotencyKey]
    );
    if (existingKey.rows.length > 0 && existingKey.rows[0].response_body) {
      return existingKey.rows[0].response_body;
    }
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');

    const sessionRes = await client.query(
      `SELECT ts.*, rt.table_number, COALESCE(ts.group_label_snapshot, rt.name) AS table_name
       FROM table_sessions ts
       JOIN restaurant_tables rt ON rt.id = ts.table_id
       WHERE ts.id = $1 AND ts.company_id = $2
       FOR UPDATE OF ts`,
      [sessionId, companyId]
    );

    if (sessionRes.rows.length === 0) {
      throw new TableError('Table session not found.', 'TABLE_SESSION_NOT_FOUND', 404);
    }

    const session = sessionRes.rows[0];
    if (session.closed_at || ['COMPLETED', 'CANCELLED'].includes(session.status)) {
      throw new TableError('This table order is already closed or cancelled.', 'SESSION_ALREADY_CLOSED', 409);
    }

    const normRole = normalizeRole(userRole);
    if (normRole === 'WAITER' && session.waiter_id && session.waiter_id !== userId) {
      throw new TableError('Waiters can only cancel their own dine-in table orders.', 'FORBIDDEN_WAITER_CANCEL', 403);
    }

    const userRes = await client.query(`SELECT full_name, username FROM users WHERE id = $1`, [userId]);
    const userName = userRes.rows[0]?.full_name || userRes.rows[0]?.username || 'Staff';
    const userUsername = userRes.rows[0]?.username || 'staff';

    const orderItemsRes = await client.query(
      `SELECT toi.*, p.category_id, COALESCE(b.name, '8it Cafe') AS brand_name
       FROM table_order_items toi
       LEFT JOIN products p ON p.id = toi.product_id
       LEFT JOIN brands b ON b.id = p.brand_id
       WHERE toi.session_id = $1 AND toi.kot_status != 'CANCELLED' AND toi.quantity > 0
       FOR UPDATE OF toi`,
      [sessionId]
    );

    const isPartial = Array.isArray(items) && items.length > 0;
    const cancelTargets = new Map();
    if (isPartial) {
      for (const reqIt of items) {
        const itemId = reqIt.orderItemId || reqIt.itemId || reqIt.id;
        const qty = parseInt(reqIt.quantity, 10) || 0;
        if (itemId && qty > 0) cancelTargets.set(itemId, qty);
      }
      if (cancelTargets.size === 0) {
        throw new TableError('Select at least one item quantity to cancel.', 'INVALID_CANCEL_ITEMS', 400);
      }
    }

    const kitchenCancelledItems = [];
    const allCancelledSummary = [];
    let remainingActiveCount = 0;

    for (const row of orderItemsRes.rows) {
      const cancelQty = isPartial ? Math.min(row.quantity, cancelTargets.get(row.id) || 0) : row.quantity;
      if (cancelQty <= 0) {
        remainingActiveCount++;
        continue;
      }

      const newQty = row.quantity - cancelQty;
      const prevSent = row.sent_quantity || 0;
      const sentCancelled = Math.max(0, Math.min(cancelQty, prevSent - Math.max(0, newQty)));
      const newSent = Math.max(0, prevSent - sentCancelled);
      const newCancelledTotal = (row.cancelled_quantity || 0) + cancelQty;
      const nextKotStatus = newQty === 0 ? 'CANCELLED' : row.kot_status;
      // table_order_items has CHECK (quantity > 0); preserve positive quantity when marking row CANCELLED
      const storedQty = newQty > 0 ? newQty : row.quantity;
      const storedSent = newQty > 0 ? newSent : 0;

      if (newQty > 0) remainingActiveCount++;

      try {
        await client.query('SAVEPOINT sp_toi_cancel_qty');
        await client.query(
          `UPDATE table_order_items
           SET quantity = $1,
               sent_quantity = $2,
               cancelled_quantity = $3,
               kot_status = $4,
               updated_at = clock_timestamp()
           WHERE id = $5`,
          [storedQty, storedSent, newCancelledTotal, nextKotStatus, row.id]
        );
        await client.query('RELEASE SAVEPOINT sp_toi_cancel_qty');
      } catch (colErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_toi_cancel_qty').catch(() => { });
        if (colErr.code !== '42703') throw colErr;
        await client.query(
          `UPDATE table_order_items
           SET quantity = $1,
               sent_quantity = $2,
               kot_status = $3,
               updated_at = clock_timestamp()
           WHERE id = $4`,
          [storedQty, storedSent, nextKotStatus, row.id]
        );
      }

      allCancelledSummary.push({
        orderItemId: row.id,
        itemName: row.product_name_snapshot,
        brandName: row.brand_name,
        quantity: cancelQty,
        categoryId: row.category_id
      });

      await releaseOrderLineReservationTx(client, {
        companyId,
        sourceType: 'TABLE_ORDER_ITEM',
        sourceId: row.id,
        cancelledQty: cancelQty,
        totalQtyBefore: row.quantity,
        prepared: Boolean(prepared),
        wasted: Boolean(wasted),
        userId,
        reason: cleanReason
      });

      if (sentCancelled > 0 || prevSent > 0) {
        kitchenCancelledItems.push({
          itemName: row.product_name_snapshot,
          brandName: row.brand_name,
          quantity: sentCancelled > 0 ? sentCancelled : cancelQty,
          categoryId: row.category_id,
          notes: row.preparation_notes || null
        });
      }
    }

    if (isPartial && allCancelledSummary.length === 0) {
      throw new TableError('No matching active items found to cancel.', 'INVALID_CANCEL_ITEMS', 400);
    }

    const isFullCancel = !isPartial || remainingActiveCount === 0;
    const latestKotRes = await client.query(
      `SELECT id, kot_number FROM kots
       WHERE table_session_id = $1 AND company_id = $2
       ORDER BY batch_number DESC, created_at DESC LIMIT 1`,
      [sessionId, companyId]
    );
    const origKot = latestKotRes.rows[0] || null;
    const tableRef = session.table_number ? `Table ${session.table_number}` : (session.table_name || sessionId.slice(0, 8));

    const kotItemsToCancel = kitchenCancelledItems.length > 0 ? kitchenCancelledItems : allCancelledSummary;
    const cancelDispatch = await dispatchCancellationKot(client, {
      companyId,
      userId,
      userName,
      userUsername,
      userRole: normRole,
      orderType: 'DINE_IN',
      cancellationScope: isFullCancel ? 'FULL_ORDER' : 'PARTIAL_ITEMS',
      orderReference: tableRef,
      tableSessionId: sessionId,
      tableNumber: formatPrintTableNumber(session.table_name || session.table_number),
      originalKotId: origKot?.id || null,
      originalKotNumber: origKot?.kot_number || null,
      reason: cleanReason,
      cancelledItems: kotItemsToCancel
    });

    const nextStatus = isFullCancel ? 'CANCELLED' : session.status;
    if (isFullCancel) {
      await client.query(
        `UPDATE table_sessions
         SET status = 'CANCELLED',
             closed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1`,
        [sessionId]
      );
    }

    let cancelGsIds = [];
    if (isFullCancel) {
      const cancelGsRes = await client.query(
        `UPDATE qr_guest_sessions
         SET is_active = FALSE
         WHERE authorized_table_session_id = $1 AND company_id = $2
         RETURNING id`,
        [sessionId, companyId]
      );
      cancelGsIds = cancelGsRes.rows.map((r) => r.id);
      if (cancelGsIds.length > 0) {
        await client.query(
          `UPDATE qr_order_requests
           SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
           WHERE qr_guest_session_id = ANY($1::uuid[])
             AND company_id = $2
             AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')`,
          [cancelGsIds, companyId]
        );
      }
      await client.query(
        `UPDATE waiter_service_calls
         SET status = 'RESOLVED',
             resolved_at = COALESCE(resolved_at, CURRENT_TIMESTAMP),
             updated_at = CURRENT_TIMESTAMP
         WHERE company_id = $2
           AND status IN ('PENDING', 'ACKNOWLEDGED')
           AND (
             table_session_id = $1
             OR ($3::uuid[] IS NOT NULL AND cardinality($3::uuid[]) > 0 AND qr_guest_session_id = ANY($3::uuid[]))
           )`,
        [sessionId, companyId, cancelGsIds.length > 0 ? cancelGsIds : null]
      );
    }

    await client.query(
      `INSERT INTO audit_logs (id, company_id, user_id, action, entity_type, entity_id, old_values, new_values)
       VALUES ($1, $2, $3, $4, 'TABLE_SESSION', $5, $6, $7)`,
      [
        crypto.randomUUID(),
        companyId,
        userId,
        isFullCancel ? 'DINE_IN_ORDER_CANCELLED' : 'DINE_IN_ITEMS_CANCELLED',
        sessionId,
        JSON.stringify({ status: session.status, tableNumber: session.table_number }),
        JSON.stringify({
          status: nextStatus,
          reason: cleanReason,
          cancelledItems: allCancelledSummary,
          printJobId: cancelDispatch?.printJobId || null
        })
      ]
    );

    const responsePayload = {
      sessionId,
      tableId: session.table_id,
      tableNumber: session.table_number,
      status: nextStatus,
      isFullCancel,
      cancellationId: cancelDispatch?.cancellationId || null,
      printJobId: cancelDispatch?.printJobId || null,
      printJobs: cancelDispatch?.printJobs || [],
      cancelledItems: allCancelledSummary,
      message: isFullCancel
        ? `${tableRef} order cancelled${cancelDispatch?.printJobId ? ' and cancellation KOT sent to kitchen.' : '.'}`
        : `Selected items cancelled${cancelDispatch?.printJobId ? ' and cancellation KOT sent to kitchen.' : '.'}`
    };

    if (idempotencyKey) {
      const hash = crypto.createHash('sha256').update(JSON.stringify({ sessionId, reason: cleanReason, items })).digest('hex');
      await client.query(
        `INSERT INTO idempotency_keys (
           id, company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, 200, $7, 'COMPLETED', CURRENT_TIMESTAMP + INTERVAL '24 hours')
         ON CONFLICT (company_id, key) DO NOTHING`,
        [crypto.randomUUID(), companyId, userId, idempotencyKey, `/api/v1/tables/sessions/${sessionId}/cancel`, hash, JSON.stringify(responsePayload)]
      );
    }

    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: {
        tableId: session.table_id,
        billingGroupId: session.billing_group_id || null,
        sessionId,
        status: responsePayload.sessionStatus || 'CANCELLED'
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'order.updated',
      aggregateId: sessionId,
      tableSessionId: sessionId,
      payload: {
        sessionId,
        status: responsePayload.sessionStatus || 'CANCELLED',
        guestSessionIds: cancelGsIds
      }
    });

    const sessRowRes = await client.query(`SELECT * FROM table_sessions WHERE id = $1 AND company_id = $2`, [sessionId, companyId]);
    if (sessRowRes.rows.length > 0) {
      const sessItemsRes = await client.query(`SELECT * FROM table_order_items WHERE session_id = $1`, [sessionId]);
      await maybeEnqueueLocalOutboxTx(client, {
        companyId,
        aggregateType: 'TABLE_SESSION',
        aggregateId: sessionId,
        operationType: 'TABLE_SESSION_SYNC',
        payload: { session: sessRowRes.rows[0], items: sessItemsRes.rows }
      });
      await recordReplicaDeltaTx(client, {
        companyId,
        entityType: 'TABLE_SESSION',
        entityId: sessionId,
        payload: { session: sessRowRes.rows[0], items: sessItemsRes.rows }
      });
    }

    await client.query('COMMIT');
    return responsePayload;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateTableSessionCustomerName(companyId, sessionId, userId, rawCustomerName, dbPool = pool) {
  const cleanName = rawCustomerName
    ? String(rawCustomerName).replace(/[\u0000-\u001F\u007F<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) || null
    : null;

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const res = await client.query(
      `UPDATE table_sessions
       SET customer_name = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND company_id = $3 AND closed_at IS NULL
       RETURNING id, table_id, billing_group_id, customer_name`,
      [cleanName, sessionId, companyId]
    );
    if (res.rows.length === 0) {
      throw new TableError('Active table session not found.', 'SESSION_NOT_FOUND', 404);
    }
    const row = res.rows[0];
    await publishEventTx(client, {
      companyId,
      eventType: 'table.updated',
      aggregateId: row.table_id,
      tableSessionId: sessionId,
      payload: {
        tableId: row.table_id,
        sessionId,
        billingGroupId: row.billing_group_id,
        customerName: row.customer_name,
        action: 'customer_name_updated'
      }
    });
    await client.query('COMMIT');
    return {
      sessionId: row.id,
      tableId: row.table_id,
      billingGroupId: row.billing_group_id,
      customerName: row.customer_name
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  TableError,
  createTable,
  updateTable,
  deleteTable,
  releaseEmptyTableSession,
  listTables,
  getTableById,
  openTableSession,
  updateTableSessionCustomerName,
  addOrUpdateTableItems,
  removeTableItem,
  sendKotForTableSession,
  requestBillForTable,
  reopenTableOrder,
  checkoutTableSession,
  listKotsForSession,
  cancelDineInOrder
};
