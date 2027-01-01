/**
 * 8it Cafe Cloud POS — Phase 2 Stock Operations Service
 * Suppliers, Stock Purchases & Goods Receipts, Supplier Payments,
 * Opening Stock (with UOM conversions), Physical Stock Count Approval,
 * Wastage & Adjustments, and Outlet-Specific Inventory Dashboard.
 */

const { pool } = require('../config/database');
const {
  InventoryError,
  toDecimalString,
  recordAuditEventTx,
  getDefaultStockLocation,
  resolveConversionToBaseFactor,
  recordStockMovementTx
} = require('./inventory.service');
const { maybeEnqueueLocalOutboxTx } = require('./hybrid-sync.service');

async function enqueueSupplierPurchaseOutboxTx(client, companyId, { purchaseId = null, paymentId = null } = {}) {
  let purchase = null;
  let items = [];
  if (purchaseId) {
    const pRes = await client.query(`SELECT * FROM stock_purchases WHERE id = $1 AND company_id = $2`, [purchaseId, companyId]);
    if (pRes.rows.length > 0) {
      purchase = pRes.rows[0];
      const iRes = await client.query(`SELECT * FROM stock_purchase_items WHERE purchase_id = $1 AND company_id = $2`, [purchaseId, companyId]);
      items = iRes.rows;
    }
  }
  const payments = [];
  const drawerMovements = [];
  if (paymentId) {
    const payRes = await client.query(`SELECT * FROM supplier_payments WHERE id = $1 AND company_id = $2`, [paymentId, companyId]);
    if (payRes.rows.length > 0) payments.push(payRes.rows[0]);
    const dmRes = await client.query(
      `SELECT * FROM cash_drawer_movements WHERE company_id = $1 AND source_type = 'SUPPLIER_PAYMENT' AND source_id = $2`,
      [companyId, paymentId]
    );
    drawerMovements.push(...dmRes.rows);
  }
  const aggId = purchaseId || paymentId;
  if (!aggId) return;
  await maybeEnqueueLocalOutboxTx(client, {
    companyId,
    aggregateType: 'SUPPLIER_PURCHASE',
    aggregateId: aggId,
    operationType: 'SUPPLIER_PURCHASE_SYNC',
    payload: { purchase, items, payments, drawerMovements }
  });
}

// ============================================================================
// 1. ENHANCED OPENING STOCK (CONVERSION-AWARE & DUPLICATE-SAFE)
// ============================================================================

async function initializeOpeningStock(companyId, userId, payload) {
  const {
    inventoryItemId,
    locationId,
    quantity,
    uomId,
    conversionId,
    unitCost,
    effectiveDate,
    notes
  } = payload || {};

  if (!inventoryItemId || quantity === undefined || Number(quantity) <= 0) {
    throw new InventoryError('inventoryItemId and positive quantity are required for opening stock.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    // Check if opening stock already initialized for this item & location
    const existingRes = await client.query(
      `SELECT id FROM stock_movement_ledger
       WHERE company_id = $1 AND inventory_item_id = $2 AND location_id = $3 AND movement_type = 'OPENING_STOCK'
       LIMIT 1`,
      [companyId, inventoryItemId, loc.id]
    );
    if (existingRes.rows.length > 0) {
      throw new InventoryError(
        'Opening stock has already been initialized for this ingredient at this outlet. Use Stock Adjustments for subsequent corrections.',
        'DUPLICATE_OPENING_STOCK',
        409
      );
    }

    const resolved = await resolveConversionToBaseFactor(client, companyId, inventoryItemId, uomId || null, conversionId || null);
    const inputQty = Number(quantity);
    const baseQty = inputQty * resolved.factor;
    const inputUnitCost = Number(unitCost || 0);
    const baseUnitCost = resolved.factor > 0 ? (inputUnitCost / resolved.factor) : 0;

    const mov = await recordStockMovementTx(client, {
      companyId,
      inventoryItemId,
      locationId: loc.id,
      movementType: 'OPENING_STOCK',
      quantity: toDecimalString(baseQty, 4),
      unitCost: toDecimalString(baseUnitCost, 4),
      sourceType: 'OPENING_BALANCE',
      sourceId: loc.id,
      sourceReference: `OPENING-${loc.id.slice(0, 8).toUpperCase()}`,
      userId,
      reason: 'Opening stock initialization',
      notes: notes || null,
      inputQuantity: inputQty,
      inputUomId: uomId || resolved.baseUomId,
      conversionFactorSnapshot: resolved.factor,
      conversionLabelSnapshot: resolved.label,
      effectiveDate: effectiveDate || null
    });

    if (baseUnitCost > 0) {
      await client.query(
        'UPDATE inventory_items SET current_cost = $1, updated_at = clock_timestamp() WHERE id = $2 AND company_id = $3',
        [toDecimalString(baseUnitCost, 4), inventoryItemId, companyId]
      );
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'OPENING_STOCK_INITIALIZED',
      entityType: 'INVENTORY_ITEM',
      entityId: inventoryItemId,
      newValues: {
        locationId: loc.id,
        inputQuantity: inputQty,
        baseQuantity: toDecimalString(baseQty, 4),
        baseUnitCost: toDecimalString(baseUnitCost, 4)
      }
    });

    await client.query('COMMIT');
    return mov;
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError('Opening stock has already been initialized for this ingredient.', 'DUPLICATE_OPENING_STOCK', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 2. SUPPLIER MANAGEMENT
// ============================================================================

async function listSuppliers(companyId, filters = {}) {
  const { activeOnly, search, category } = filters || {};
  const conditions = ['s.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (activeOnly === true || activeOnly === 'true') {
    conditions.push('s.is_active = TRUE');
  }
  if (category) {
    conditions.push(`s.supplier_category = $${idx++}`);
    params.push(category);
  }
  if (search) {
    conditions.push(`(s.name ILIKE $${idx} OR s.phone ILIKE $${idx} OR COALESCE(s.contact_person, '') ILIKE $${idx} OR COALESCE(s.supplier_category, '') ILIKE $${idx})`);
    params.push(`%${search}%`);
    idx++;
  }

  const res = await pool.query(
    `SELECT s.*,
            COALESCE(p_agg.total_purchased, 0.0000) AS total_purchased,
            COALESCE(p_agg.purchase_paid, 0.0000) AS purchase_paid,
            COALESCE(p_agg.purchase_outstanding, 0.0000) AS purchase_outstanding,
            COALESCE(p_agg.purchases_count, 0)::int AS purchases_count,
            COALESCE(e_agg.total_expenses, 0.0000) AS total_expenses,
            COALESCE(e_agg.expense_paid, 0.0000) AS expense_paid,
            COALESCE(e_agg.expense_outstanding, 0.0000) AS expense_outstanding,
            COALESCE(e_agg.expenses_count, 0)::int AS expenses_count,
            (COALESCE(spay_agg.supplier_paid, 0) + COALESCE(epay_agg.direct_exp_paid, 0))::numeric(14,4) AS total_paid,
            GREATEST(
              COALESCE(s.opening_balance, 0) + COALESCE(p_agg.total_purchased, 0) + COALESCE(e_agg.total_expenses, 0)
              - (COALESCE(spay_agg.supplier_paid, 0) + COALESCE(epay_agg.direct_exp_paid, 0)),
              0
            )::numeric(14,4) AS outstanding_payable,
            COALESCE(p_agg.overdue_purchases, 0) + COALESCE(e_agg.overdue_expenses, 0) AS overdue_amount,
            NULLIF(LEAST(
              COALESCE(p_agg.next_due_date, '9999-12-31'::date),
              COALESCE(e_agg.next_due_date, '9999-12-31'::date)
            ), '9999-12-31'::date) AS next_due_date,
            COALESCE(si_agg.ingredients_count, 0)::int AS supplied_ingredients_count
     FROM suppliers s
     LEFT JOIN (
       SELECT supplier_id,
              SUM(total_amount) AS total_purchased,
              SUM(paid_amount) AS purchase_paid,
              SUM(GREATEST(total_amount - paid_amount, 0)) AS purchase_outstanding,
              SUM(CASE WHEN due_date IS NOT NULL AND due_date < CURRENT_DATE AND total_amount > paid_amount THEN GREATEST(total_amount - paid_amount, 0) ELSE 0 END) AS overdue_purchases,
              MIN(CASE WHEN due_date IS NOT NULL AND total_amount > paid_amount THEN due_date ELSE NULL END) AS next_due_date,
              COUNT(*)::int AS purchases_count
       FROM stock_purchases
       WHERE company_id = $1 AND status = 'RECEIVED' AND supplier_id IS NOT NULL
       GROUP BY supplier_id
     ) p_agg ON p_agg.supplier_id = s.id
     LEFT JOIN (
       SELECT supplier_id,
              SUM(amount) AS total_expenses,
              SUM(paid_amount) AS expense_paid,
              SUM(GREATEST(amount - paid_amount, 0)) AS expense_outstanding,
              SUM(CASE WHEN due_date IS NOT NULL AND due_date < CURRENT_DATE AND amount > paid_amount THEN GREATEST(amount - paid_amount, 0) ELSE 0 END) AS overdue_expenses,
              MIN(CASE WHEN due_date IS NOT NULL AND amount > paid_amount THEN due_date ELSE NULL END) AS next_due_date,
              COUNT(*)::int AS expenses_count
       FROM expenses
       WHERE company_id = $1 AND supplier_id IS NOT NULL AND approval_status != 'REJECTED'
       GROUP BY supplier_id
     ) e_agg ON e_agg.supplier_id = s.id
     LEFT JOIN (
       SELECT supplier_id, SUM(amount) AS supplier_paid
       FROM supplier_payments
       WHERE company_id = $1
       GROUP BY supplier_id
     ) spay_agg ON spay_agg.supplier_id = s.id
     LEFT JOIN (
       SELECT e.supplier_id, SUM(ep.amount) AS direct_exp_paid
       FROM expense_payments ep
       JOIN expenses e ON ep.expense_id = e.id
       WHERE ep.company_id = $1 AND ep.status = 'POSTED' AND e.supplier_id IS NOT NULL
         AND COALESCE(ep.notes, '') NOT LIKE 'Supplier settlement (%'
       GROUP BY e.supplier_id
     ) epay_agg ON epay_agg.supplier_id = s.id
     LEFT JOIN (
       SELECT supplier_id, COUNT(*)::int AS ingredients_count
       FROM supplier_ingredients
       WHERE company_id = $1
       GROUP BY supplier_id
     ) si_agg ON si_agg.supplier_id = s.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY s.name ASC`,
    params
  );
  return res.rows;
}

async function getSupplierById(companyId, supplierId) {
  const sRes = await pool.query(
    'SELECT * FROM suppliers WHERE id = $1 AND company_id = $2',
    [supplierId, companyId]
  );
  if (sRes.rows.length === 0) {
    throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
  }

  const [ingRes, purRes, payRes] = await Promise.all([
    pool.query(
      `SELECT si.*, i.name AS ingredient_name, i.sku, u.code AS base_uom_code, pu.code AS preferred_uom_code
       FROM supplier_ingredients si
       JOIN inventory_items i ON si.inventory_item_id = i.id
       JOIN units_of_measurement u ON i.uom_id = u.id
       LEFT JOIN units_of_measurement pu ON si.preferred_uom_id = pu.id
       WHERE si.company_id = $1 AND si.supplier_id = $2
       ORDER BY i.name ASC`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT sp.*, sl.name AS location_name
       FROM stock_purchases sp
       JOIN stock_locations sl ON sp.location_id = sl.id
       WHERE sp.company_id = $1 AND sp.supplier_id = $2
       ORDER BY sp.purchase_date DESC, sp.created_at DESC
       LIMIT 50`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT sp.*, u.full_name AS recorded_by_name
       FROM supplier_payments sp
       LEFT JOIN users u ON sp.created_by = u.id
       WHERE sp.company_id = $1 AND sp.supplier_id = $2
       ORDER BY sp.payment_date DESC, sp.created_at DESC
       LIMIT 50`,
      [companyId, supplierId]
    )
  ]);

  const totalPurchased = purRes.rows
    .filter((p) => p.status === 'RECEIVED')
    .reduce((sum, p) => sum + Number(p.total_amount || 0), 0);
  const totalPaid = payRes.rows.reduce((sum, p) => sum + Number(p.amount || 0), 0);

  return {
    ...sRes.rows[0],
    total_purchased: toDecimalString(totalPurchased, 4),
    total_paid: toDecimalString(totalPaid, 4),
    outstanding_payable: toDecimalString(Math.max(totalPurchased - totalPaid, 0), 4),
    ingredients: ingRes.rows,
    purchases: purRes.rows,
    payments: payRes.rows
  };
}

async function createSupplier(companyId, userId, payload, roleCode = 'ADMIN') {
  const {
    name, code, supplierCategory, contactPerson, phone, email, address, gstin,
    goodsSupplied, paymentTerms, openingBalance = 0, openingBalanceDate = null,
    notes, isActive = true, ingredientIds
  } = payload || {};
  if (!name || !String(name).trim()) {
    throw new InventoryError('Supplier name is required.', 'VALIDATION_ERROR', 400);
  }
  const openBal = Number(openingBalance || 0);
  if (openBal < 0) {
    throw new InventoryError('Opening balance cannot be negative.', 'VALIDATION_ERROR', 400);
  }
  const normRole = String(roleCode || 'ADMIN').toUpperCase();
  if (openBal > 0 && !['ADMIN', 'STORE_MANAGER'].includes(normRole)) {
    throw new InventoryError('Only administrators or store managers can set an opening balance.', 'FORBIDDEN', 403);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const insRes = await client.query(
      `INSERT INTO suppliers (
         company_id, name, code, supplier_category, contact_person, phone, email, address, gstin,
         goods_supplied, payment_terms, opening_balance, opening_balance_date, notes, is_active, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::date, $14, $15, $16)
       RETURNING *`,
      [
        companyId,
        String(name).trim(),
        code ? String(code).trim().toUpperCase() : null,
        supplierCategory ? String(supplierCategory).trim() : null,
        contactPerson || null,
        phone || null,
        email || null,
        address || null,
        gstin || null,
        goodsSupplied || null,
        paymentTerms || null,
        toDecimalString(openBal, 4),
        openingBalanceDate || null,
        notes || null,
        Boolean(isActive),
        userId
      ]
    );
    const supplier = insRes.rows[0];

    if (Array.isArray(ingredientIds) && ingredientIds.length > 0) {
      for (const itemId of ingredientIds) {
        await client.query(
          `INSERT INTO supplier_ingredients (company_id, supplier_id, inventory_item_id)
           VALUES ($1, $2, $3)
           ON CONFLICT (company_id, supplier_id, inventory_item_id) DO NOTHING`,
          [companyId, supplier.id, itemId]
        );
      }
    }

    const { bumpOutletConfigVersionTx } = require('./hybrid-gateway.service');
    await bumpOutletConfigVersionTx(client, companyId);
    await client.query('COMMIT');
    return supplier;
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError(`Supplier "${name}" already exists.`, 'DUPLICATE_SUPPLIER', 409);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function updateSupplier(companyId, supplierId, payload, roleCode = 'ADMIN') {
  const { withConfigBumpTx } = require('./hybrid-gateway.service');
  return withConfigBumpTx(pool, companyId, async (client) => {
    const curRes = await client.query('SELECT * FROM suppliers WHERE id = $1 AND company_id = $2', [supplierId, companyId]);
    if (curRes.rows.length === 0) {
      throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
    }
    const c = curRes.rows[0];
    const normRole = String(roleCode || 'ADMIN').toUpperCase();
    if (payload.openingBalance !== undefined && Number(payload.openingBalance) !== Number(c.opening_balance || 0)) {
      if (!['ADMIN', 'STORE_MANAGER'].includes(normRole)) {
        throw new InventoryError('Only administrators or store managers can modify opening balance.', 'FORBIDDEN', 403);
      }
      if (Number(payload.openingBalance) < 0) {
        throw new InventoryError('Opening balance cannot be negative.', 'VALIDATION_ERROR', 400);
      }
    }
    const res = await client.query(
      `UPDATE suppliers
       SET name = $1, code = $2, supplier_category = $3, contact_person = $4, phone = $5, email = $6,
           address = $7, gstin = $8, goods_supplied = $9, payment_terms = $10,
           opening_balance = $11, opening_balance_date = $12::date, notes = $13,
           is_active = $14, updated_at = clock_timestamp()
       WHERE id = $15 AND company_id = $16
       RETURNING *`,
      [
        payload.name !== undefined ? String(payload.name).trim() : c.name,
        payload.code !== undefined ? (payload.code ? String(payload.code).trim().toUpperCase() : null) : c.code,
        payload.supplierCategory !== undefined ? payload.supplierCategory : c.supplier_category,
        payload.contactPerson !== undefined ? payload.contactPerson : c.contact_person,
        payload.phone !== undefined ? payload.phone : c.phone,
        payload.email !== undefined ? payload.email : c.email,
        payload.address !== undefined ? payload.address : c.address,
        payload.gstin !== undefined ? payload.gstin : c.gstin,
        payload.goodsSupplied !== undefined ? payload.goodsSupplied : c.goods_supplied,
        payload.paymentTerms !== undefined ? payload.paymentTerms : c.payment_terms,
        payload.openingBalance !== undefined ? toDecimalString(payload.openingBalance, 4) : c.opening_balance,
        payload.openingBalanceDate !== undefined ? (payload.openingBalanceDate || null) : c.opening_balance_date,
        payload.notes !== undefined ? payload.notes : c.notes,
        payload.isActive !== undefined ? Boolean(payload.isActive) : c.is_active,
        supplierId,
        companyId
      ]
    );
    return res.rows[0];
  });
}

async function linkSupplierIngredient(companyId, supplierId, payload) {
  const { inventoryItemId, preferredUomId, lastUnitCost, isPreferred } = payload || {};
  if (!inventoryItemId) {
    throw new InventoryError('inventoryItemId is required.', 'VALIDATION_ERROR', 400);
  }
  const res = await pool.query(
    `INSERT INTO supplier_ingredients (company_id, supplier_id, inventory_item_id, preferred_uom_id, last_unit_cost, is_preferred)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (company_id, supplier_id, inventory_item_id)
     DO UPDATE SET preferred_uom_id = EXCLUDED.preferred_uom_id,
                   last_unit_cost = COALESCE(EXCLUDED.last_unit_cost, supplier_ingredients.last_unit_cost),
                   is_preferred = EXCLUDED.is_preferred
     RETURNING *`,
    [
      companyId,
      supplierId,
      inventoryItemId,
      preferredUomId || null,
      lastUnitCost !== undefined && lastUnitCost !== null ? toDecimalString(lastUnitCost, 4) : null,
      Boolean(isPreferred)
    ]
  );
  return res.rows[0];
}

// ============================================================================
// 3. STOCK PURCHASES, GOODS RECEIPTS & SUPPLIER PAYMENTS
// ============================================================================

async function listStockPurchases(companyId, filters = {}) {
  const { locationId, supplierId, status, costingIncomplete } = filters || {};
  const conditions = ['sp.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (locationId) {
    conditions.push(`sp.location_id = $${idx++}`);
    params.push(locationId);
  }
  if (supplierId) {
    conditions.push(`sp.supplier_id = $${idx++}`);
    params.push(supplierId);
  }
  if (status) {
    conditions.push(`sp.status = $${idx++}`);
    params.push(status);
  }
  if (costingIncomplete === true || costingIncomplete === 'true') {
    conditions.push('sp.costing_incomplete = TRUE');
  }

  const res = await pool.query(
    `SELECT sp.*, s.name AS supplier_name, sl.name AS location_name,
            u.full_name AS created_by_name, ru.full_name AS received_by_name,
            (SELECT COUNT(*)::int FROM stock_purchase_items spi WHERE spi.purchase_id = sp.id) AS items_count
     FROM stock_purchases sp
     LEFT JOIN suppliers s ON sp.supplier_id = s.id
     JOIN stock_locations sl ON sp.location_id = sl.id
     LEFT JOIN users u ON sp.created_by = u.id
     LEFT JOIN users ru ON sp.received_by = ru.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY sp.purchase_date DESC, sp.created_at DESC
     LIMIT 100`,
    params
  );
  return res.rows;
}

async function getStockPurchaseById(companyId, purchaseId) {
  const pRes = await pool.query(
    `SELECT sp.*, s.name AS supplier_name, sl.name AS location_name
     FROM stock_purchases sp
     LEFT JOIN suppliers s ON sp.supplier_id = s.id
     JOIN stock_locations sl ON sp.location_id = sl.id
     WHERE sp.id = $1 AND sp.company_id = $2`,
    [purchaseId, companyId]
  );
  if (pRes.rows.length === 0) {
    throw new InventoryError('Stock purchase not found.', 'NOT_FOUND', 404);
  }

  const itemsRes = await pool.query(
    `SELECT spi.*, i.name AS ingredient_name, i.sku,
            bu.code AS base_uom_code, iu.code AS input_uom_code,
            c.label AS conversion_label
     FROM stock_purchase_items spi
     JOIN inventory_items i ON spi.inventory_item_id = i.id
     JOIN units_of_measurement bu ON i.uom_id = bu.id
     LEFT JOIN units_of_measurement iu ON spi.input_uom_id = iu.id
     LEFT JOIN ingredient_unit_conversions c ON spi.conversion_id = c.id
     WHERE spi.purchase_id = $1 AND spi.company_id = $2
     ORDER BY spi.created_at ASC`,
    [purchaseId, companyId]
  );

  return { ...pRes.rows[0], items: itemsRes.rows };
}

async function applyPurchaseReceiptMovementsTx(client, { companyId, userId, purchase, lineRows }) {
  for (const line of lineRows) {
    await recordStockMovementTx(client, {
      companyId,
      inventoryItemId: line.inventory_item_id,
      locationId: purchase.location_id,
      movementType: 'PURCHASE_RECEIPT',
      quantity: toDecimalString(line.base_quantity, 4),
      unitCost: line.cost_missing ? 0 : toDecimalString(line.base_unit_cost || 0, 4),
      sourceType: 'STOCK_PURCHASE',
      sourceId: purchase.id,
      sourceReference: purchase.invoice_reference || purchase.purchase_number,
      userId,
      reason: `Goods received (${purchase.purchase_number})`,
      notes: line.notes || purchase.notes || null,
      inputQuantity: line.input_quantity,
      inputUomId: line.input_uom_id,
      conversionFactorSnapshot: line.conversion_factor_snapshot,
      conversionLabelSnapshot: line.conversion_label_snapshot || null,
      effectiveDate: purchase.purchase_date,
      expiryDate: line.expiry_date || null,
      batchNumber: line.batch_number || null,
      costMissing: Boolean(line.cost_missing)
    });

    if (!line.cost_missing && line.base_unit_cost !== null && Number(line.base_unit_cost) > 0) {
      await client.query(
        'UPDATE inventory_items SET current_cost = $1, updated_at = clock_timestamp() WHERE id = $2 AND company_id = $3',
        [toDecimalString(line.base_unit_cost, 4), line.inventory_item_id, companyId]
      );
      if (purchase.supplier_id) {
        await client.query(
          `INSERT INTO supplier_ingredients (company_id, supplier_id, inventory_item_id, preferred_uom_id, last_unit_cost)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (company_id, supplier_id, inventory_item_id)
           DO UPDATE SET last_unit_cost = EXCLUDED.last_unit_cost`,
          [companyId, purchase.supplier_id, line.inventory_item_id, line.input_uom_id, toDecimalString(line.unit_cost || 0, 4)]
        );
      }
    }
  }
}

async function createStockPurchase(companyId, userId, roleCode, payload) {
  const {
    locationId,
    supplierId,
    invoiceReference,
    purchaseDate,
    status = 'RECEIVED',
    paymentStatus = 'UNPAID',
    paymentMethod,
    paymentSource = null,
    shiftId = null,
    dueDate = null,
    discountAmount = 0,
    taxAmount = 0,
    paidAmount = 0,
    notes,
    items
  } = payload || {};

  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('At least one ingredient line is required.', 'VALIDATION_ERROR', 400);
  }
  if (!['ORDERED', 'RECEIVED'].includes(status)) {
    throw new InventoryError('Status must be ORDERED or RECEIVED.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const purchaseNumber = `PO-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

    let subtotal = 0;
    let anyCostMissing = false;
    const preparedLines = [];

    for (const line of items) {
      if (!line.inventoryItemId || !line.quantity || Number(line.quantity) <= 0) {
        throw new InventoryError('Each line requires inventoryItemId and positive quantity.', 'VALIDATION_ERROR', 400);
      }

      const resolved = await resolveConversionToBaseFactor(
        client,
        companyId,
        line.inventoryItemId,
        line.uomId || null,
        line.conversionId || null
      );

      const inputQty = Number(line.quantity);
      const baseQty = inputQty * resolved.factor;

      const hasCost = line.unitCost !== undefined && line.unitCost !== null && line.unitCost !== '';
      const costMissing = !hasCost;
      if (costMissing) anyCostMissing = true;

      const unitCost = hasCost ? Number(line.unitCost) : null;
      if (hasCost && unitCost < 0) {
        throw new InventoryError('Unit cost cannot be negative.', 'VALIDATION_ERROR', 400);
      }

      const baseUnitCost = hasCost ? (unitCost / resolved.factor) : null;
      const lineTotal = hasCost ? (inputQty * unitCost) : 0;
      subtotal += lineTotal;

      preparedLines.push({
        inventory_item_id: line.inventoryItemId,
        input_quantity: inputQty,
        input_uom_id: line.uomId || resolved.baseUomId,
        conversion_id: resolved.conversionId,
        conversion_factor_snapshot: resolved.factor,
        conversion_label_snapshot: resolved.label,
        base_quantity: baseQty,
        unit_cost: unitCost,
        base_unit_cost: baseUnitCost,
        total_cost: lineTotal,
        cost_missing: costMissing,
        expiry_date: line.expiryDate || null,
        batch_number: line.batchNumber || null,
        notes: line.notes || null
      });
    }

    const totalAmount = Math.max(subtotal - Number(discountAmount || 0) + Number(taxAmount || 0), 0);
    const normPayStatus = String(paymentStatus || 'UNPAID').toUpperCase();
    let effectivePaid = 0;
    if (normPayStatus === 'PAID') {
      effectivePaid = totalAmount;
    } else if (normPayStatus === 'PARTIAL') {
      effectivePaid = Math.min(Math.max(Number(paidAmount || 0), 0), totalAmount);
    }
    const finalPaymentStatus =
      effectivePaid >= totalAmount && totalAmount > 0
        ? 'PAID'
        : effectivePaid > 0
          ? 'PARTIAL'
          : 'UNPAID';

    const normPaySource = effectivePaid > 0 && paymentSource ? String(paymentSource).toUpperCase() : null;
    let resolvedShiftId = shiftId || null;
    if (effectivePaid > 0 && normPaySource === 'POS_CASH_DRAWER') {
      const shRes = resolvedShiftId
        ? await client.query(`SELECT id, status FROM cashier_shifts WHERE id = $1 AND company_id = $2 FOR UPDATE`, [resolvedShiftId, companyId])
        : await client.query(`SELECT id, status FROM cashier_shifts WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, [companyId, userId]);
      if (shRes.rows.length === 0 || shRes.rows[0].status !== 'OPEN') {
        throw new InventoryError('An open cashier shift is required when paying for a purchase from the POS cash drawer.', 'SHIFT_REQUIRED', 409);
      }
      resolvedShiftId = shRes.rows[0].id;
    }

    const receivedAt = status === 'RECEIVED' ? new Date() : null;
    const receivedBy = status === 'RECEIVED' ? userId : null;

    const pRes = await client.query(
      `INSERT INTO stock_purchases (
         company_id, location_id, supplier_id, purchase_number, invoice_reference,
         purchase_date, due_date, received_date, status, payment_status, payment_method, payment_source,
         subtotal, discount_amount, tax_amount, total_amount, paid_amount,
         costing_incomplete, notes, created_by, received_by
       ) VALUES (
         $1, $2, $3, $4, $5,
         COALESCE($6::date, CURRENT_DATE), $7::date,
         $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17,
         $18, $19, $20, $21
       ) RETURNING *`,
      [
        companyId, loc.id, supplierId || null, purchaseNumber,
        invoiceReference ? String(invoiceReference).trim() : null,
        purchaseDate || null, dueDate || null, receivedAt, status, finalPaymentStatus,
        effectivePaid > 0 ? (paymentMethod || 'CASH') : null,
        normPaySource,
        toDecimalString(subtotal, 4),
        toDecimalString(discountAmount || 0, 4),
        toDecimalString(taxAmount || 0, 4),
        toDecimalString(totalAmount, 4),
        toDecimalString(effectivePaid, 4),
        anyCostMissing,
        notes || null,
        userId,
        receivedBy
      ]
    );
    const purchase = pRes.rows[0];

    const insertedLines = [];
    for (const pl of preparedLines) {
      const lRes = await client.query(
        `INSERT INTO stock_purchase_items (
           company_id, purchase_id, inventory_item_id, input_quantity, input_uom_id,
           conversion_id, conversion_factor_snapshot, base_quantity,
           unit_cost, base_unit_cost, total_cost, cost_missing,
           expiry_date, batch_number, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::date, $14, $15)
         RETURNING *`,
        [
          companyId, purchase.id, pl.inventory_item_id,
          toDecimalString(pl.input_quantity, 4), pl.input_uom_id,
          pl.conversion_id, toDecimalString(pl.conversion_factor_snapshot, 6),
          toDecimalString(pl.base_quantity, 4),
          pl.unit_cost !== null ? toDecimalString(pl.unit_cost, 4) : null,
          pl.base_unit_cost !== null ? toDecimalString(pl.base_unit_cost, 4) : null,
          toDecimalString(pl.total_cost, 4),
          pl.cost_missing,
          pl.expiry_date, pl.batch_number, pl.notes
        ]
      );
      insertedLines.push({ ...lRes.rows[0], conversion_label_snapshot: pl.conversion_label_snapshot });
    }

    if (status === 'RECEIVED') {
      await applyPurchaseReceiptMovementsTx(client, { companyId, userId, purchase, lineRows: insertedLines });
    }

    let initialPaymentId = null;
    if (effectivePaid > 0 && supplierId) {
      const initPayRes = await client.query(
        `INSERT INTO supplier_payments (
           company_id, supplier_id, purchase_id, payment_date, amount, payment_method, payment_source, reference_number, notes, created_by
         ) VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          companyId,
          supplierId,
          purchase.id,
          purchaseDate || null,
          toDecimalString(effectivePaid, 4),
          paymentMethod || 'CASH',
          normPaySource,
          invoiceReference ? String(invoiceReference).trim() : purchaseNumber,
          notes || `Initial payment for ${purchaseNumber}`,
          userId
        ]
      );
      initialPaymentId = initPayRes.rows[0].id;
    }

    if (effectivePaid > 0 && normPaySource === 'POS_CASH_DRAWER' && resolvedShiftId) {
      await client.query(
        `INSERT INTO cash_drawer_movements (
           company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
         ) VALUES ($1, $2, 'SUPPLIER_OUTFLOW', $3, 'SUPPLIER_PAYMENT', $4, $5, $6, $7)`,
        [
          companyId,
          resolvedShiftId,
          Number(effectivePaid).toFixed(2),
          initialPaymentId || purchase.id,
          invoiceReference ? String(invoiceReference).trim() : purchaseNumber,
          notes || `Stock purchase ${purchaseNumber} from drawer`,
          userId
        ]
      );
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: status === 'RECEIVED' ? 'STOCK_PURCHASE_RECEIVED' : 'STOCK_PURCHASE_ORDERED',
      entityType: 'STOCK_PURCHASE',
      entityId: purchase.id,
      newValues: { purchaseNumber, status, costingIncomplete: anyCostMissing, totalAmount: purchase.total_amount, paidAmount: purchase.paid_amount }
    });

    await enqueueSupplierPurchaseOutboxTx(client, companyId, { purchaseId: purchase.id, paymentId: initialPaymentId });

    await client.query('COMMIT');
    return { ...purchase, items: insertedLines };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      throw new InventoryError(
        `Duplicate stock receipt: invoice reference "${invoiceReference}" already recorded for this supplier.`,
        'DUPLICATE_RECEIPT',
        409
      );
    }
    throw err;
  } finally {
    client.release();
  }
}

async function receivePurchaseOrder(companyId, userId, purchaseId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM stock_purchases WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [purchaseId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new InventoryError('Stock purchase not found.', 'NOT_FOUND', 404);
    }
    const purchase = pRes.rows[0];
    if (purchase.status === 'RECEIVED') {
      throw new InventoryError('Goods for this purchase have already been received.', 'ALREADY_RECEIVED', 409);
    }
    if (purchase.status === 'CANCELLED') {
      throw new InventoryError('Cannot receive a cancelled purchase order.', 'INVALID_STATUS', 400);
    }

    const linesRes = await client.query(
      `SELECT spi.*, c.label AS conversion_label_snapshot
       FROM stock_purchase_items spi
       LEFT JOIN ingredient_unit_conversions c ON spi.conversion_id = c.id
       WHERE spi.purchase_id = $1 AND spi.company_id = $2`,
      [purchaseId, companyId]
    );

    const upRes = await client.query(
      `UPDATE stock_purchases
       SET status = 'RECEIVED', received_date = clock_timestamp(), received_by = $1, updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3
       RETURNING *`,
      [userId, purchaseId, companyId]
    );

    await applyPurchaseReceiptMovementsTx(client, {
      companyId,
      userId,
      purchase: upRes.rows[0],
      lineRows: linesRes.rows
    });

    await enqueueSupplierPurchaseOutboxTx(client, companyId, { purchaseId });

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function completePurchaseCosting(companyId, userId, purchaseId, items) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new InventoryError('items array with unitCost values is required.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const pRes = await client.query(
      'SELECT * FROM stock_purchases WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [purchaseId, companyId]
    );
    if (pRes.rows.length === 0) {
      throw new InventoryError('Stock purchase not found.', 'NOT_FOUND', 404);
    }
    const purchase = pRes.rows[0];

    for (const entry of items) {
      if (!entry.purchaseItemId || entry.unitCost === undefined || Number(entry.unitCost) < 0) {
        throw new InventoryError('Valid purchaseItemId and non-negative unitCost required.', 'VALIDATION_ERROR', 400);
      }
      const lineRes = await client.query(
        'SELECT * FROM stock_purchase_items WHERE id = $1 AND purchase_id = $2 AND company_id = $3 FOR UPDATE',
        [entry.purchaseItemId, purchaseId, companyId]
      );
      if (lineRes.rows.length === 0) continue;
      const line = lineRes.rows[0];
      const unitCost = Number(entry.unitCost);
      const factor = Number(line.conversion_factor_snapshot || 1);
      const baseUnitCost = unitCost / factor;
      const lineTotal = Number(line.input_quantity) * unitCost;

      await client.query(
        `UPDATE stock_purchase_items
         SET unit_cost = $1, base_unit_cost = $2, total_cost = $3, cost_missing = FALSE
         WHERE id = $4`,
        [toDecimalString(unitCost, 4), toDecimalString(baseUnitCost, 4), toDecimalString(lineTotal, 4), line.id]
      );

      if (baseUnitCost > 0) {
        await client.query(
          'UPDATE inventory_items SET current_cost = $1, updated_at = clock_timestamp() WHERE id = $2 AND company_id = $3',
          [toDecimalString(baseUnitCost, 4), line.inventory_item_id, companyId]
        );
        await client.query(
          `UPDATE stock_balances
           SET average_cost = CASE WHEN average_cost <= 0 THEN $1 ELSE average_cost END,
               updated_at = clock_timestamp()
           WHERE company_id = $2 AND inventory_item_id = $3 AND location_id = $4`,
          [toDecimalString(baseUnitCost, 4), companyId, line.inventory_item_id, purchase.location_id]
        );
      }
    }

    const aggRes = await client.query(
      `SELECT COALESCE(SUM(total_cost), 0) AS subtotal,
              BOOL_OR(cost_missing) AS still_missing
       FROM stock_purchase_items
       WHERE purchase_id = $1`,
      [purchaseId]
    );
    const subtotal = Number(aggRes.rows[0].subtotal || 0);
    const stillMissing = Boolean(aggRes.rows[0].still_missing);
    const totalAmount = Math.max(subtotal - Number(purchase.discount_amount || 0) + Number(purchase.tax_amount || 0), 0);

    const upRes = await client.query(
      `UPDATE stock_purchases
       SET subtotal = $1, total_amount = $2, costing_incomplete = $3, updated_at = clock_timestamp()
       WHERE id = $4
       RETURNING *`,
      [toDecimalString(subtotal, 4), toDecimalString(totalAmount, 4), stillMissing, purchaseId]
    );

    await enqueueSupplierPurchaseOutboxTx(client, companyId, { purchaseId });

    await client.query('COMMIT');
    return upRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function recordSupplierPayment(companyId, userId, supplierId, payload) {
  const { purchaseId = null, expenseId = null, paymentDate, amount, paymentMethod = 'CASH', paymentSource = null, shiftId = null, referenceNumber, notes } = payload || {};
  const payAmount = Number(amount || 0);
  if (!payAmount || payAmount <= 0) {
    throw new InventoryError('Positive payment amount is required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const supRes = await client.query(
      'SELECT id, name, opening_balance FROM suppliers WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [supplierId, companyId]
    );
    if (supRes.rows.length === 0) {
      throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
    }
    const sup = supRes.rows[0];

    // Lock open shift if paying from POS_CASH_DRAWER
    const normPaySource = paymentSource ? String(paymentSource).toUpperCase() : null;
    let resolvedShiftId = shiftId || null;
    if (normPaySource === 'POS_CASH_DRAWER') {
      const shRes = resolvedShiftId
        ? await client.query(`SELECT id, status FROM cashier_shifts WHERE id = $1 AND company_id = $2 FOR UPDATE`, [resolvedShiftId, companyId])
        : await client.query(`SELECT id, status FROM cashier_shifts WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN' ORDER BY opened_at DESC LIMIT 1 FOR UPDATE`, [companyId, userId]);
      if (shRes.rows.length === 0 || shRes.rows[0].status !== 'OPEN') {
        throw new InventoryError('An open cashier shift is required when paying a supplier from the POS cash drawer.', 'SHIFT_REQUIRED', 409);
      }
      resolvedShiftId = shRes.rows[0].id;
    }

    // Load unpaid purchases & unpaid expenses for overpayment check and FIFO allocation
    const unpaidPurRes = await client.query(
      `SELECT id, total_amount, paid_amount, purchase_date, created_at
       FROM stock_purchases
       WHERE company_id = $1 AND supplier_id = $2 AND status = 'RECEIVED' AND total_amount > paid_amount
       ORDER BY purchase_date ASC, created_at ASC
       FOR UPDATE`,
      [companyId, supplierId]
    );
    const unpaidExpRes = await client.query(
      `SELECT id, amount, paid_amount, incurred_date, created_at
       FROM expenses
       WHERE company_id = $1 AND supplier_id = $2 AND approval_status != 'REJECTED' AND amount > paid_amount
       ORDER BY incurred_date ASC, created_at ASC
       FOR UPDATE`,
      [companyId, supplierId]
    );
    const billedPurRes = await client.query(
      `SELECT COALESCE(SUM(total_amount), 0) AS total_pur
       FROM stock_purchases
       WHERE company_id = $1 AND supplier_id = $2 AND status = 'RECEIVED'`,
      [companyId, supplierId]
    );
    const billedExpRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS total_exp
       FROM expenses
       WHERE company_id = $1 AND supplier_id = $2 AND approval_status != 'REJECTED'`,
      [companyId, supplierId]
    );
    const spaySumRes = await client.query(
      `SELECT COALESCE(SUM(amount), 0) AS spay
       FROM supplier_payments
       WHERE company_id = $1 AND supplier_id = $2`,
      [companyId, supplierId]
    );
    const epaySumRes = await client.query(
      `SELECT COALESCE(SUM(ep.amount), 0) AS epay
       FROM expense_payments ep
       JOIN expenses e ON ep.expense_id = e.id
       WHERE ep.company_id = $1 AND e.supplier_id = $2 AND ep.status = 'POSTED'
         AND COALESCE(ep.notes, '') NOT LIKE 'Supplier settlement (%'`,
      [companyId, supplierId]
    );

    const openBal = Number(sup.opening_balance || 0);
    const totalBilled = openBal + Number(billedPurRes.rows[0]?.total_pur || 0) + Number(billedExpRes.rows[0]?.total_exp || 0);
    const totalPaidSoFar = Number(spaySumRes.rows[0]?.spay || 0) + Number(epaySumRes.rows[0]?.epay || 0);
    const totalSupplierOutstanding = Math.max(0, totalBilled - totalPaidSoFar);

    if (purchaseId) {
      const targetP = unpaidPurRes.rows.find((r) => r.id === purchaseId);
      const targetOut = targetP ? Math.max(0, Number(targetP.total_amount) - Number(targetP.paid_amount)) : 0;
      if (payAmount > targetOut + 0.01) {
        throw new InventoryError(`Payment ₹${payAmount.toFixed(2)} exceeds purchase outstanding ₹${targetOut.toFixed(2)}.`, 'OVERPAYMENT_NOT_ALLOWED', 400);
      }
    } else if (expenseId) {
      const targetE = unpaidExpRes.rows.find((r) => r.id === expenseId);
      const targetOut = targetE ? Math.max(0, Number(targetE.amount) - Number(targetE.paid_amount)) : 0;
      if (payAmount > targetOut + 0.01) {
        throw new InventoryError(`Payment ₹${payAmount.toFixed(2)} exceeds expense outstanding ₹${targetOut.toFixed(2)}.`, 'OVERPAYMENT_NOT_ALLOWED', 400);
      }
    } else if (payAmount > totalSupplierOutstanding + 0.01) {
      throw new InventoryError(`Payment ₹${payAmount.toFixed(2)} exceeds supplier outstanding ₹${totalSupplierOutstanding.toFixed(2)}.`, 'OVERPAYMENT_NOT_ALLOWED', 400);
    }

    const payRes = await client.query(
      `INSERT INTO supplier_payments (
         company_id, supplier_id, purchase_id, expense_id, payment_date, amount, payment_method, payment_source, reference_number, notes, created_by
       ) VALUES ($1, $2, $3, $4, COALESCE($5::date, CURRENT_DATE), $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [companyId, supplierId, purchaseId || null, expenseId || null, paymentDate || null, toDecimalString(payAmount, 4), paymentMethod, normPaySource, referenceNumber || null, notes || null, userId]
    );

    if (normPaySource === 'POS_CASH_DRAWER' && resolvedShiftId) {
      await client.query(
        `INSERT INTO cash_drawer_movements (
           company_id, shift_id, movement_type, amount, source_type, source_id, reference_number, notes, recorded_by
         ) VALUES ($1, $2, 'SUPPLIER_OUTFLOW', $3, 'SUPPLIER_PAYMENT', $4, $5, $6, $7)`,
        [companyId, resolvedShiftId, payAmount.toFixed(2), payRes.rows[0].id, referenceNumber || null, notes || `Supplier payment to ${sup.name}`, userId]
      );
    }

    // Apply payment to explicit target or FIFO across purchases then credit expenses
    let remaining = payAmount;
    const applyToPurchase = async (pRow, alloc) => {
      const newPaid = Number(pRow.paid_amount || 0) + alloc;
      const total = Number(pRow.total_amount || 0);
      const nextStatus = newPaid >= total - 0.005 && total > 0 ? 'PAID' : (newPaid > 0 ? 'PARTIAL' : 'UNPAID');
      await client.query(
        'UPDATE stock_purchases SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp() WHERE id = $3',
        [toDecimalString(newPaid, 4), nextStatus, pRow.id]
      );
    };
    const applyToExpense = async (eRow, alloc) => {
      const newPaid = Number(eRow.paid_amount || 0) + alloc;
      const total = Number(eRow.amount || 0);
      const nextStatus = newPaid >= total - 0.005 && total > 0 ? 'PAID' : (newPaid > 0 ? 'PARTIALLY_PAID' : 'UNPAID');
      await client.query(
        'UPDATE expenses SET paid_amount = $1, payment_status = $2, updated_at = clock_timestamp() WHERE id = $3',
        [newPaid.toFixed(2), nextStatus, eRow.id]
      );
      await client.query(
        `INSERT INTO expense_payments (
           company_id, expense_id, amount, payment_date, payment_method, payment_source, shift_id, reference_number, notes, status, paid_by
         ) VALUES ($1, $2, $3, COALESCE($4::date, CURRENT_DATE), $5, $6, $7, $8, $9, 'POSTED', $10)`,
        [companyId, eRow.id, alloc.toFixed(2), paymentDate || null, paymentMethod, normPaySource || 'BUSINESS_BANK', resolvedShiftId, referenceNumber || null, notes || `Supplier settlement (${sup.name})`, userId]
      );
    };

    if (purchaseId) {
      const targetP = unpaidPurRes.rows.find((r) => r.id === purchaseId);
      if (targetP) await applyToPurchase(targetP, payAmount);
    } else if (expenseId) {
      const targetE = unpaidExpRes.rows.find((r) => r.id === expenseId);
      if (targetE) await applyToExpense(targetE, payAmount);
    } else {
      const obligations = [
        ...unpaidPurRes.rows.map((p) => ({ kind: 'PURCHASE', date: new Date(p.purchase_date || p.created_at).getTime(), row: p, rem: Math.max(0, Number(p.total_amount) - Number(p.paid_amount)) })),
        ...unpaidExpRes.rows.map((e) => ({ kind: 'EXPENSE', date: new Date(e.incurred_date || e.created_at).getTime(), row: e, rem: Math.max(0, Number(e.amount) - Number(e.paid_amount)) }))
      ].sort((a, b) => a.date - b.date);

      for (const ob of obligations) {
        if (remaining <= 0.005) break;
        const alloc = Math.min(remaining, ob.rem);
        if (alloc <= 0) continue;
        if (ob.kind === 'PURCHASE') {
          await applyToPurchase(ob.row, alloc);
        } else {
          await applyToExpense(ob.row, alloc);
        }
        remaining = Math.max(0, remaining - alloc);
      }
    }

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'SUPPLIER_PAYMENT_RECORDED',
      entityType: 'SUPPLIER_PAYMENT',
      entityId: payRes.rows[0].id,
      newValues: { supplierId, purchaseId: purchaseId || null, expenseId: expenseId || null, amount: toDecimalString(payAmount, 4), paymentMethod }
    });

    await enqueueSupplierPurchaseOutboxTx(client, companyId, { purchaseId: purchaseId || null, paymentId: payRes.rows[0].id });

    await client.query('COMMIT');
    return payRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getSupplierOverviewAndPayables(companyId, filters = {}) {
  const { supplierId = null, paymentStatus = null, startDate = null, endDate = null } = filters || {};
  const suppliers = await listSuppliers(companyId, filters);

  const purConds = [`sp.company_id = $1`, `sp.status = 'RECEIVED'`];
  const purParams = [companyId];
  let pIdx = 2;
  if (supplierId) { purConds.push(`sp.supplier_id = $${pIdx++}`); purParams.push(supplierId); }
  if (paymentStatus) { purConds.push(`sp.payment_status = $${pIdx++}`); purParams.push(paymentStatus); }
  if (startDate) { purConds.push(`sp.purchase_date >= $${pIdx++}::date`); purParams.push(startDate); }
  if (endDate) { purConds.push(`sp.purchase_date <= $${pIdx++}::date`); purParams.push(endDate); }

  const expConds = [`e.company_id = $1`, `e.supplier_id IS NOT NULL`, `e.approval_status != 'REJECTED'`];
  const expParams = [companyId];
  let eIdx = 2;
  if (supplierId) { expConds.push(`e.supplier_id = $${eIdx++}`); expParams.push(supplierId); }
  if (paymentStatus) {
    const mapped = paymentStatus === 'PARTIAL' ? 'PARTIALLY_PAID' : paymentStatus;
    expConds.push(`e.payment_status = $${eIdx++}`);
    expParams.push(mapped);
  }
  if (startDate) { expConds.push(`e.incurred_date >= $${eIdx++}::date`); expParams.push(startDate); }
  if (endDate) { expConds.push(`e.incurred_date <= $${eIdx++}::date`); expParams.push(endDate); }

  const [purRes, expRes, payRes] = await Promise.all([
    pool.query(
      `SELECT sp.*, s.name AS supplier_name
       FROM stock_purchases sp
       LEFT JOIN suppliers s ON sp.supplier_id = s.id
       WHERE ${purConds.join(' AND ')}
       ORDER BY sp.purchase_date DESC, sp.created_at DESC
       LIMIT 150`,
      purParams
    ),
    pool.query(
      `SELECT e.*, s.name AS supplier_name
       FROM expenses e
       JOIN suppliers s ON e.supplier_id = s.id
       WHERE ${expConds.join(' AND ')}
       ORDER BY e.incurred_date DESC, e.created_at DESC
       LIMIT 150`,
      expParams
    ),
    pool.query(
      `SELECT sp.*, s.name AS supplier_name, u.full_name AS recorded_by_name
       FROM supplier_payments sp
       JOIN suppliers s ON sp.supplier_id = s.id
       LEFT JOIN users u ON sp.created_by = u.id
       WHERE sp.company_id = $1 ${supplierId ? 'AND sp.supplier_id = $2' : ''}
       ORDER BY sp.payment_date DESC, sp.created_at DESC
       LIMIT 150`,
      supplierId ? [companyId, supplierId] : [companyId]
    )
  ]);

  const activeSuppliers = suppliers.filter((s) => s.is_active);
  const totalPurchases = suppliers.reduce((sum, s) => sum + Number(s.total_purchased || 0), 0);
  const totalExpenses = suppliers.reduce((sum, s) => sum + Number(s.total_expenses || 0), 0);
  const totalPaid = suppliers.reduce((sum, s) => sum + Number(s.total_paid || 0), 0);
  const totalOutstanding = suppliers.reduce((sum, s) => sum + Number(s.outstanding_payable || 0), 0);
  const overdueAmount = suppliers.reduce((sum, s) => sum + Number(s.overdue_amount || 0), 0);
  const upcomingDues = suppliers
    .filter((s) => s.next_due_date && Number(s.outstanding_payable || 0) > 0)
    .sort((a, b) => new Date(a.next_due_date) - new Date(b.next_due_date))
    .slice(0, 10);

  const payables = [
    ...purRes.rows
      .filter((p) => Number(p.total_amount || 0) - Number(p.paid_amount || 0) > 0.009)
      .map((p) => ({
        payableType: 'PURCHASE',
        id: p.id,
        supplierId: p.supplier_id,
        supplierName: p.supplier_name || 'Walk-in',
        reference: p.purchase_number,
        invoiceReference: p.invoice_reference,
        date: p.purchase_date,
        dueDate: p.due_date,
        totalAmount: Number(p.total_amount || 0),
        paidAmount: Number(p.paid_amount || 0),
        outstanding: Math.max(0, Number(p.total_amount || 0) - Number(p.paid_amount || 0)),
        paymentStatus: p.payment_status
      })),
    ...expRes.rows
      .filter((e) => Number(e.amount || 0) - Number(e.paid_amount || 0) > 0.009)
      .map((e) => ({
        payableType: 'EXPENSE',
        id: e.id,
        supplierId: e.supplier_id,
        supplierName: e.supplier_name,
        reference: e.expense_number,
        invoiceReference: e.reference_number || e.description,
        date: e.incurred_date,
        dueDate: e.due_date,
        totalAmount: Number(e.amount || 0),
        paidAmount: Number(e.paid_amount || 0),
        outstanding: Math.max(0, Number(e.amount || 0) - Number(e.paid_amount || 0)),
        paymentStatus: e.payment_status
      }))
  ].sort((a, b) => new Date(b.date) - new Date(a.date));

  return {
    overview: {
      totalActiveSuppliers: activeSuppliers.length,
      totalSuppliers: suppliers.length,
      totalPurchases: toDecimalString(totalPurchases, 2),
      totalExpenses: toDecimalString(totalExpenses, 2),
      totalPaid: toDecimalString(totalPaid, 2),
      totalOutstanding: toDecimalString(totalOutstanding, 2),
      overdueAmount: toDecimalString(overdueAmount, 2),
      upcomingDues
    },
    suppliers,
    purchases: purRes.rows,
    expenses: expRes.rows,
    payables,
    settlements: payRes.rows
  };
}

async function getSupplierLedger(companyId, supplierId, filters = {}) {
  const { startDate = null, endDate = null } = filters || {};
  const sRes = await pool.query('SELECT * FROM suppliers WHERE id = $1 AND company_id = $2', [supplierId, companyId]);
  if (sRes.rows.length === 0) {
    throw new InventoryError('Supplier not found.', 'NOT_FOUND', 404);
  }
  const supplier = sRes.rows[0];

  const [purRes, expRes, payRes] = await Promise.all([
    pool.query(
      `SELECT sp.*, u.full_name AS recorded_by_name
       FROM stock_purchases sp
       LEFT JOIN users u ON sp.created_by = u.id
       WHERE sp.company_id = $1 AND sp.supplier_id = $2 AND sp.status = 'RECEIVED'
       ORDER BY sp.purchase_date ASC, sp.created_at ASC`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT e.*, u.full_name AS recorded_by_name
       FROM expenses e
       LEFT JOIN users u ON e.recorded_by = u.id
       WHERE e.company_id = $1 AND e.supplier_id = $2 AND e.approval_status != 'REJECTED'
       ORDER BY e.incurred_date ASC, e.created_at ASC`,
      [companyId, supplierId]
    ),
    pool.query(
      `SELECT sp.*, u.full_name AS recorded_by_name
       FROM supplier_payments sp
       LEFT JOIN users u ON sp.created_by = u.id
       WHERE sp.company_id = $1 AND sp.supplier_id = $2
       ORDER BY sp.payment_date ASC, sp.created_at ASC`,
      [companyId, supplierId]
    )
  ]);

  const entries = [];
  if (Number(supplier.opening_balance || 0) > 0) {
    entries.push({
      entryType: 'OPENING_BALANCE',
      date: supplier.opening_balance_date || supplier.created_at,
      reference: 'OPENING',
      description: 'Opening payable balance',
      dueDate: null,
      debitPayable: Number(supplier.opening_balance || 0),
      creditPaid: 0,
      recordedBy: 'Admin',
      sourceId: supplier.id
    });
  }
  for (const p of purRes.rows) {
    entries.push({
      entryType: 'STOCK_PURCHASE',
      date: p.purchase_date || p.created_at,
      reference: p.purchase_number,
      description: p.invoice_reference ? `Stock Purchase (${p.invoice_reference})` : 'Stock Purchase',
      dueDate: p.due_date,
      debitPayable: Number(p.total_amount || 0),
      creditPaid: 0,
      recordedBy: p.recorded_by_name || 'Staff',
      sourceId: p.id
    });
  }
  for (const e of expRes.rows) {
    entries.push({
      entryType: 'CREDIT_EXPENSE',
      date: e.incurred_date || e.created_at,
      reference: e.expense_number,
      description: `${e.category_name_snapshot}: ${e.description}`,
      dueDate: e.due_date,
      debitPayable: Number(e.amount || 0),
      creditPaid: 0,
      recordedBy: e.recorded_by_name || 'Staff',
      sourceId: e.id
    });
  }
  for (const pay of payRes.rows) {
    entries.push({
      entryType: 'PAYMENT',
      date: pay.payment_date || pay.created_at,
      reference: pay.reference_number || pay.payment_method,
      description: `Settlement via ${pay.payment_method}${pay.payment_source ? ` (${pay.payment_source})` : ''}`,
      dueDate: null,
      debitPayable: 0,
      creditPaid: Number(pay.amount || 0),
      recordedBy: pay.recorded_by_name || 'Staff',
      sourceId: pay.id
    });
  }

  entries.sort((a, b) => new Date(a.date) - new Date(b.date));
  let running = 0;
  const ledger = entries
    .map((en) => {
      running = running + en.debitPayable - en.creditPaid;
      return { ...en, runningBalance: Number(running.toFixed(2)) };
    })
    .filter((en) => {
      const d = String(en.date || '').slice(0, 10);
      if (startDate && d < startDate) return false;
      if (endDate && d > endDate) return false;
      return true;
    });

  return {
    supplier,
    currentBalance: Number(Math.max(running, 0).toFixed(2)),
    ledger
  };
}

// ============================================================================
// 4. PHYSICAL STOCK COUNTING & ADMIN APPROVAL
// ============================================================================

async function listStockCountSessions(companyId, filters = {}) {
  const { locationId, approvalStatus } = filters || {};
  const conditions = ['scs.company_id = $1'];
  const params = [companyId];
  let idx = 2;

  if (locationId) {
    conditions.push(`scs.location_id = $${idx++}`);
    params.push(locationId);
  }
  if (approvalStatus) {
    conditions.push(`scs.approval_status = $${idx++}`);
    params.push(approvalStatus);
  }

  const res = await pool.query(
    `SELECT scs.*, sl.name AS location_name,
            cu.full_name AS created_by_name, au.full_name AS approved_by_name,
            (SELECT COUNT(*)::int FROM stock_count_lines scl WHERE scl.session_id = scs.id) AS lines_count,
            (SELECT COALESCE(SUM(ABS(scl.discrepancy_quantity)), 0) FROM stock_count_lines scl WHERE scl.session_id = scs.id) AS total_abs_variance
     FROM stock_count_sessions scs
     JOIN stock_locations sl ON scs.location_id = sl.id
     LEFT JOIN users cu ON scs.created_by = cu.id
     LEFT JOIN users au ON scs.approved_by = au.id
     WHERE ${conditions.join(' AND ')}
     ORDER BY scs.created_at DESC
     LIMIT 50`,
    params
  );
  return res.rows;
}

async function submitStockCount(companyId, userId, roleCode, payload) {
  const { locationId, countType = 'DAILY', lines, notes, requireApproval } = payload || {};
  if (!Array.isArray(lines) || lines.length === 0) {
    throw new InventoryError('At least one counted ingredient line is required.', 'VALIDATION_ERROR', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const sessionCode = `CNT-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;
    const needsApproval = Boolean(requireApproval) || roleCode === 'CASHIER';
    const approvalStatus = needsApproval ? 'PENDING_APPROVAL' : 'AUTO_APPROVED';
    const sessionStatus = needsApproval ? 'IN_PROGRESS' : 'RECONCILED';

    const reconciledBy = sessionStatus === 'RECONCILED' ? userId : null;
    const reconciledAt = sessionStatus === 'RECONCILED' ? new Date() : null;

    const sessRes = await client.query(
      `INSERT INTO stock_count_sessions (
         company_id, location_id, session_code, status, count_type, approval_status,
         created_by, reconciled_by, reconciled_at, notes
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10
       ) RETURNING *`,
      [companyId, loc.id, sessionCode, sessionStatus, countType, approvalStatus, userId, reconciledBy, reconciledAt, notes || null]
    );
    const session = sessRes.rows[0];

    const savedLines = [];
    for (const ln of lines) {
      if (!ln.inventoryItemId || ln.countedQuantity === undefined || Number(ln.countedQuantity) < 0) {
        throw new InventoryError('Valid inventoryItemId and non-negative countedQuantity required.', 'VALIDATION_ERROR', 400);
      }
      const resolved = await resolveConversionToBaseFactor(
        client,
        companyId,
        ln.inventoryItemId,
        ln.uomId || null,
        ln.conversionId || null
      );
      const countedBase = Number(ln.countedQuantity) * resolved.factor;

      // Lock current balance for accurate expected snapshot
      const balRes = await client.query(
        `SELECT COALESCE(sb.quantity_on_hand, 0) AS quantity_on_hand,
                COALESCE(sb.average_cost, i.current_cost, 0) AS unit_cost
         FROM inventory_items i
         LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id AND sb.location_id = $2
         WHERE i.id = $1 AND i.company_id = $3
         FOR UPDATE OF i`,
        [ln.inventoryItemId, loc.id, companyId]
      );
      if (balRes.rows.length === 0) {
        throw new InventoryError('Inventory item not found.', 'NOT_FOUND', 404);
      }
      const systemQty = Number(balRes.rows[0].quantity_on_hand);
      const unitCost = Number(balRes.rows[0].unit_cost);
      const diff = countedBase - systemQty;

      const lineRes = await client.query(
        `INSERT INTO stock_count_lines (
           company_id, session_id, inventory_item_id, system_quantity, counted_quantity,
           unit_cost, reason, input_uom_id, input_counted_quantity, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING *`,
        [
          companyId, session.id, ln.inventoryItemId,
          toDecimalString(systemQty, 4),
          toDecimalString(countedBase, 4),
          toDecimalString(unitCost, 4),
          ln.reason || null,
          ln.uomId || resolved.baseUomId,
          toDecimalString(ln.countedQuantity, 4),
          ln.notes || null
        ]
      );
      savedLines.push(lineRes.rows[0]);

      if (!needsApproval && Math.abs(diff) > 0.0001) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: ln.inventoryItemId,
          locationId: loc.id,
          movementType: 'STOCK_COUNT',
          quantity: toDecimalString(diff, 4),
          unitCost,
          sourceType: 'STOCK_COUNT',
          sourceId: session.id,
          sourceReference: session.session_code,
          userId,
          reason: ln.reason || 'Physical stock count reconciliation'
        });
      }
    }

    await client.query('COMMIT');
    return { ...session, lines: savedLines };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reviewStockCountSession(companyId, userId, sessionId, { decision, notes }) {
  if (!['APPROVED', 'REJECTED'].includes(decision)) {
    throw new InventoryError('Decision must be APPROVED or REJECTED.', 'VALIDATION_ERROR', 400);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sRes = await client.query(
      'SELECT * FROM stock_count_sessions WHERE id = $1 AND company_id = $2 FOR UPDATE',
      [sessionId, companyId]
    );
    if (sRes.rows.length === 0) {
      throw new InventoryError('Stock count session not found.', 'NOT_FOUND', 404);
    }
    const session = sRes.rows[0];
    if (session.status === 'RECONCILED' || session.approval_status === 'REJECTED') {
      throw new InventoryError('Stock count session has already been finalized.', 'ALREADY_FINALIZED', 409);
    }

    if (decision === 'REJECTED') {
      const rejRes = await client.query(
        `UPDATE stock_count_sessions
         SET status = 'CANCELLED', approval_status = 'REJECTED', approved_by = $1, approved_at = clock_timestamp(),
             notes = COALESCE($2, notes)
         WHERE id = $3
         RETURNING *`,
        [userId, notes || null, sessionId]
      );
      await client.query('COMMIT');
      return rejRes.rows[0];
    }

    const linesRes = await client.query(
      'SELECT * FROM stock_count_lines WHERE session_id = $1 AND company_id = $2',
      [sessionId, companyId]
    );

    // Apply discrepancy relative to LIVE balance at approval time so concurrent sales during review are preserved!
    for (const ln of linesRes.rows) {
      const diff = Number(ln.counted_quantity) - Number(ln.system_quantity);
      if (Math.abs(diff) > 0.0001) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: ln.inventory_item_id,
          locationId: session.location_id,
          movementType: 'STOCK_COUNT',
          quantity: toDecimalString(diff, 4),
          unitCost: ln.unit_cost,
          sourceType: 'STOCK_COUNT',
          sourceId: session.id,
          sourceReference: session.session_code,
          userId,
          reason: ln.reason || 'Admin-approved physical stock count adjustment',
          notes: notes || null
        });
      }
    }

    const appRes = await client.query(
      `UPDATE stock_count_sessions
       SET status = 'RECONCILED', approval_status = 'APPROVED', approved_by = $1, approved_at = clock_timestamp(),
           reconciled_by = $1, reconciled_at = clock_timestamp()
       WHERE id = $2
       RETURNING *`,
      [userId, sessionId]
    );

    await client.query('COMMIT');
    return appRes.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 5. WASTAGE & STOCK ADJUSTMENTS (CONVERSION-AWARE & APPROVAL SUPPORT)
// ============================================================================

async function submitWastageOrAdjustment(companyId, userId, roleCode, payload) {
  const { locationId, adjustmentType = 'WASTAGE', reason, items, notes, requireApproval = false } = payload || {};
  if (!reason || !Array.isArray(items) || items.length === 0) {
    throw new InventoryError('reason and items array are required.', 'VALIDATION_ERROR', 400);
  }
  const validTypes = ['INCREASE', 'DECREASE', 'WASTAGE', 'RETURN_RESTOCK'];
  if (!validTypes.includes(adjustmentType)) {
    throw new InventoryError(`Invalid adjustmentType: ${adjustmentType}`, 'INVALID_ADJUSTMENT_TYPE', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const loc = locationId
      ? { id: locationId }
      : await getDefaultStockLocation(client, companyId);

    const pendingApproval = Boolean(requireApproval);
    const adjStatus = pendingApproval ? 'PENDING' : 'COMPLETED';
    const approvalStatus = pendingApproval ? 'PENDING_APPROVAL' : 'APPROVED';

    const adjRes = await client.query(
      `INSERT INTO stock_adjustments (
         company_id, location_id, adjustment_type, reason, status, approval_status,
         created_by, responsible_user_id, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8)
       RETURNING *`,
      [companyId, loc.id, adjustmentType, reason, adjStatus, approvalStatus, userId, notes || null]
    );
    const adj = adjRes.rows[0];

    const isDecrease = adjustmentType === 'DECREASE' || adjustmentType === 'WASTAGE';
    const movementType = adjustmentType === 'WASTAGE'
      ? 'WASTAGE'
      : adjustmentType === 'RETURN_RESTOCK'
        ? 'RETURN_RESTOCK'
        : adjustmentType === 'INCREASE'
          ? 'ADJUSTMENT_IN'
          : 'ADJUSTMENT_OUT';

    for (const item of items) {
      if (!item.inventoryItemId || !item.quantity || Number(item.quantity) <= 0) {
        throw new InventoryError('Valid inventoryItemId and positive quantity required.', 'VALIDATION_ERROR', 400);
      }

      const resolved = await resolveConversionToBaseFactor(
        client,
        companyId,
        item.inventoryItemId,
        item.uomId || null,
        item.conversionId || null
      );
      const baseQty = Number(item.quantity) * resolved.factor;
      const itemRes = await client.query(
        'SELECT current_cost FROM inventory_items WHERE id = $1 AND company_id = $2',
        [item.inventoryItemId, companyId]
      );
      const baseCost = item.unitCost !== undefined
        ? Number(item.unitCost) / resolved.factor
        : Number(itemRes.rows[0]?.current_cost || 0);

      await client.query(
        `INSERT INTO stock_adjustment_items (
           company_id, adjustment_id, inventory_item_id, quantity, unit_cost, notes
         ) VALUES ($1, $2, $3, $4, $5, $6)`,
        [companyId, adj.id, item.inventoryItemId, toDecimalString(baseQty, 4), toDecimalString(baseCost, 4), item.notes || null]
      );

      if (!pendingApproval) {
        await recordStockMovementTx(client, {
          companyId,
          inventoryItemId: item.inventoryItemId,
          locationId: loc.id,
          movementType,
          quantity: toDecimalString(isDecrease ? -baseQty : baseQty, 4),
          unitCost: toDecimalString(baseCost, 4),
          sourceType: 'STOCK_ADJUSTMENT',
          sourceId: adj.id,
          sourceReference: `ADJ-${adj.id.slice(0, 8).toUpperCase()}`,
          userId,
          reason,
          notes: item.notes || notes || null,
          inputQuantity: Number(item.quantity),
          inputUomId: item.uomId || resolved.baseUomId,
          conversionFactorSnapshot: resolved.factor,
          conversionLabelSnapshot: resolved.label
        });
      }
    }

    await client.query('COMMIT');
    return adj;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 6. OUTLET-SPECIFIC INVENTORY DASHBOARD
// ============================================================================

async function getOutletInventoryDashboard(companyId, filters = {}) {
  const { locationId } = filters || {};
  const locParams = locationId ? [companyId, locationId] : [companyId];
  const locFilter = locationId ? 'AND sb.location_id = $2' : '';
  const movLocFilter = locationId ? 'AND sml.location_id = $2' : '';

  const [balRes, movAggRes, lowRes, pendingCountsRes, incompleteCostRes, activeResRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(SUM(sb.quantity_on_hand * sb.average_cost), 0.0000) AS total_valuation,
              COALESCE(SUM(sb.reserved_quantity), 0.0000) AS total_reserved_units,
              COUNT(DISTINCT sb.inventory_item_id)::int AS tracked_items
       FROM stock_balances sb
       JOIN inventory_items i ON sb.inventory_item_id = i.id
       WHERE sb.company_id = $1 AND i.is_active = TRUE ${locFilter}`,
      locParams
    ),
    pool.query(
      `SELECT
         COALESCE(SUM(CASE WHEN sml.movement_type = 'OPENING_STOCK' THEN sml.total_cost ELSE 0 END), 0) AS opening_stock_value,
         COALESCE(SUM(CASE WHEN sml.movement_type = 'PURCHASE_RECEIPT' THEN sml.total_cost ELSE 0 END), 0) AS received_stock_value,
         COALESCE(SUM(CASE WHEN sml.movement_type = 'SALE' THEN sml.total_cost ELSE 0 END), 0) AS consumed_stock_value,
         COALESCE(SUM(CASE WHEN sml.movement_type = 'WASTAGE' THEN sml.total_cost ELSE 0 END), 0) AS wastage_value,
         COALESCE(SUM(CASE WHEN sml.movement_type IN ('ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'STOCK_COUNT') THEN sml.total_cost ELSE 0 END), 0) AS adjustment_value,
         COUNT(*) FILTER (WHERE sml.movement_type = 'PURCHASE_RECEIPT')::int AS receipts_count,
         COUNT(*) FILTER (WHERE sml.movement_type = 'WASTAGE')::int AS wastage_count
       FROM stock_movement_ledger sml
       WHERE sml.company_id = $1 ${movLocFilter}`,
      locParams
    ),
    pool.query(
      `SELECT i.id, i.sku, i.name, i.minimum_stock, i.reorder_level, u.code AS uom_code,
              COALESCE(SUM(sb.quantity_on_hand), 0) AS on_hand
       FROM inventory_items i
       JOIN units_of_measurement u ON i.uom_id = u.id
       LEFT JOIN stock_balances sb ON sb.inventory_item_id = i.id ${locationId ? 'AND sb.location_id = $2' : ''}
       WHERE i.company_id = $1 AND i.is_active = TRUE
       GROUP BY i.id, u.code
       HAVING COALESCE(SUM(sb.quantity_on_hand), 0) <= GREATEST(i.reorder_level, i.minimum_stock)
       ORDER BY on_hand ASC
       LIMIT 25`,
      locParams
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM stock_count_sessions
       WHERE company_id = $1 AND approval_status = 'PENDING_APPROVAL'`,
      [companyId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM stock_purchases
       WHERE company_id = $1 AND costing_incomplete = TRUE AND status = 'RECEIVED'`,
      [companyId]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM stock_reservations
       WHERE company_id = $1 AND status = 'ACTIVE' ${locationId ? 'AND location_id = $2' : ''}`,
      locParams
    )
  ]);

  return {
    locationId: locationId || null,
    totalValuation: toDecimalString(balRes.rows[0]?.total_valuation || 0, 2),
    totalReservedUnits: toDecimalString(balRes.rows[0]?.total_reserved_units || 0, 2),
    activeReservationsCount: activeResRes.rows[0]?.cnt || 0,
    trackedItemsCount: balRes.rows[0]?.tracked_items || 0,
    openingStockValue: toDecimalString(movAggRes.rows[0]?.opening_stock_value || 0, 2),
    receivedStockValue: toDecimalString(movAggRes.rows[0]?.received_stock_value || 0, 2),
    consumedStockValue: toDecimalString(movAggRes.rows[0]?.consumed_stock_value || 0, 2),
    wastageValue: toDecimalString(movAggRes.rows[0]?.wastage_value || 0, 2),
    adjustmentValue: toDecimalString(movAggRes.rows[0]?.adjustment_value || 0, 2),
    receiptsCount: movAggRes.rows[0]?.receipts_count || 0,
    wastageCount: movAggRes.rows[0]?.wastage_count || 0,
    lowStockCount: lowRes.rows.length,
    lowStockAlerts: lowRes.rows,
    pendingCountReviews: pendingCountsRes.rows[0]?.cnt || 0,
    incompleteCostingReceipts: incompleteCostRes.rows[0]?.cnt || 0
  };
}

module.exports = {
  initializeOpeningStock,
  listSuppliers,
  getSupplierById,
  createSupplier,
  updateSupplier,
  linkSupplierIngredient,
  listStockPurchases,
  getStockPurchaseById,
  createStockPurchase,
  receivePurchaseOrder,
  completePurchaseCosting,
  recordSupplierPayment,
  getSupplierOverviewAndPayables,
  getSupplierLedger,
  listStockCountSessions,
  submitStockCount,
  reviewStockCountSession,
  submitWastageOrAdjustment,
  getOutletInventoryDashboard
};
