/**
 * 8it Cafe Cloud POS — Phase 4 Unified Stock Reservation, Consumption & Batch Production Engine
 * Single source of truth for order-line reservations, cancellation/wastage release,
 * atomic checkout consumption, COGS snapshots, and prepared intermediate batch production.
 */

const { pool } = require('../config/database');
const {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  getDefaultStockLocation,
  recordStockMovementTx
} = require('./inventory.service');
const { resolveRecipeRequirements } = require('./recipe.service');
const { publishEventTx } = require('./realtime-events.service');

function round2(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function round4(n) {
  return Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
}

async function getEffectiveStockPolicy(client, companyId, locationId = null) {
  const loc = locationId
    ? (await client.query(
        `SELECT id, COALESCE(inventory_tracking_enabled, TRUE) AS inventory_tracking_enabled, stock_shortage_policy
         FROM stock_locations WHERE id = $1 AND company_id = $2`,
        [locationId, companyId]
      )).rows[0] || await getDefaultStockLocation(client, companyId)
    : await getDefaultStockLocation(client, companyId);

  const compRes = await client.query(
    `SELECT COALESCE(inventory_tracking_enabled, FALSE) AS inventory_tracking_enabled,
            COALESCE(stock_shortage_policy, 'WARNING_ONLY') AS stock_shortage_policy
     FROM companies WHERE id = $1`,
    [companyId]
  );
  const comp = compRes.rows[0] || { inventory_tracking_enabled: false, stock_shortage_policy: 'WARNING_ONLY' };

  const policy = loc.stock_shortage_policy || comp.stock_shortage_policy || 'WARNING_ONLY';
  const trackingEnabled = loc.inventory_tracking_enabled !== false && policy !== 'DISABLED';

  return {
    locationId: loc.id,
    companyTrackingActivated: Boolean(comp.inventory_tracking_enabled),
    trackingEnabled,
    policy
  };
}

/**
 * Synchronizes stock_reservations for an accepted order line (Waiter dine-in, QR approved, Parcel).
 * Preserves existing bound recipe_version so later recipe edits never alter accepted orders.
 */
async function syncOrderLineReservationTx(client, {
  companyId,
  locationId = null,
  sourceType,
  sourceId,
  tableSessionId = null,
  billingGroupId = null,
  productId,
  orderedQuantity,
  orderType = 'DINE_IN',
  variantName = null,
  modifierIds = [],
  userId = null,
  boundRecipeVersion = null
}) {
  const eff = await getEffectiveStockPolicy(client, companyId, locationId);
  if (!eff.trackingEnabled) {
    return { reserved: false, policy: eff.policy, warnings: [] };
  }

  const qty = Number(orderedQuantity || 0);
  if (qty <= 0) {
    return await releaseOrderLineReservationTx(client, {
      companyId,
      sourceType,
      sourceId,
      cancelledQty: 1,
      totalQtyBefore: 1,
      prepared: false,
      userId,
      reason: 'Order line quantity reduced to zero'
    });
  }

  const resolved = await resolveRecipeRequirements(client, {
    companyId,
    productId,
    quantity: qty,
    recipeVersion: boundRecipeVersion || null,
    locationId: eff.locationId,
    orderType,
    variantName,
    modifierIds
  });

  if (!resolved.hasRecipe && !resolved.isDirectMapping) {
    return { reserved: false, recipeId: null, recipeVersion: null, warnings: [] };
  }

  // Bind recipe_id / recipe_version on order line if not already bound
  if (resolved.recipeId && sourceType === 'TABLE_ORDER_ITEM') {
    await client.query(
      `UPDATE table_order_items
       SET recipe_id = COALESCE(recipe_id, $1),
           recipe_version = COALESCE(recipe_version, $2)
       WHERE id = $3 AND company_id = $4`,
      [resolved.recipeId, resolved.recipeVersion, sourceId, companyId]
    );
  }

  // Sort deterministically by inventoryItemId to prevent deadlocks
  const reqs = [...resolved.requirements].sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));
  const warnings = [];

  for (const r of reqs) {
    const existingRes = await client.query(
      `SELECT id, reserved_quantity, status
       FROM stock_reservations
       WHERE company_id = $1 AND source_type = $2 AND source_id = $3
         AND inventory_item_id = $4 AND component_role = $5
       FOR UPDATE`,
      [companyId, sourceType, sourceId, r.inventoryItemId, r.componentRole]
    );

    const prevReserved = existingRes.rows[0]?.status === 'ACTIVE'
      ? Number(existingRes.rows[0].reserved_quantity || 0)
      : 0;
    const nextReserved = round4(r.requiredBaseQuantity);
    const delta = round4(nextReserved - prevReserved);

    if (Math.abs(delta) < 0.0001 && existingRes.rows.length > 0) {
      continue;
    }

    // Lock stock_balances row
    const balRes = await client.query(
      `SELECT id, quantity_on_hand, reserved_quantity
       FROM stock_balances
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
       FOR UPDATE`,
      [companyId, r.inventoryItemId, eff.locationId]
    );

    let onHand = 0;
    let curReserved = 0;
    if (balRes.rows.length === 0) {
      await client.query(
        `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
         VALUES ($1, $2, $3, 0.0000, 0.0000, $4)`,
        [companyId, r.inventoryItemId, eff.locationId, toDecimalString(r.unitCost || 0, 4)]
      );
    } else {
      onHand = Number(balRes.rows[0].quantity_on_hand || 0);
      curReserved = Number(balRes.rows[0].reserved_quantity || 0);
    }

    const available = round4(onHand - curReserved);
    if (delta > 0 && available < delta && !r.allowNegativeStock) {
      const msg = `Insufficient available stock for ${r.name} (SKU: ${r.sku}). Required additional: ${delta} ${r.baseUomCode}, Available: ${available} ${r.baseUomCode}.`;
      if (eff.policy === 'BLOCK_ORDER') {
        throw new InventoryError(msg, 'INSUFFICIENT_STOCK', 409);
      }
      warnings.push({
        inventoryItemId: r.inventoryItemId,
        sku: r.sku,
        name: r.name,
        required: delta,
        available,
        unit: r.baseUomCode,
        message: msg
      });
    }

    const newTotalReserved = Math.max(round4(curReserved + delta), 0);
    await client.query(
      `UPDATE stock_balances
       SET reserved_quantity = $1, updated_at = clock_timestamp()
       WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
      [toDecimalString(newTotalReserved, 4), companyId, r.inventoryItemId, eff.locationId]
    );

    await client.query(
      `INSERT INTO stock_reservations (
         company_id, location_id, inventory_item_id, source_type, source_id,
         table_session_id, billing_group_id, product_id, recipe_id, recipe_version,
         component_role, reserved_quantity, unit_cost_snapshot, cost_missing, status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'ACTIVE', $15)
       ON CONFLICT (company_id, source_type, source_id, inventory_item_id, component_role)
       DO UPDATE SET reserved_quantity = EXCLUDED.reserved_quantity,
                     status = 'ACTIVE',
                     unit_cost_snapshot = EXCLUDED.unit_cost_snapshot,
                     cost_missing = EXCLUDED.cost_missing,
                     updated_at = clock_timestamp()`,
      [
        companyId, eff.locationId, r.inventoryItemId, sourceType, sourceId,
        tableSessionId, billingGroupId, productId, resolved.recipeId, resolved.recipeVersion,
        r.componentRole, toDecimalString(nextReserved, 4), toDecimalString(r.unitCost || 0, 4),
        Boolean(r.costMissing), userId
      ]
    );
  }

  await publishEventTx(client, {
    companyId,
    eventType: 'inventory.updated',
    aggregateId: productId,
    payload: { action: 'reservation_synced', sourceType, sourceId, warningsCount: warnings.length }
  });

  return {
    reserved: true,
    recipeId: resolved.recipeId,
    recipeVersion: resolved.recipeVersion,
    warnings
  };
}

/**
 * Releases or converts-to-wastage reservations when an order line is cancelled.
 */
async function releaseOrderLineReservationTx(client, {
  companyId,
  sourceType,
  sourceId,
  cancelledQty,
  totalQtyBefore,
  prepared = false,
  wasted = false,
  userId = null,
  reason = 'Order item cancelled'
}) {
  const resRows = await client.query(
    `SELECT * FROM stock_reservations
     WHERE company_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'ACTIVE'
     ORDER BY inventory_item_id ASC
     FOR UPDATE`,
    [companyId, sourceType, sourceId]
  );

  if (resRows.rows.length === 0) {
    return { released: 0, wasted: 0 };
  }

  const ratio = totalQtyBefore > 0 ? Math.min(Math.max(Number(cancelledQty) / Number(totalQtyBefore), 0), 1) : 1;
  const isFullCancel = ratio >= 0.9999;
  const recordWastage = Boolean(prepared || wasted);

  for (const r of resRows.rows) {
    const currentRes = Number(r.reserved_quantity || 0);
    const releaseQty = isFullCancel ? currentRes : round4(currentRes * ratio);
    if (releaseQty <= 0) continue;

    // Lock stock_balances
    const balRes = await client.query(
      `SELECT reserved_quantity FROM stock_balances
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
       FOR UPDATE`,
      [companyId, r.inventory_item_id, r.location_id]
    );
    if (balRes.rows.length > 0) {
      const nextBalRes = Math.max(round4(Number(balRes.rows[0].reserved_quantity || 0) - releaseQty), 0);
      await client.query(
        `UPDATE stock_balances SET reserved_quantity = $1, updated_at = clock_timestamp()
         WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
        [toDecimalString(nextBalRes, 4), companyId, r.inventory_item_id, r.location_id]
      );
    }

    const remainingRes = Math.max(round4(currentRes - releaseQty), 0);
    const nextStatus = remainingRes <= 0 ? (recordWastage ? 'WASTED' : 'RELEASED') : 'ACTIVE';

    await client.query(
      `UPDATE stock_reservations
       SET reserved_quantity = $1,
           released_quantity = released_quantity + $2,
           status = $3,
           updated_at = clock_timestamp()
       WHERE id = $4`,
      [
        toDecimalString(remainingRes, 4),
        toDecimalString(releaseQty, 4),
        nextStatus,
        r.id
      ]
    );

    if (recordWastage) {
      // Idempotency check so prepared cancellation wastage is never recorded twice for the same reservation
      const existingWaste = await client.query(
        `SELECT id FROM stock_movement_ledger
         WHERE company_id = $1 AND source_type = 'CANCEL_WASTAGE' AND source_id = $2 AND inventory_item_id = $3
         LIMIT 1`,
        [companyId, r.id, r.inventory_item_id]
      );
      if (existingWaste.rows.length === 0) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: r.inventory_item_id,
          locationId: r.location_id,
          movementType: 'WASTAGE',
          quantity: toDecimalString(-releaseQty, 4),
          unitCost: r.unit_cost_snapshot || 0,
          sourceType: 'CANCEL_WASTAGE',
          sourceId: r.id,
          sourceReference: `CAN-${sourceId.slice(0, 8).toUpperCase()}`,
          recipeId: r.recipe_id,
          recipeVersion: r.recipe_version,
          userId,
          reason: `Prepared item cancelled: ${reason}`
        });
      }
    }
  }

  await publishEventTx(client, {
    companyId,
    eventType: 'inventory.updated',
    aggregateId: sourceId,
    payload: { action: recordWastage ? 'reservation_wasted' : 'reservation_released', sourceType, sourceId }
  });

  return { released: resRows.rows.length, recordWastage };
}

/**
 * Unified atomic stock consumption & COGS snapshot engine called at invoice checkout.
 */
async function consumeOrderForInvoiceTx(client, { companyId, invoiceId, userId, locationId = null, tableSessionId = null, tableSessionIds = null }) {
  // 1. Idempotency check on immutable invoiceId
  const existingMov = await client.query(
    `SELECT id FROM stock_movement_ledger
     WHERE company_id = $1 AND source_type = 'INVOICE' AND source_id = $2
     LIMIT 1`,
    [companyId, invoiceId]
  );
  if (existingMov.rows.length > 0) {
    return { consumed: false, reason: 'ALREADY_CONSUMED' };
  }

  const eff = await getEffectiveStockPolicy(client, companyId, locationId);
  if (!eff.trackingEnabled) {
    return { consumed: false, reason: 'TRACKING_DISABLED' };
  }

  const invRes = await client.query(
    `SELECT id, invoice_number, order_type, table_session_id, payment_status,
            subtotal_gross, total_discount_amount, total_taxable_amount, grand_total
     FROM invoices
     WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  if (invRes.rows.length === 0) {
    throw new InventoryError('Invoice not found.', 'NOT_FOUND', 404);
  }
  const invoice = invRes.rows[0];

  const itemsRes = await client.query(
    `SELECT id, product_id, quantity, unit_price, line_total, taxable_value,
            item_name_snapshot, recipe_id, recipe_version
     FROM invoice_items
     WHERE invoice_id = $1 AND company_id = $2
     ORDER BY id ASC`,
    [invoiceId, companyId]
  );

  // If DINE_IN session(s) exist, load active reservations & order-item recipe bindings
  const sessionIdList = Array.isArray(tableSessionIds) && tableSessionIds.length > 0
    ? [...new Set(tableSessionIds.filter(Boolean))]
    : (tableSessionId || invoice.table_session_id ? [tableSessionId || invoice.table_session_id] : []);
  let sessionReservations = [];
  let sessionOrderItems = [];
  if (sessionIdList.length > 0) {
    const srRes = await client.query(
      `SELECT * FROM stock_reservations
       WHERE company_id = $1 AND table_session_id = ANY($2::uuid[]) AND status = 'ACTIVE'
       ORDER BY inventory_item_id ASC
       FOR UPDATE`,
      [companyId, sessionIdList]
    );
    sessionReservations = srRes.rows;

    const toiRes = await client.query(
      `SELECT id, product_id, quantity, recipe_id, recipe_version, variant_name, modifier_ids
       FROM table_order_items
       WHERE company_id = $1 AND session_id = ANY($2::uuid[]) AND kot_status != 'CANCELLED' AND quantity > 0`,
      [companyId, sessionIdList]
    );
    sessionOrderItems = toiRes.rows;
  }

  // Build map of product -> bound recipe_version from session order items if available
  const boundVersionByProduct = new Map();
  for (const toi of sessionOrderItems) {
    if (toi.recipe_version && !boundVersionByProduct.has(toi.product_id)) {
      boundVersionByProduct.set(toi.product_id, {
        recipeId: toi.recipe_id,
        recipeVersion: toi.recipe_version,
        variantName: toi.variant_name,
        modifierIds: Array.isArray(toi.modifier_ids) ? toi.modifier_ids : []
      });
    }
  }

  // Release/consume all active reservations belonging to this settled session
  const reservedDeductionsByItem = new Map();
  for (const sr of sessionReservations) {
    const qty = Number(sr.reserved_quantity || 0);
    if (qty > 0) {
      // Decrement stock_balances.reserved_quantity
      const balRes = await client.query(
        `SELECT reserved_quantity FROM stock_balances
         WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
         FOR UPDATE`,
        [companyId, sr.inventory_item_id, sr.location_id]
      );
      if (balRes.rows.length > 0) {
        const nextBalRes = Math.max(round4(Number(balRes.rows[0].reserved_quantity || 0) - qty), 0);
        await client.query(
          `UPDATE stock_balances SET reserved_quantity = $1, updated_at = clock_timestamp()
           WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
          [toDecimalString(nextBalRes, 4), companyId, sr.inventory_item_id, sr.location_id]
        );
      }

      await client.query(
        `UPDATE stock_reservations
         SET status = 'CONSUMED', consumed_quantity = reserved_quantity, reserved_quantity = 0, updated_at = clock_timestamp()
         WHERE id = $1`,
        [sr.id]
      );

      const prev = reservedDeductionsByItem.get(sr.inventory_item_id) || {
        inventoryItemId: sr.inventory_item_id,
        locationId: sr.location_id,
        quantity: 0,
        recipeId: sr.recipe_id,
        recipeVersion: sr.recipe_version,
        reason: `Sale settlement (${invoice.invoice_number})`
      };
      prev.quantity = round4(prev.quantity + qty);
      reservedDeductionsByItem.set(sr.inventory_item_id, prev);
    }
  }

  const invDiscount = Number(invoice.total_discount_amount || 0);
  const invSubtotal = Number(invoice.subtotal_gross || 0);

  // Resolve each invoice item for COGS snapshots & any unreserved deductions (e.g. Counter POS)
  const unreservedDeductionsByItem = new Map();

  for (const invItem of itemsRes.rows) {
    const soldQty = Number(invItem.quantity || 0);
    if (soldQty <= 0) continue;

    const bound = boundVersionByProduct.get(invItem.product_id);
    const useVersion = invItem.recipe_version || bound?.recipeVersion || null;

    const resolved = await resolveRecipeRequirements(client, {
      companyId,
      productId: invItem.product_id,
      quantity: soldQty,
      recipeVersion: useVersion,
      locationId: eff.locationId,
      orderType: invoice.order_type || 'COUNTER',
      variantName: bound?.variantName || null,
      modifierIds: bound?.modifierIds || []
    });

    // Save recipe binding on invoice_items only while invoice is not yet finalized
    if (resolved.recipeId && !invItem.recipe_id && !['PAID', 'PARTIALLY_PAID', 'REFUNDED'].includes(invoice.payment_status)) {
      await client.query(
        'UPDATE invoice_items SET recipe_id = $1, recipe_version = $2 WHERE id = $3',
        [resolved.recipeId, resolved.recipeVersion, invItem.id]
      );
    }

    // Persist COGS snapshot
    const grossAmt = Number(invItem.line_total || 0);
    const discountAlloc = invSubtotal > 0 ? round4((grossAmt / invSubtotal) * invDiscount) : 0;
    const netSales = round4(Number(invItem.taxable_value || grossAmt) - discountAlloc);

    await client.query(
      `INSERT INTO invoice_item_cogs_snapshots (
         company_id, invoice_id, invoice_item_id, product_id, location_id,
         recipe_id, recipe_version, quantity_sold,
         gross_amount, discount_allocated, net_sales_excl_gst,
         ingredient_cost, packaging_cost, total_cogs, cost_incomplete
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (company_id, invoice_item_id) DO NOTHING`,
      [
        companyId, invoiceId, invItem.id, invItem.product_id, eff.locationId,
        resolved.recipeId, resolved.recipeVersion, toDecimalString(soldQty, 4),
        toDecimalString(grossAmt, 4), toDecimalString(discountAlloc, 4), toDecimalString(netSales, 4),
        toDecimalString(resolved.foodCost, 4), toDecimalString(resolved.packagingCost, 4),
        toDecimalString(resolved.totalEstimatedCost, 4), Boolean(resolved.costIncomplete)
      ]
    );

    // If this invoice was NOT settled from pre-existing session reservations, queue deductions now
    if (sessionReservations.length === 0 && resolved.requirements.length > 0) {
      for (const req of resolved.requirements) {
        const prev = unreservedDeductionsByItem.get(req.inventoryItemId) || {
          inventoryItemId: req.inventoryItemId,
          locationId: eff.locationId,
          sku: req.sku,
          name: req.name,
          allowNegativeStock: Boolean(req.allowNegativeStock),
          quantity: 0,
          recipeId: resolved.recipeId,
          recipeVersion: resolved.recipeVersion,
          costMissing: req.costMissing,
          reason: `Sale of ${invItem.item_name_snapshot} (Qty: ${soldQty})`
        };
        prev.quantity = round4(prev.quantity + req.requiredBaseQuantity);
        unreservedDeductionsByItem.set(req.inventoryItemId, prev);
      }
    }
  }

  const finalDeductions = sessionReservations.length > 0
    ? Array.from(reservedDeductionsByItem.values())
    : Array.from(unreservedDeductionsByItem.values());

  // Deterministic lock order by inventoryItemId ASC
  finalDeductions.sort((a, b) => a.inventoryItemId.localeCompare(b.inventoryItemId));

  // Preflight stock check for unreserved counter sales (preserve atomic rollback on insufficient stock)
  if (sessionReservations.length === 0) {
    for (const ded of finalDeductions) {
      if (!ded.allowNegativeStock && ded.quantity > 0) {
        const balRes = await client.query(
          `SELECT COALESCE(quantity_on_hand, 0) AS on_hand
           FROM stock_balances
           WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3
           FOR UPDATE`,
          [companyId, ded.inventoryItemId, ded.locationId]
        );
        const onHand = balRes.rows.length > 0 ? Number(balRes.rows[0].on_hand) : 0;
        if (onHand < ded.quantity) {
          throw new InventoryError(
            `INSUFFICIENT_STOCK: Item "${ded.name}" (SKU: ${ded.sku}) has insufficient stock. Available: ${onHand.toFixed(2)}, Required: ${ded.quantity.toFixed(2)}.`,
            'INSUFFICIENT_STOCK',
            400
          );
        }
      }
    }
  }

  const movements = [];
  for (const ded of finalDeductions) {
    if (ded.quantity <= 0) continue;

    // For already-served dine-in orders, if stock dipped below 0 due to concurrent count/wastage,
    // allow settlement without blocking payment (Section 14) while surfacing discrepancy.
    const mov = await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: ded.inventoryItemId,
      locationId: ded.locationId,
      movementType: 'SALE',
      quantity: toDecimalString(-ded.quantity, 4),
      unitCost: 0,
      sourceType: 'INVOICE',
      sourceId: invoiceId,
      sourceReference: invoice.invoice_number,
      recipeId: ded.recipeId,
      recipeVersion: ded.recipeVersion,
      userId,
      reason: ded.reason,
      costMissing: Boolean(ded.costMissing)
    });
    movements.push(mov);
  }

  return { consumed: true, movementCount: movements.length };
}

/**
 * Records a Batch Production run: consumes raw ingredients (BATCH_PRODUCTION_OUT),
 * records any production wastage (WASTAGE), and increases prepared intermediate stock (BATCH_PRODUCTION_IN).
 */
async function recordBatchProduction(companyId, userId, payload) {
  const { recipeId, locationId, batchesCount = 1, actualUsableOutput, wastageQuantity = 0, notes } = payload || {};
  if (!recipeId || !actualUsableOutput || Number(actualUsableOutput) <= 0) {
    throw new InventoryError('recipeId and positive actualUsableOutput are required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const rRes = await client.query(
      `SELECT r.*, p.name AS product_name
       FROM product_recipes r
       JOIN products p ON r.product_id = p.id
       WHERE r.id = $1 AND r.company_id = $2`,
      [recipeId, companyId]
    );
    if (rRes.rows.length === 0) {
      throw new InventoryError('Batch recipe not found.', 'NOT_FOUND', 404);
    }
    const recipe = rRes.rows[0];
    if (!recipe.is_batch_recipe || !recipe.prepared_inventory_item_id) {
      throw new InventoryError('Recipe must be a batch recipe linked to a prepared intermediate inventory item.', 'INVALID_BATCH_RECIPE', 400);
    }

    const loc = locationId ? { id: locationId } : await getDefaultStockLocation(client, companyId);
    const batchNumber = `BCH-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    // Resolve raw components from recipe_components directly
    const compRes = await client.query(
      `SELECT rc.*, i.current_cost, i.name,
              COALESCE(sb.average_cost, i.current_cost) AS val_cost
       FROM recipe_components rc
       JOIN inventory_items i ON rc.inventory_item_id = i.id
       LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id AND sb.location_id = $2
       WHERE rc.recipe_id = $1
       ORDER BY rc.inventory_item_id ASC`,
      [recipe.id, loc.id]
    );

    const bCount = Number(batchesCount || 1);
    let totalRawCost = 0;

    for (const c of compRes.rows) {
      const factor = Number(c.conversion_factor_snapshot || 1);
      const consumeQty = round4(Number(c.quantity) * factor * bCount);
      const unitCost = Number(c.val_cost || c.current_cost || 0);
      totalRawCost += consumeQty * unitCost;

      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: c.inventory_item_id,
        locationId: loc.id,
        movementType: 'BATCH_PRODUCTION_OUT',
        quantity: toDecimalString(-consumeQty, 4),
        unitCost: toDecimalString(unitCost, 4),
        sourceType: 'BATCH_PRODUCTION',
        sourceId: recipe.id,
        sourceReference: batchNumber,
        recipeId: recipe.id,
        recipeVersion: recipe.version,
        userId,
        reason: `Batch production raw consumption (${batchNumber})`
      });
    }

    const usable = Number(actualUsableOutput);
    const unitCostProduced = usable > 0 ? (totalRawCost / usable) : 0;

    await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: recipe.prepared_inventory_item_id,
      locationId: loc.id,
      movementType: 'BATCH_PRODUCTION_IN',
      quantity: toDecimalString(usable, 4),
      unitCost: toDecimalString(unitCostProduced, 4),
      sourceType: 'BATCH_PRODUCTION_IN',
      sourceId: recipe.id,
      sourceReference: batchNumber,
      recipeId: recipe.id,
      recipeVersion: recipe.version,
      userId,
      reason: `Batch production output (${batchNumber})`
    });

    if (Number(wastageQuantity) > 0) {
      await recordStockMovementTx(client, {
        companyId,
        inventoryItemId: recipe.prepared_inventory_item_id,
        locationId: loc.id,
        movementType: 'WASTAGE',
        quantity: toDecimalString(-Number(wastageQuantity), 4),
        unitCost: toDecimalString(unitCostProduced, 4),
        sourceType: 'BATCH_WASTAGE',
        sourceId: recipe.id,
        sourceReference: batchNumber,
        userId,
        reason: `Batch production loss (${batchNumber})`
      });
    }

    const bpRes = await client.query(
      `INSERT INTO batch_productions (
         company_id, location_id, recipe_id, recipe_version, prepared_inventory_item_id,
         batch_number, planned_servings, actual_usable_output, wastage_quantity,
         total_raw_cost, unit_cost_produced, notes, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        companyId, loc.id, recipe.id, recipe.version, recipe.prepared_inventory_item_id,
        batchNumber,
        toDecimalString(Number(recipe.servings_per_batch || 1) * bCount, 4),
        toDecimalString(usable, 4),
        toDecimalString(wastageQuantity || 0, 4),
        toDecimalString(totalRawCost, 4),
        toDecimalString(unitCostProduced, 4),
        notes || null,
        userId
      ]
    );

    await client.query('COMMIT');
    return bpRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function updateStockShortagePolicy(companyId, userId, { policy, locationId = null }) {
  if (!['DISABLED', 'WARNING_ONLY', 'BLOCK_ORDER'].includes(policy)) {
    throw new InventoryError('Invalid stock shortage policy.', 'VALIDATION_ERROR', 400);
  }
  if (locationId) {
    const res = await pool.query(
      `UPDATE stock_locations SET stock_shortage_policy = $1, updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3 RETURNING id, name, stock_shortage_policy`,
      [policy, locationId, companyId]
    );
    if (res.rows.length === 0) throw new InventoryError('Outlet location not found.', 'NOT_FOUND', 404);
    return res.rows[0];
  }
  const res = await pool.query(
    `UPDATE companies SET stock_shortage_policy = $1 WHERE id = $2 RETURNING id, stock_shortage_policy`,
    [policy, companyId]
  );
  return res.rows[0];
}

module.exports = {
  getEffectiveStockPolicy,
  syncOrderLineReservationTx,
  releaseOrderLineReservationTx,
  consumeOrderForInvoiceTx,
  recordBatchProduction,
  updateStockShortagePolicy
};
