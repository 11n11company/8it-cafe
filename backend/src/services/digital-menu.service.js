/**
 * Cafe Cloud POS — QR Digital Menu & Waiter-Approved Ordering Service
 *
 * Reuses existing products, categories, tax rates, restaurant_tables, table_billing_groups,
 * table_sessions, KOT dispatch, and durable print_jobs without duplicating billing or inventory.
 */

const crypto = require('crypto');
const QRCode = require('qrcode');
const { pool } = require('../config/database');
const { recordAuditEvent } = require('./audit.service');
const { publishEventTx } = require('./realtime-events.service');
const { normalizeRole } = require('../middleware/authorize');
const { assertCloudWriteAllowedTx } = require('./hybrid-gateway.service');
const { recordReplicaDeltaTx } = require('./replica-delta.service');
const {
  openTableSession,
  addOrUpdateTableItems,
  sendKotForTableSession,
  getTableById
} = require('./table.service');

class DigitalMenuError extends Error {
  constructor(message, code = 'DIGITAL_MENU_ERROR', statusCode = 400) {
    super(message);
    this.name = 'DigitalMenuError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function hashToken(rawToken) {
  return crypto.createHash('sha256').update(String(rawToken)).digest('hex');
}

function generateOpaqueToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function sanitizeCustomerName(rawName, { required = false } = {}) {
  if (rawName === undefined || rawName === null || String(rawName).trim() === '') {
    if (required) {
      throw new DigitalMenuError('Please enter your name to continue.', 'CUSTOMER_NAME_REQUIRED', 400);
    }
    return null;
  }
  const cleaned = String(rawName)
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 1 || cleaned.length > 60) {
    throw new DigitalMenuError('Name must be between 1 and 60 characters.', 'INVALID_CUSTOMER_NAME', 400);
  }
  return cleaned;
}

// ============================================================================
// 1. ADMIN — DIGITAL MENU SETTINGS, CATALOG & TABLE QR CODES
// ============================================================================

async function getDigitalMenuSettings(companyId, dbPool = pool) {
  const compRes = await dbPool.query(
    `SELECT c.trade_name, c.legal_name,
            s.digital_ordering_enabled, s.browse_only_mode,
            s.brand_name, s.logo_url AS custom_logo_url,
            s.ordering_instructions, s.pending_request_expiry_minutes,
            s.call_waiter_enabled, s.call_waiter_message, s.call_waiter_cooldown_seconds
     FROM companies c
     LEFT JOIN digital_menu_settings s ON s.company_id = c.id
     WHERE c.id = $1`,
    [companyId]
  );

  if (compRes.rows.length === 0) {
    throw new DigitalMenuError('Company not found.', 'COMPANY_NOT_FOUND', 404);
  }

  const r = compRes.rows[0];
  return {
    digitalOrderingEnabled: r.digital_ordering_enabled !== null ? Boolean(r.digital_ordering_enabled) : true,
    browseOnlyMode: Boolean(r.browse_only_mode),
    brandName: r.brand_name || r.trade_name || r.legal_name || "Seri's Hub & 8it Cafe",
    logoUrl: r.custom_logo_url || null,
    orderingInstructions: r.ordering_instructions || 'Browse our menu and place your order. A waiter will confirm your table before sending it to the kitchen.',
    pendingRequestExpiryMinutes: Number(r.pending_request_expiry_minutes || 30),
    callWaiterEnabled: r.call_waiter_enabled !== null ? Boolean(r.call_waiter_enabled) : true,
    callWaiterMessage: r.call_waiter_message || 'Your waiter has been notified. Please wait, someone will assist you shortly.',
    callWaiterCooldownSeconds: Number(r.call_waiter_cooldown_seconds || 60)
  };
}

async function updateDigitalMenuSettings(companyId, userId, data = {}, dbPool = pool) {
  const current = await getDigitalMenuSettings(companyId, dbPool);
  const digitalOrderingEnabled = data.digitalOrderingEnabled !== undefined
    ? Boolean(data.digitalOrderingEnabled)
    : current.digitalOrderingEnabled;
  const browseOnlyMode = data.browseOnlyMode !== undefined
    ? Boolean(data.browseOnlyMode)
    : current.browseOnlyMode;
  const brandName = data.brandName !== undefined
    ? (String(data.brandName || '').trim().slice(0, 120) || null)
    : current.brandName;
  const logoUrl = data.logoUrl !== undefined
    ? (String(data.logoUrl || '').trim().slice(0, 500) || null)
    : current.logoUrl;
  const orderingInstructions = data.orderingInstructions !== undefined
    ? (String(data.orderingInstructions || '').trim() || null)
    : current.orderingInstructions;
  const expiryMinutes = data.pendingRequestExpiryMinutes !== undefined
    ? Number(data.pendingRequestExpiryMinutes)
    : current.pendingRequestExpiryMinutes;
  const callWaiterEnabled = data.callWaiterEnabled !== undefined
    ? Boolean(data.callWaiterEnabled)
    : current.callWaiterEnabled;
  const callWaiterMessage = data.callWaiterMessage !== undefined
    ? (String(data.callWaiterMessage || '').trim().slice(0, 300) || null)
    : current.callWaiterMessage;
  const callWaiterCooldownSeconds = data.callWaiterCooldownSeconds !== undefined
    ? Number(data.callWaiterCooldownSeconds)
    : current.callWaiterCooldownSeconds;

  if (!Number.isInteger(expiryMinutes) || expiryMinutes < 5 || expiryMinutes > 240) {
    throw new DigitalMenuError('Pending request expiry must be between 5 and 240 minutes.', 'VALIDATION_FAILED', 400);
  }
  if (!Number.isInteger(callWaiterCooldownSeconds) || callWaiterCooldownSeconds < 15 || callWaiterCooldownSeconds > 600) {
    throw new DigitalMenuError('Call waiter cooldown must be between 15 and 600 seconds.', 'VALIDATION_FAILED', 400);
  }

  await dbPool.query(
    `INSERT INTO digital_menu_settings (
       company_id, digital_ordering_enabled, browse_only_mode, brand_name, logo_url,
       ordering_instructions, pending_request_expiry_minutes,
       call_waiter_enabled, call_waiter_message, call_waiter_cooldown_seconds,
       updated_by, updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
     ON CONFLICT (company_id) DO UPDATE SET
       digital_ordering_enabled = EXCLUDED.digital_ordering_enabled,
       browse_only_mode = EXCLUDED.browse_only_mode,
       brand_name = EXCLUDED.brand_name,
       logo_url = EXCLUDED.logo_url,
       ordering_instructions = EXCLUDED.ordering_instructions,
       pending_request_expiry_minutes = EXCLUDED.pending_request_expiry_minutes,
       call_waiter_enabled = EXCLUDED.call_waiter_enabled,
       call_waiter_message = EXCLUDED.call_waiter_message,
       call_waiter_cooldown_seconds = EXCLUDED.call_waiter_cooldown_seconds,
       updated_by = EXCLUDED.updated_by,
       updated_at = CURRENT_TIMESTAMP`,
    [
      companyId, digitalOrderingEnabled, browseOnlyMode, brandName, logoUrl,
      orderingInstructions, expiryMinutes,
      callWaiterEnabled, callWaiterMessage, callWaiterCooldownSeconds,
      userId
    ]
  );

  await recordAuditEvent({
    companyId,
    userId,
    action: 'DIGITAL_MENU_SETTINGS_UPDATED',
    entityType: 'DIGITAL_MENU_SETTINGS',
    entityId: companyId,
    newValues: { digitalOrderingEnabled, browseOnlyMode, expiryMinutes }
  }, dbPool);

  return getDigitalMenuSettings(companyId, dbPool);
}

async function listDigitalMenuAdminCatalog(companyId, dbPool = pool) {
  const [catRes, prodRes] = await Promise.all([
    dbPool.query(
      `SELECT c.id, c.brand_id, b.name AS brand_name, c.name, c.description,
              c.display_order, c.is_active, COALESCE(c.show_on_digital_menu, TRUE) AS show_on_digital_menu
       FROM categories c
       LEFT JOIN brands b ON b.id = c.brand_id
       WHERE c.company_id = $1
       ORDER BY c.display_order ASC, c.name ASC`,
      [companyId]
    ),
    dbPool.query(
      `SELECT p.id, p.brand_id, b.name AS brand_name, p.category_id, c.name AS category_name,
              p.tax_rate_id, tr.rate_percentage, p.name, p.sku, p.description, p.image_url,
              p.base_price, p.is_tax_inclusive, p.is_kitchen_item, p.is_active,
              COALESCE(p.show_on_digital_menu, TRUE) AS show_on_digital_menu,
              COALESCE(p.digital_menu_available, TRUE) AS digital_menu_available,
              COALESCE(p.digital_menu_display_order, 0) AS digital_menu_display_order,
              COALESCE(p.dietary_type, 'NONE') AS dietary_type
       FROM products p
       LEFT JOIN brands b ON b.id = p.brand_id
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
       WHERE p.company_id = $1
       ORDER BY COALESCE(p.digital_menu_display_order, 0) ASC, p.name ASC`,
      [companyId]
    )
  ]);

  return {
    categories: catRes.rows.map((c) => ({
      id: c.id,
      brandId: c.brand_id,
      brandName: c.brand_name,
      name: c.name,
      description: c.description || '',
      displayOrder: Number(c.display_order || 0),
      isActive: Boolean(c.is_active),
      showOnDigitalMenu: Boolean(c.show_on_digital_menu)
    })),
    products: prodRes.rows.map((p) => ({
      id: p.id,
      brandId: p.brand_id,
      brandName: p.brand_name,
      categoryId: p.category_id,
      categoryName: p.category_name,
      taxRateId: p.tax_rate_id,
      taxRatePercentage: Number(p.rate_percentage || 0),
      name: p.name,
      sku: p.sku,
      description: p.description || '',
      imageUrl: p.image_url || null,
      basePrice: Number(p.base_price).toFixed(2),
      isTaxInclusive: Boolean(p.is_tax_inclusive),
      isKitchenItem: Boolean(p.is_kitchen_item),
      isActive: Boolean(p.is_active),
      showOnDigitalMenu: Boolean(p.show_on_digital_menu),
      digitalMenuAvailable: Boolean(p.digital_menu_available),
      digitalMenuDisplayOrder: Number(p.digital_menu_display_order || 0),
      dietaryType: p.dietary_type || 'NONE'
    }))
  };
}

async function updateDigitalMenuItem(companyId, userId, productId, data = {}, dbPool = pool) {
  const existingRes = await dbPool.query(
    `SELECT id, name, description, image_url, base_price, is_active,
            show_on_digital_menu, digital_menu_available, digital_menu_display_order, dietary_type
     FROM products
     WHERE id = $1 AND company_id = $2`,
    [productId, companyId]
  );
  if (existingRes.rows.length === 0) {
    throw new DigitalMenuError('Product not found.', 'PRODUCT_NOT_FOUND', 404);
  }
  const ex = existingRes.rows[0];

  const showOnDigitalMenu = data.showOnDigitalMenu !== undefined ? Boolean(data.showOnDigitalMenu) : Boolean(ex.show_on_digital_menu);
  const digitalMenuAvailable = data.digitalMenuAvailable !== undefined ? Boolean(data.digitalMenuAvailable) : Boolean(ex.digital_menu_available);
  const digitalMenuDisplayOrder = data.digitalMenuDisplayOrder !== undefined ? parseInt(data.digitalMenuDisplayOrder, 10) || 0 : Number(ex.digital_menu_display_order || 0);
  const dietaryType = data.dietaryType !== undefined ? String(data.dietaryType).toUpperCase() : (ex.dietary_type || 'NONE');
  if (!['NONE', 'VEG', 'NON_VEG', 'EGG', 'VEGAN'].includes(dietaryType)) {
    throw new DigitalMenuError('Invalid dietaryType.', 'VALIDATION_FAILED', 400);
  }
  const description = data.description !== undefined ? (String(data.description || '').trim() || null) : ex.description;
  const imageUrl = data.imageUrl !== undefined ? (String(data.imageUrl || '').trim() || null) : ex.image_url;
  const isActive = data.isActive !== undefined ? Boolean(data.isActive) : Boolean(ex.is_active);
  const basePrice = data.basePrice !== undefined ? Number(data.basePrice) : Number(ex.base_price);
  if (isNaN(basePrice) || basePrice < 0) {
    throw new DigitalMenuError('Price must be non-negative.', 'VALIDATION_FAILED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    await client.query(
      `UPDATE products
       SET show_on_digital_menu = $1,
           digital_menu_available = $2,
           digital_menu_display_order = $3,
           dietary_type = $4,
           description = $5,
           image_url = $6,
           is_active = $7,
           base_price = $8,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $9 AND company_id = $10`,
      [showOnDigitalMenu, digitalMenuAvailable, digitalMenuDisplayOrder, dietaryType, description, imageUrl, isActive, basePrice, productId, companyId]
    );

    await publishEventTx(client, {
      companyId,
      eventType: 'menu.availability_changed',
      aggregateId: productId,
      payload: { productId, showOnDigitalMenu, digitalMenuAvailable, isActive }
    });

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return {
    id: productId,
    showOnDigitalMenu,
    digitalMenuAvailable,
    digitalMenuDisplayOrder,
    dietaryType,
    description,
    imageUrl,
    isActive,
    basePrice: basePrice.toFixed(2)
  };
}

async function updateDigitalMenuCategory(companyId, userId, categoryId, data = {}, dbPool = pool) {
  const existingRes = await dbPool.query(
    `SELECT id, display_order, description, is_active, show_on_digital_menu
     FROM categories WHERE id = $1 AND company_id = $2`,
    [categoryId, companyId]
  );
  if (existingRes.rows.length === 0) {
    throw new DigitalMenuError('Category not found.', 'CATEGORY_NOT_FOUND', 404);
  }
  const ex = existingRes.rows[0];
  const showOnDigitalMenu = data.showOnDigitalMenu !== undefined ? Boolean(data.showOnDigitalMenu) : Boolean(ex.show_on_digital_menu);
  const displayOrder = data.displayOrder !== undefined ? parseInt(data.displayOrder, 10) || 0 : Number(ex.display_order || 0);
  const isActive = data.isActive !== undefined ? Boolean(data.isActive) : Boolean(ex.is_active);
  const description = data.description !== undefined ? (String(data.description || '').trim() || null) : ex.description;

  await dbPool.query(
    `UPDATE categories
     SET show_on_digital_menu = $1, display_order = $2, is_active = $3, description = $4, updated_at = CURRENT_TIMESTAMP
     WHERE id = $5 AND company_id = $6`,
    [showOnDigitalMenu, displayOrder, isActive, description, categoryId, companyId]
  );

  return { id: categoryId, showOnDigitalMenu, displayOrder, isActive, description };
}

async function listTableQrCodes(companyId, dbPool = pool) {
  const res = await dbPool.query(
    `SELECT t.id, t.table_number, t.name, COALESCE(t.billing_group_count, 1)::INT AS billing_group_count,
            t.qr_token, COALESCE(t.qr_enabled, TRUE) AS qr_enabled, t.qr_updated_at
     FROM restaurant_tables t
     WHERE t.company_id = $1 AND t.is_active = TRUE
     ORDER BY t.table_number ASC`,
    [companyId]
  );

  // Backfill any table missing a qr_token on the fly
  const tables = [];
  for (const row of res.rows) {
    let token = row.qr_token;
    if (!token) {
      token = generateOpaqueToken(16);
      await dbPool.query(
        `UPDATE restaurant_tables SET qr_token = $1, qr_updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        [token, row.id]
      );
    }
    tables.push({
      id: row.id,
      tableNumber: row.table_number,
      name: row.name,
      billingGroupCount: Number(row.billing_group_count || 1),
      qrToken: token,
      qrEnabled: Boolean(row.qr_enabled),
      qrUpdatedAt: row.qr_updated_at
    });
  }
  return tables;
}

async function toggleTableQr(companyId, userId, tableId, enabled, dbPool = pool) {
  const res = await dbPool.query(
    `UPDATE restaurant_tables
     SET qr_enabled = $1, qr_updated_at = CURRENT_TIMESTAMP
     WHERE id = $2 AND company_id = $3 AND is_active = TRUE
     RETURNING id, table_number, name, qr_token, qr_enabled, qr_updated_at`,
    [Boolean(enabled), tableId, companyId]
  );
  if (res.rows.length === 0) {
    throw new DigitalMenuError('Table not found.', 'TABLE_NOT_FOUND', 404);
  }
  await recordAuditEvent({
    companyId,
    userId,
    action: Boolean(enabled) ? 'TABLE_QR_ENABLED' : 'TABLE_QR_DISABLED',
    entityType: 'RESTAURANT_TABLE',
    entityId: tableId,
    newValues: { tableNumber: res.rows[0].table_number, qrEnabled: Boolean(enabled) }
  }, dbPool);

  return {
    id: res.rows[0].id,
    tableNumber: res.rows[0].table_number,
    qrToken: res.rows[0].qr_token,
    qrEnabled: Boolean(res.rows[0].qr_enabled),
    qrUpdatedAt: res.rows[0].qr_updated_at
  };
}

async function regenerateTableQr(companyId, userId, tableId, dbPool = pool) {
  const newToken = generateOpaqueToken(16);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    const res = await client.query(
      `UPDATE restaurant_tables
       SET qr_token = $1, qr_enabled = TRUE, qr_updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND company_id = $3 AND is_active = TRUE
       RETURNING id, table_number, name, qr_token, qr_enabled, qr_updated_at`,
      [newToken, tableId, companyId]
    );
    if (res.rows.length === 0) {
      throw new DigitalMenuError('Table not found.', 'TABLE_NOT_FOUND', 404);
    }

    // Invalidate prior unapproved guest sessions bound to old QR token
    await client.query(
      `UPDATE qr_guest_sessions
       SET is_active = FALSE
       WHERE table_id = $1 AND company_id = $2 AND authorized_table_session_id IS NULL`,
      [tableId, companyId]
    );

    await recordAuditEvent({
      companyId,
      userId,
      action: 'TABLE_QR_REGENERATED',
      entityType: 'RESTAURANT_TABLE',
      entityId: tableId,
      newValues: { tableNumber: res.rows[0].table_number }
    }, client);

    await client.query('COMMIT');
    return {
      id: res.rows[0].id,
      tableNumber: res.rows[0].table_number,
      qrToken: res.rows[0].qr_token,
      qrEnabled: Boolean(res.rows[0].qr_enabled),
      qrUpdatedAt: res.rows[0].qr_updated_at
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function renderQrCode(targetUrl, format = 'png') {
  if (format === 'svg') {
    return QRCode.toString(targetUrl, { type: 'svg', margin: 2, width: 360 });
  }
  return QRCode.toBuffer(targetUrl, { type: 'png', margin: 2, width: 512, errorCorrectionLevel: 'M' });
}

// ============================================================================
// 2. PUBLIC CUSTOMER DIGITAL MENU & ORDER REQUESTS
// ============================================================================

async function resolveTableRowByToken(tableToken, dbPool = pool) {
  if (!tableToken || typeof tableToken !== 'string' || tableToken.length < 8) {
    throw new DigitalMenuError('Invalid QR code.', 'QR_INVALID', 404);
  }
  const res = await dbPool.query(
    `SELECT t.id, t.company_id, t.table_number, t.name, t.is_active,
            COALESCE(t.billing_group_count, 1)::INT AS billing_group_count,
            COALESCE(t.qr_enabled, TRUE) AS qr_enabled,
            c.trade_name, c.legal_name,
            s.digital_ordering_enabled, s.browse_only_mode,
            s.brand_name, s.logo_url AS custom_logo_url,
            s.ordering_instructions, s.pending_request_expiry_minutes,
            s.call_waiter_enabled, s.call_waiter_message, s.call_waiter_cooldown_seconds
     FROM restaurant_tables t
     JOIN companies c ON c.id = t.company_id
     LEFT JOIN digital_menu_settings s ON s.company_id = t.company_id
     WHERE t.qr_token = $1`,
    [tableToken.trim()]
  );

  if (res.rows.length === 0 || !res.rows[0].is_active) {
    throw new DigitalMenuError('This table QR code is invalid or expired. Please scan the QR code on your table.', 'QR_INVALID', 404);
  }

  const row = res.rows[0];
  if (!row.qr_enabled) {
    throw new DigitalMenuError('Digital menu ordering is currently disabled for this table.', 'QR_DISABLED', 403);
  }

  return row;
}

async function resolveTableByQrToken(tableToken, guestToken = null, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  await expireStaleRequests(row.company_id, dbPool);

  let currentGuest = null;
  if (guestToken && typeof guestToken === 'string') {
    try {
      currentGuest = await validateGuestSession(row, guestToken, dbPool);
      await dbPool.query(
        `UPDATE qr_guest_sessions
         SET last_seen_at = CURRENT_TIMESTAMP,
             expires_at = GREATEST(expires_at, CURRENT_TIMESTAMP + INTERVAL '12 hours')
         WHERE id = $1`,
        [currentGuest.id]
      );
    } catch {
      currentGuest = null;
    }
  }

  const groupsRes = await dbPool.query(
    `SELECT g.id, g.group_index, g.group_suffix, g.display_label,
            ts.id AS active_session_id,
            ts.status AS active_session_status,
            req.id AS reserved_request_id,
            req.qr_guest_session_id AS reserved_guest_session_id
     FROM table_billing_groups g
     LEFT JOIN table_sessions ts
       ON ts.billing_group_id = g.id AND ts.company_id = g.company_id AND ts.closed_at IS NULL
     LEFT JOIN qr_order_requests req
       ON req.requested_billing_group_id = g.id
      AND req.company_id = g.company_id
      AND req.is_initial_reservation = TRUE
      AND req.status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
      AND req.expires_at > CURRENT_TIMESTAMP
     WHERE g.table_id = $1 AND g.company_id = $2 AND g.is_active = TRUE
     ORDER BY g.group_index ASC`,
    [row.id, row.company_id]
  );

  const billingGroups = groupsRes.rows.map((g) => {
    let occupancyStatus = 'AVAILABLE';
    if (g.active_session_id) {
      occupancyStatus = g.active_session_status === 'BILL_REQUESTED' ? 'BILL_REQUESTED' : 'OCCUPIED';
    } else if (g.reserved_request_id) {
      occupancyStatus = 'RESERVED';
    }
    const isOwnSession = Boolean(
      currentGuest && (
        (currentGuest.authorized_table_session_id && g.active_session_id === currentGuest.authorized_table_session_id) ||
        (g.reserved_guest_session_id && g.reserved_guest_session_id === currentGuest.id)
      )
    );
    return {
      id: g.id,
      groupIndex: Number(g.group_index),
      groupSuffix: g.group_suffix,
      displayLabel: g.display_label,
      occupancyStatus,
      isAvailable: occupancyStatus === 'AVAILABLE',
      isOwnSession
    };
  });

  let restoredSession = null;
  if (currentGuest) {
    const authGroup = currentGuest.authorized_billing_group_id
      ? billingGroups.find((g) => g.id === currentGuest.authorized_billing_group_id)
      : null;
    const reqGroup = currentGuest.requested_billing_group_id
      ? billingGroups.find((g) => g.id === currentGuest.requested_billing_group_id)
      : null;
    const hasPendingRes = await dbPool.query(
      `SELECT id FROM qr_order_requests
       WHERE qr_guest_session_id = $1 AND company_id = $2
         AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
       LIMIT 1`,
      [currentGuest.id, row.company_id]
    );
    if (currentGuest.authorized_table_session_id || hasPendingRes.rows.length > 0) {
      restoredSession = {
        guestSessionId: currentGuest.id,
        guestToken,
        customerName: currentGuest.customer_name || null,
        tableNumber: row.table_number,
        tableName: row.name,
        billingGroupCount: Number(row.billing_group_count || 1),
        requestedBillingGroupId: currentGuest.requested_billing_group_id,
        requestedGroupLabel: reqGroup?.displayLabel || null,
        authorizedTableSessionId: currentGuest.authorized_table_session_id || null,
        authorizedBillingGroupId: currentGuest.authorized_billing_group_id || null,
        authorizedGroupLabel: authGroup?.displayLabel || null,
        sessionStatus: authGroup?.occupancyStatus || 'RESERVED'
      };
    }
  }

  return {
    brandName: row.brand_name || row.trade_name || row.legal_name || "Seri's Hub & 8it Cafe",
    logoUrl: row.custom_logo_url || row.logo_url || null,
    tableNumber: row.table_number,
    tableName: row.name,
    billingGroupCount: Number(row.billing_group_count || 1),
    billingGroups,
    restoredSession,
    digitalOrderingEnabled: row.digital_ordering_enabled !== null ? Boolean(row.digital_ordering_enabled) : true,
    browseOnlyMode: Boolean(row.browse_only_mode),
    orderingInstructions: row.ordering_instructions || 'Select your items and submit. A waiter will confirm your table before sending to the kitchen.',
    callWaiterEnabled: row.call_waiter_enabled !== null ? Boolean(row.call_waiter_enabled) : true,
    callWaiterMessage: row.call_waiter_message || 'Your waiter has been notified. Please wait, someone will assist you shortly.',
    callWaiterCooldownSeconds: Number(row.call_waiter_cooldown_seconds || 60)
  };
}

async function confirmCustomerTable(tableToken, { customerName = null, requestedBillingGroupId = null, existingGuestToken = null } = {}, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const cleanName = sanitizeCustomerName(customerName, { required: false });

  let validGroupId = null;
  let validGroupLabel = null;
  if (requestedBillingGroupId) {
    const gRes = await dbPool.query(
      `SELECT id, display_label FROM table_billing_groups
       WHERE id = $1 AND table_id = $2 AND company_id = $3 AND is_active = TRUE`,
      [requestedBillingGroupId, row.id, row.company_id]
    );
    if (gRes.rows.length === 0) {
      throw new DigitalMenuError('Selected subtable/group is invalid for this table.', 'INVALID_BILLING_GROUP', 400);
    }
    validGroupId = gRes.rows[0].id;
    validGroupLabel = gRes.rows[0].display_label;
  } else if (Number(row.billing_group_count || 1) === 1) {
    const gRes = await dbPool.query(
      `SELECT id, display_label FROM table_billing_groups
       WHERE table_id = $1 AND company_id = $2 AND is_active = TRUE
       ORDER BY group_index ASC LIMIT 1`,
      [row.id, row.company_id]
    );
    if (gRes.rows.length > 0) {
      validGroupId = gRes.rows[0].id;
      validGroupLabel = gRes.rows[0].display_label;
    }
  }

  // Reuse existing guest session ONLY if it belongs to this exact physical table, is active, and its authorized table session (if any) is still open
  if (existingGuestToken) {
    const existingHash = hashToken(existingGuestToken);
    const gsRes = await dbPool.query(
      `SELECT gs.id, gs.table_id, gs.customer_name, gs.requested_billing_group_id, gs.authorized_table_session_id,
              gs.authorized_billing_group_id, ts.closed_at
       FROM qr_guest_sessions gs
       LEFT JOIN table_sessions ts ON ts.id = gs.authorized_table_session_id
       WHERE gs.guest_token_hash = $1
         AND gs.table_id = $2
         AND gs.company_id = $3
         AND gs.is_active = TRUE
         AND gs.expires_at > CURRENT_TIMESTAMP`,
      [existingHash, row.id, row.company_id]
    );
    if (gsRes.rows.length > 0) {
      const gs = gsRes.rows[0];
      if (!gs.authorized_table_session_id || !gs.closed_at) {
        // Never allow an already-authorized guest to switch to a different occupied group
        const effectiveReqGroupId = gs.authorized_billing_group_id || validGroupId || gs.requested_billing_group_id;
        const effectiveName = cleanName || gs.customer_name || null;
        await dbPool.query(
          `UPDATE qr_guest_sessions
           SET requested_billing_group_id = COALESCE($1, requested_billing_group_id),
               customer_name = COALESCE($2, customer_name),
               last_seen_at = CURRENT_TIMESTAMP,
               expires_at = GREATEST(expires_at, CURRENT_TIMESTAMP + INTERVAL '12 hours')
           WHERE id = $3`,
          [gs.authorized_table_session_id ? gs.authorized_billing_group_id : validGroupId, cleanName, gs.id]
        );
        return {
          guestSessionId: gs.id,
          guestToken: existingGuestToken,
          customerName: effectiveName,
          tableNumber: row.table_number,
          tableName: row.name,
          billingGroupCount: Number(row.billing_group_count || 1),
          requestedBillingGroupId: effectiveReqGroupId,
          requestedGroupLabel: validGroupLabel,
          authorizedTableSessionId: gs.authorized_table_session_id || null,
          authorizedBillingGroupId: gs.authorized_billing_group_id || null
        };
      }
    }
  }

  // For a brand-new guest selecting a specific group, verify that group is currently AVAILABLE
  if (validGroupId) {
    const occRes = await dbPool.query(
      `SELECT
         (SELECT id FROM table_sessions WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL LIMIT 1) AS active_sess,
         (SELECT id FROM qr_order_requests WHERE requested_billing_group_id = $1 AND company_id = $2 AND is_initial_reservation = TRUE AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER') AND expires_at > CURRENT_TIMESTAMP LIMIT 1) AS reserved_req`,
      [validGroupId, row.company_id]
    );
    if (occRes.rows[0]?.active_sess || occRes.rows[0]?.reserved_req) {
      throw new DigitalMenuError(
        `${validGroupLabel || 'This seating group'} is currently occupied or reserved. Please choose another available group or ask your waiter.`,
        'GROUP_UNAVAILABLE',
        409
      );
    }
  }

  const rawGuestToken = generateOpaqueToken(24);
  const tokenHash = hashToken(rawGuestToken);
  const insRes = await dbPool.query(
    `INSERT INTO qr_guest_sessions (
       company_id, table_id, guest_token_hash, requested_billing_group_id, customer_name
     ) VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [row.company_id, row.id, tokenHash, validGroupId, cleanName]
  );

  if (cleanName) {
    await publishEventTx(dbPool, {
      companyId: row.company_id,
      eventType: 'table.updated',
      aggregateId: row.id,
      payload: {
        tableId: row.id,
        tableNumber: row.table_number,
        guestSessionId: insRes.rows[0].id,
        customerName: cleanName,
        requestedBillingGroupId: validGroupId,
        action: 'qr_visitor_named'
      }
    });
  }

  return {
    guestSessionId: insRes.rows[0].id,
    guestToken: rawGuestToken,
    customerName: cleanName,
    tableNumber: row.table_number,
    tableName: row.name,
    billingGroupCount: Number(row.billing_group_count || 1),
    requestedBillingGroupId: validGroupId,
    requestedGroupLabel: validGroupLabel,
    authorizedTableSessionId: null,
    authorizedBillingGroupId: null
  };
}

async function validateGuestSession(tableRow, guestToken, dbPool = pool) {
  if (!guestToken || typeof guestToken !== 'string') {
    throw new DigitalMenuError('Please confirm your table before ordering.', 'GUEST_SESSION_REQUIRED', 401);
  }
  const gsRes = await dbPool.query(
    `SELECT gs.id, gs.company_id, gs.table_id, gs.customer_name, gs.requested_billing_group_id,
            gs.authorized_table_session_id, gs.authorized_billing_group_id,
            ts.closed_at AS authorized_session_closed_at
     FROM qr_guest_sessions gs
     LEFT JOIN table_sessions ts ON ts.id = gs.authorized_table_session_id
     WHERE gs.guest_token_hash = $1
       AND gs.company_id = $2
       AND gs.table_id = $3
       AND gs.is_active = TRUE
       AND gs.expires_at > CURRENT_TIMESTAMP`,
    [hashToken(guestToken), tableRow.company_id, tableRow.id]
  );

  if (gsRes.rows.length === 0) {
    throw new DigitalMenuError('Your table session has expired. Please scan the table QR code again.', 'GUEST_SESSION_INVALID', 401);
  }

  const gs = gsRes.rows[0];
  if (gs.authorized_table_session_id && gs.authorized_session_closed_at) {
    await dbPool.query(`UPDATE qr_guest_sessions SET is_active = FALSE WHERE id = $1`, [gs.id]);
    throw new DigitalMenuError('Your table bill has been closed. Please scan the QR code again for a new order.', 'SESSION_CLOSED', 401);
  }

  return gs;
}

async function getPublicMenuCatalog(tableToken, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const [catRes, prodRes] = await Promise.all([
    dbPool.query(
      `SELECT id, name, description, display_order
       FROM categories
       WHERE company_id = $1 AND is_active = TRUE AND COALESCE(show_on_digital_menu, TRUE) = TRUE
       ORDER BY display_order ASC, name ASC`,
      [row.company_id]
    ),
    dbPool.query(
      `SELECT p.id, p.category_id, p.name, p.description, p.image_url,
              p.base_price, p.is_tax_inclusive, tr.rate_percentage,
              COALESCE(p.digital_menu_available, TRUE) AS available,
              COALESCE(p.digital_menu_display_order, 0) AS display_order,
              COALESCE(p.dietary_type, 'NONE') AS dietary_type
       FROM products p
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
       WHERE p.company_id = $1
         AND p.is_active = TRUE
         AND c.is_active = TRUE
         AND COALESCE(c.show_on_digital_menu, TRUE) = TRUE
         AND COALESCE(p.show_on_digital_menu, TRUE) = TRUE
       ORDER BY COALESCE(p.digital_menu_display_order, 0) ASC, p.name ASC`,
      [row.company_id]
    )
  ]);

  return {
    categories: catRes.rows.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description || '',
      displayOrder: Number(c.display_order || 0)
    })),
    products: prodRes.rows.map((p) => ({
      id: p.id,
      categoryId: p.category_id,
      name: p.name,
      description: p.description || '',
      imageUrl: p.image_url || null,
      price: Number(p.base_price).toFixed(2),
      isTaxInclusive: Boolean(p.is_tax_inclusive),
      taxRatePercentage: Number(p.rate_percentage || 0),
      available: Boolean(p.available),
      displayOrder: Number(p.display_order || 0),
      dietaryType: p.dietary_type || 'NONE'
    }))
  };
}

async function computeAuthoritativeOrderItems(dbClient, companyId, rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    throw new DigitalMenuError('Please select at least one item to order.', 'ITEMS_REQUIRED', 400);
  }
  if (rawItems.length > 50) {
    throw new DigitalMenuError('Too many distinct items in a single order.', 'VALIDATION_FAILED', 400);
  }

  const productIds = [...new Set(rawItems.map((i) => i.productId))];
  const prodRes = await dbClient.query(
    `SELECT p.id, p.name, p.base_price, p.is_tax_inclusive, p.is_active,
            COALESCE(p.show_on_digital_menu, TRUE) AS show_on_digital_menu,
            COALESCE(p.digital_menu_available, TRUE) AS digital_menu_available,
            tr.rate_percentage
     FROM products p
     LEFT JOIN tax_rates tr ON tr.id = p.tax_rate_id
     WHERE p.company_id = $1 AND p.id = ANY($2::uuid[])`,
    [companyId, productIds]
  );

  const prodMap = new Map(prodRes.rows.map((r) => [r.id, r]));
  let subtotalAmount = 0;
  let estimatedTaxAmount = 0;
  let totalAmount = 0;
  const resolvedItems = [];

  for (const item of rawItems) {
    const qty = parseInt(item.quantity, 10);
    if (!item.productId || isNaN(qty) || qty < 1 || qty > 50) {
      throw new DigitalMenuError('Each item must have a valid quantity between 1 and 50.', 'INVALID_QUANTITY', 400);
    }
    const prod = prodMap.get(item.productId);
    if (!prod || !prod.is_active || !prod.show_on_digital_menu) {
      throw new DigitalMenuError('One or more selected products are no longer on the digital menu.', 'PRODUCT_UNAVAILABLE', 400);
    }
    if (!prod.digital_menu_available) {
      throw new DigitalMenuError(`${prod.name} is currently sold out.`, 'PRODUCT_SOLD_OUT', 400);
    }

    const unitPrice = Number(prod.base_price);
    const ratePct = Number(prod.rate_percentage || 0);
    const lineGross = Math.round(unitPrice * qty * 100) / 100;
    let lineSubtotal = lineGross;
    let lineTax = 0;
    let lineTotal = lineGross;

    if (prod.is_tax_inclusive && ratePct > 0) {
      lineSubtotal = Math.round((lineGross / (1 + ratePct / 100)) * 100) / 100;
      lineTax = Math.round((lineGross - lineSubtotal) * 100) / 100;
    } else if (!prod.is_tax_inclusive && ratePct > 0) {
      lineTax = Math.round((lineGross * (ratePct / 100)) * 100) / 100;
      lineTotal = Math.round((lineGross + lineTax) * 100) / 100;
    }

    subtotalAmount = Math.round((subtotalAmount + lineSubtotal) * 100) / 100;
    estimatedTaxAmount = Math.round((estimatedTaxAmount + lineTax) * 100) / 100;
    totalAmount = Math.round((totalAmount + lineTotal) * 100) / 100;

    resolvedItems.push({
      productId: prod.id,
      productName: prod.name,
      unitPrice,
      quantity: qty,
      lineTotal,
      notes: item.notes ? String(item.notes).trim().slice(0, 200) : null
    });
  }

  return { resolvedItems, subtotalAmount, estimatedTaxAmount, totalAmount };
}

async function formatQrRequestById(requestId, companyId, dbClient) {
  const reqRes = await dbClient.query(
    `SELECT r.*, t.table_number, t.name AS table_name,
            gs.customer_name,
            rg.display_label AS requested_group_label,
            ag.display_label AS approved_group_label,
            u.full_name AS waiter_name
     FROM qr_order_requests r
     JOIN restaurant_tables t ON t.id = r.table_id
     JOIN qr_guest_sessions gs ON gs.id = r.qr_guest_session_id
     LEFT JOIN table_billing_groups rg ON rg.id = r.requested_billing_group_id
     LEFT JOIN table_billing_groups ag ON ag.id = r.approved_billing_group_id
     LEFT JOIN users u ON u.id = r.waiter_id
     WHERE r.id = $1 AND r.company_id = $2`,
    [requestId, companyId]
  );
  if (reqRes.rows.length === 0) return null;
  const r = reqRes.rows[0];
  const itemsRes = await dbClient.query(
    `SELECT id, product_id, product_name_snapshot, unit_price_snapshot, quantity, line_total, notes
     FROM qr_order_request_items
     WHERE request_id = $1
     ORDER BY created_at ASC`,
    [requestId]
  );

  return {
    id: r.id,
    companyId: r.company_id,
    tableId: r.table_id,
    tableNumber: r.table_number,
    tableName: r.table_name,
    guestSessionId: r.qr_guest_session_id,
    customerName: r.customer_name || null,
    requestedBillingGroupId: r.requested_billing_group_id,
    requestedGroupLabel: r.requested_group_label || null,
    approvedBillingGroupId: r.approved_billing_group_id,
    approvedGroupLabel: r.approved_group_label || null,
    approvedTableSessionId: r.approved_table_session_id,
    kotId: r.kot_id,
    status: r.status,
    specialInstructions: r.special_instructions || '',
    subtotalAmount: Number(r.subtotal_amount).toFixed(2),
    estimatedTaxAmount: Number(r.estimated_tax_amount).toFixed(2),
    totalAmount: Number(r.total_amount).toFixed(2),
    waiterId: r.waiter_id,
    waiterName: r.waiter_name || null,
    waiterNotes: r.waiter_notes || null,
    rejectionReason: r.rejection_reason || null,
    revisionCount: Number(r.revision_count || 0),
    source: 'QR_MENU',
    requestType: r.request_type || 'ORDER',
    isInitialReservation: Boolean(r.is_initial_reservation),
    expiresAt: r.expires_at,
    reviewedAt: r.reviewed_at,
    createdAt: r.created_at,
    items: itemsRes.rows.map((it) => ({
      id: it.id,
      productId: it.product_id,
      productName: it.product_name_snapshot,
      unitPrice: Number(it.unit_price_snapshot).toFixed(2),
      quantity: Number(it.quantity),
      lineTotal: Number(it.line_total).toFixed(2),
      notes: it.notes || ''
    }))
  };
}

async function submitCustomerOrderRequest(tableToken, guestToken, { requestedBillingGroupId = null, items = [], specialInstructions = '', idempotencyKey = null } = {}, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const orderingEnabled = row.digital_ordering_enabled !== null ? Boolean(row.digital_ordering_enabled) : true;
  if (!orderingEnabled || Boolean(row.browse_only_mode)) {
    throw new DigitalMenuError('Online ordering is currently disabled. Please place your order with a waiter.', 'ORDERING_DISABLED', 403);
  }

  const gs = await validateGuestSession(row, guestToken, dbPool);
  await expireStaleRequests(row.company_id, dbPool);

  if (gs.authorized_billing_group_id && requestedBillingGroupId && requestedBillingGroupId !== gs.authorized_billing_group_id) {
    throw new DigitalMenuError('You cannot submit orders to another billing group.', 'GROUP_FORBIDDEN', 403);
  }

  let effectiveGroupId = gs.authorized_billing_group_id || requestedBillingGroupId || gs.requested_billing_group_id || null;
  if (effectiveGroupId) {
    const gCheck = await dbPool.query(
      `SELECT id FROM table_billing_groups WHERE id = $1 AND table_id = $2 AND company_id = $3 AND is_active = TRUE`,
      [effectiveGroupId, row.id, row.company_id]
    );
    if (gCheck.rows.length === 0) {
      throw new DigitalMenuError('Selected subtable/group is invalid for this table.', 'INVALID_BILLING_GROUP', 400);
    }
  }

  const cleanIdemp = idempotencyKey ? String(idempotencyKey).trim().slice(0, 120) : null;
  if (cleanIdemp) {
    const dupRes = await dbPool.query(
      `SELECT id FROM qr_order_requests
       WHERE company_id = $1 AND qr_guest_session_id = $2 AND idempotency_key = $3`,
      [row.company_id, gs.id, cleanIdemp]
    );
    if (dupRes.rows.length > 0) {
      return formatQrRequestById(dupRes.rows[0].id, row.company_id, dbPool);
    }
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, row.company_id);

    // Re-lock guest session & check atomic billing-group reservation/occupancy
    const gsLockRes = await client.query(
      `SELECT gs.id, gs.authorized_table_session_id, gs.authorized_billing_group_id, ts.closed_at
       FROM qr_guest_sessions gs
       LEFT JOIN table_sessions ts ON ts.id = gs.authorized_table_session_id
       WHERE gs.id = $1 AND gs.company_id = $2 AND gs.is_active = TRUE
       FOR UPDATE OF gs`,
      [gs.id, row.company_id]
    );
    if (gsLockRes.rows.length === 0 || (gsLockRes.rows[0].authorized_table_session_id && gsLockRes.rows[0].closed_at)) {
      throw new DigitalMenuError('Your table session has expired or closed. Please scan the QR code again.', 'SESSION_CLOSED', 401);
    }

    let isInitialReservation = false;
    if (!gs.authorized_table_session_id && effectiveGroupId) {
      // Lock the billing group row to serialize concurrent claims on the same group
      const grpLock = await client.query(
        `SELECT id, display_label FROM table_billing_groups
         WHERE id = $1 AND table_id = $2 AND company_id = $3 AND is_active = TRUE
         FOR UPDATE`,
        [effectiveGroupId, row.id, row.company_id]
      );
      if (grpLock.rows.length === 0) {
        throw new DigitalMenuError('Selected subtable/group is invalid.', 'INVALID_BILLING_GROUP', 400);
      }

      const activeSessRes = await client.query(
        `SELECT id FROM table_sessions WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL LIMIT 1`,
        [effectiveGroupId, row.company_id]
      );
      if (activeSessRes.rows.length > 0) {
        throw new DigitalMenuError(
          `${grpLock.rows[0].display_label} is currently occupied. Please choose another available group or ask your waiter.`,
          'GROUP_OCCUPIED',
          409
        );
      }

      // Check if this guest already holds the initial reservation for this group
      const ownReservedRes = await client.query(
        `SELECT id, requested_billing_group_id FROM qr_order_requests
         WHERE qr_guest_session_id = $1 AND company_id = $2
           AND is_initial_reservation = TRUE
           AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
           AND expires_at > CURRENT_TIMESTAMP
         LIMIT 1`,
        [gs.id, row.company_id]
      );

      if (ownReservedRes.rows.length > 0) {
        if (ownReservedRes.rows[0].requested_billing_group_id !== effectiveGroupId) {
          throw new DigitalMenuError('You already have a pending order for another seating group.', 'GROUP_CONFLICT', 409);
        }
        isInitialReservation = false;
      } else {
        const otherReservedRes = await client.query(
          `SELECT id FROM qr_order_requests
           WHERE requested_billing_group_id = $1 AND company_id = $2
             AND is_initial_reservation = TRUE
             AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
             AND expires_at > CURRENT_TIMESTAMP
           LIMIT 1`,
          [effectiveGroupId, row.company_id]
        );
        if (otherReservedRes.rows.length > 0) {
          throw new DigitalMenuError(
            `${grpLock.rows[0].display_label} is currently reserved and awaiting waiter approval. Please choose another available group.`,
            'GROUP_RESERVED',
            409
          );
        }
        isInitialReservation = true;
      }
    }

    const { resolvedItems, subtotalAmount, estimatedTaxAmount, totalAmount } =
      await computeAuthoritativeOrderItems(client, row.company_id, items);

    const expiryMinutes = Number(row.pending_request_expiry_minutes || 30);
    const requestId = crypto.randomUUID();
    const cleanInstructions = specialInstructions ? String(specialInstructions).trim().slice(0, 400) : null;

    await client.query(
      `INSERT INTO qr_order_requests (
         id, company_id, table_id, qr_guest_session_id, requested_billing_group_id,
         idempotency_key, status, special_instructions, subtotal_amount, estimated_tax_amount, total_amount,
         is_initial_reservation, request_type, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING_APPROVAL', $7, $8, $9, $10, $11, 'ORDER', CURRENT_TIMESTAMP + ($12 || ' minutes')::INTERVAL)`,
      [
        requestId,
        row.company_id,
        row.id,
        gs.id,
        effectiveGroupId,
        cleanIdemp,
        cleanInstructions,
        subtotalAmount,
        estimatedTaxAmount,
        totalAmount,
        isInitialReservation,
        String(expiryMinutes)
      ]
    );

    await client.query(
      `UPDATE qr_guest_sessions
       SET last_seen_at = CURRENT_TIMESTAMP,
           expires_at = GREATEST(expires_at, CURRENT_TIMESTAMP + INTERVAL '12 hours')
       WHERE id = $1`,
      [gs.id]
    );

    for (const it of resolvedItems) {
      await client.query(
        `INSERT INTO qr_order_request_items (
           request_id, company_id, product_id, product_name_snapshot, unit_price_snapshot, quantity, line_total, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [requestId, row.company_id, it.productId, it.productName, it.unitPrice, it.quantity, it.lineTotal, it.notes]
      );
    }

    const grpLabelRes = effectiveGroupId
      ? await client.query(`SELECT display_label FROM table_billing_groups WHERE id = $1`, [effectiveGroupId])
      : null;
    const groupLabel = grpLabelRes?.rows?.[0]?.display_label || null;

    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'digital_order.created',
      aggregateId: requestId,
      payload: {
        requestId,
        tableId: row.id,
        tableNumber: row.table_number,
        requestedBillingGroupId: effectiveGroupId,
        groupLabel,
        customerName: gs.customer_name || null,
        totalAmount: totalAmount.toFixed(2)
      }
    });

    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'table.updated',
      aggregateId: row.id,
      payload: { tableId: row.id, billingGroupId: effectiveGroupId, action: 'qr_reserved' }
    });
    await recordReplicaDeltaTx(client, {
      companyId: row.company_id,
      entityType: 'DIGITAL_ORDER',
      entityId: requestId,
      payload: { requestId, tableId: row.id, billingGroupId: effectiveGroupId, status: 'PENDING_APPROVAL' }
    });

    await client.query('COMMIT');
    return formatQrRequestById(requestId, row.company_id, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      if (err.constraint === 'uq_qr_initial_reservation_per_group' || String(err.message || '').includes('uq_qr_initial_reservation_per_group')) {
        throw new DigitalMenuError(
          'This seating group was just reserved by another customer. Please choose another available group.',
          'GROUP_RESERVED',
          409
        );
      }
      if (cleanIdemp) {
        const dupRes = await dbPool.query(
          `SELECT id FROM qr_order_requests WHERE company_id = $1 AND qr_guest_session_id = $2 AND idempotency_key = $3`,
          [row.company_id, gs.id, cleanIdemp]
        );
        if (dupRes.rows.length > 0) {
          return formatQrRequestById(dupRes.rows[0].id, row.company_id, dbPool);
        }
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

async function requestJoinOccupiedGroup(tableToken, guestToken, { billingGroupId, note = '' } = {}, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const gs = await validateGuestSession(row, guestToken, dbPool);
  if (!billingGroupId) {
    throw new DigitalMenuError('Please select the seating group you wish to join.', 'VALIDATION_FAILED', 400);
  }

  const grpRes = await dbPool.query(
    `SELECT g.id, g.display_label, ts.id AS active_session_id
     FROM table_billing_groups g
     JOIN table_sessions ts ON ts.billing_group_id = g.id AND ts.company_id = g.company_id AND ts.closed_at IS NULL
     WHERE g.id = $1 AND g.table_id = $2 AND g.company_id = $3 AND g.is_active = TRUE`,
    [billingGroupId, row.id, row.company_id]
  );
  if (grpRes.rows.length === 0) {
    throw new DigitalMenuError('No active dining session found for the selected group.', 'SESSION_NOT_FOUND', 404);
  }

  const existingJoin = await dbPool.query(
    `SELECT id FROM qr_order_requests
     WHERE qr_guest_session_id = $1 AND company_id = $2
       AND request_type = 'JOIN_SESSION'
       AND requested_billing_group_id = $3
       AND status = 'PENDING_APPROVAL'`,
    [gs.id, row.company_id, billingGroupId]
  );
  if (existingJoin.rows.length > 0) {
    return formatQrRequestById(existingJoin.rows[0].id, row.company_id, dbPool);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, row.company_id);
    const requestId = crypto.randomUUID();
    const expiryMinutes = Number(row.pending_request_expiry_minutes || 30);
    await client.query(
      `INSERT INTO qr_order_requests (
         id, company_id, table_id, qr_guest_session_id, requested_billing_group_id, approved_table_session_id,
         status, special_instructions, subtotal_amount, estimated_tax_amount, total_amount,
         is_initial_reservation, request_type, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING_APPROVAL', $7, 0, 0, 0, FALSE, 'JOIN_SESSION', CURRENT_TIMESTAMP + ($8 || ' minutes')::INTERVAL)`,
      [
        requestId,
        row.company_id,
        row.id,
        gs.id,
        billingGroupId,
        grpRes.rows[0].active_session_id,
        note ? String(note).trim().slice(0, 200) : 'Customer requested to link phone to active group',
        String(expiryMinutes)
      ]
    );
    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'digital_order.created',
      aggregateId: requestId,
      payload: { requestId, tableId: row.id, tableNumber: row.table_number, requestedBillingGroupId: billingGroupId, requestType: 'JOIN_SESSION' }
    });
    await client.query('COMMIT');
    return formatQrRequestById(requestId, row.company_id, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function expireStaleRequests(companyId, dbPool = pool) {
  await dbPool.query(
    `UPDATE qr_order_requests
     SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1
       AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER')
       AND expires_at < CURRENT_TIMESTAMP`,
    [companyId]
  );
}

async function getCustomerSessionDetails(tableToken, guestToken, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const gs = await validateGuestSession(row, guestToken, dbPool);
  await expireStaleRequests(row.company_id, dbPool);

  await dbPool.query(
    `UPDATE qr_guest_sessions
     SET last_seen_at = CURRENT_TIMESTAMP,
         expires_at = GREATEST(expires_at, CURRENT_TIMESTAMP + INTERVAL '12 hours')
     WHERE id = $1`,
    [gs.id]
  );

  const reqsRes = await dbPool.query(
    `SELECT id FROM qr_order_requests
     WHERE company_id = $1 AND qr_guest_session_id = $2
     ORDER BY created_at DESC
     LIMIT 30`,
    [row.company_id, gs.id]
  );

  const orders = [];
  for (const r of reqsRes.rows) {
    const formatted = await formatQrRequestById(r.id, row.company_id, dbPool);
    if (formatted) orders.push(formatted);
  }

  let currentBill = null;
  let authorizedGroupLabel = null;
  let sessionStatus = null;

  if (gs.authorized_table_session_id) {
    const tableDetails = await getTableById(row.company_id, row.id, dbPool, {
      billingGroupId: gs.authorized_billing_group_id,
      sessionId: gs.authorized_table_session_id
    });
    const activeSess = tableDetails?.activeSession;
    if (activeSess && activeSess.id === gs.authorized_table_session_id) {
      authorizedGroupLabel = activeSess.groupLabel || tableDetails.name;
      sessionStatus = activeSess.status;
      currentBill = {
        tableSessionId: activeSess.id,
        billingGroupId: activeSess.billingGroupId || gs.authorized_billing_group_id,
        groupLabel: authorizedGroupLabel,
        status: activeSess.status,
        subtotal: Number(activeSess.subtotal || 0).toFixed(2),
        taxAmount: Number(activeSess.taxAmount || 0).toFixed(2),
        discountAmount: Number(activeSess.discountAmount || 0).toFixed(2),
        grandTotal: Number(activeSess.totalAmount || 0).toFixed(2),
        items: (activeSess.items || []).map((it) => ({
          id: it.id,
          productId: it.productId,
          productName: it.productName,
          quantity: Number(it.quantity),
          unitPrice: Number(it.unitPrice).toFixed(2),
          lineTotal: Number(it.lineTotal).toFixed(2),
          kotBatchNumber: it.kotBatchNumber || null
        }))
      };
    }
  }

  return {
    session: {
      guestSessionId: gs.id,
      customerName: gs.customer_name || null,
      tableNumber: row.table_number,
      tableName: row.name,
      authorizedTableSessionId: gs.authorized_table_session_id || null,
      authorizedBillingGroupId: gs.authorized_billing_group_id || null,
      authorizedGroupLabel,
      requestedBillingGroupId: gs.requested_billing_group_id || null,
      sessionStatus
    },
    currentBill,
    orders
  };
}

async function confirmRevisedCustomerOrder(tableToken, guestToken, requestId, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const gs = await validateGuestSession(row, guestToken, dbPool);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, row.company_id);
    const reqRes = await client.query(
      `SELECT id, status FROM qr_order_requests
       WHERE id = $1 AND company_id = $2 AND qr_guest_session_id = $3
       FOR UPDATE`,
      [requestId, row.company_id, gs.id]
    );
    if (reqRes.rows.length === 0) {
      throw new DigitalMenuError('Order request not found.', 'REQUEST_NOT_FOUND', 404);
    }
    if (reqRes.rows[0].status !== 'REVISION_PENDING_CUSTOMER') {
      throw new DigitalMenuError('Order does not have a pending revision to confirm.', 'INVALID_STATUS', 400);
    }

    await client.query(
      `UPDATE qr_order_requests
       SET status = 'PENDING_APPROVAL', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [requestId]
    );

    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'digital_order.created',
      aggregateId: requestId,
      payload: { requestId, tableId: row.id, tableNumber: row.table_number, customerConfirmedRevision: true }
    });

    await client.query('COMMIT');
    return formatQrRequestById(requestId, row.company_id, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function cancelCustomerOrderRequest(tableToken, guestToken, requestId, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const gs = await validateGuestSession(row, guestToken, dbPool);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, row.company_id);
    const reqRes = await client.query(
      `SELECT id, status FROM qr_order_requests
       WHERE id = $1 AND company_id = $2 AND qr_guest_session_id = $3
       FOR UPDATE`,
      [requestId, row.company_id, gs.id]
    );
    if (reqRes.rows.length === 0) {
      throw new DigitalMenuError('Order request not found.', 'REQUEST_NOT_FOUND', 404);
    }
    if (!['PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER'].includes(reqRes.rows[0].status)) {
      throw new DigitalMenuError('Only pending orders can be cancelled by the customer.', 'INVALID_STATUS', 400);
    }

    await client.query(
      `UPDATE qr_order_requests
       SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [requestId]
    );

    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'digital_order.updated',
      aggregateId: requestId,
      payload: { requestId, guestSessionId: gs.id, status: 'CANCELLED', tableId: row.id }
    });

    await client.query('COMMIT');
    return formatQrRequestById(requestId, row.company_id, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

// ============================================================================
// 3. WAITER PANEL — INCOMING DIGITAL ORDERS & APPROVAL WORKFLOW
// ============================================================================

function assertWaiterCanApprove(userRole) {
  const role = normalizeRole(userRole || '');
  if (role !== 'WAITER') {
    throw new DigitalMenuError('Only authorized waiters may approve, revise, or reject digital menu orders.', 'FORBIDDEN', 403);
  }
}

async function listWaiterIncomingOrders(companyId, { status = null, includeHistory = false } = {}, dbPool = pool) {
  await expireStaleRequests(companyId, dbPool);
  const params = [companyId];
  let whereExtra = '';
  if (status) {
    params.push(status);
    whereExtra = `AND r.status = $2`;
  } else if (includeHistory) {
    whereExtra = `AND (r.status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER') OR r.created_at >= CURRENT_TIMESTAMP - INTERVAL '24 hours')`;
  } else {
    whereExtra = `AND (
      (r.status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER') AND (ts.id IS NULL OR ts.closed_at IS NULL))
      OR (r.status = 'APPROVED' AND ts.id IS NOT NULL AND ts.closed_at IS NULL)
    )`;
  }

  const res = await dbPool.query(
    `SELECT r.id FROM qr_order_requests r
     LEFT JOIN table_sessions ts ON ts.id = r.approved_table_session_id
     WHERE r.company_id = $1 ${whereExtra}
     ORDER BY
       CASE WHEN r.status = 'PENDING_APPROVAL' THEN 0 WHEN r.status = 'REVISION_PENDING_CUSTOMER' THEN 1 ELSE 2 END,
       r.created_at DESC
     LIMIT 50`,
    params
  );

  const list = [];
  for (const r of res.rows) {
    const formatted = await formatQrRequestById(r.id, companyId, dbPool);
    if (formatted) list.push(formatted);
  }
  return list;
}

async function approveQrOrderRequest(companyId, waiterId, waiterRole, requestId, { billingGroupId = null, notes = null } = {}, dbPool = pool) {
  assertWaiterCanApprove(waiterRole);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Lock the QR order request row to prevent concurrent duplicate waiter approvals
    const reqRes = await client.query(
      `SELECT r.*, t.table_number, COALESCE(t.billing_group_count, 1)::INT AS billing_group_count,
              gs.authorized_table_session_id AS guest_auth_session_id,
              gs.authorized_billing_group_id AS guest_auth_group_id,
              gs.customer_name AS guest_customer_name
       FROM qr_order_requests r
       JOIN restaurant_tables t ON t.id = r.table_id
       JOIN qr_guest_sessions gs ON gs.id = r.qr_guest_session_id
       WHERE r.id = $1 AND r.company_id = $2
       FOR UPDATE OF r`,
      [requestId, companyId]
    );

    if (reqRes.rows.length === 0) {
      throw new DigitalMenuError('Digital order request not found.', 'REQUEST_NOT_FOUND', 404);
    }

    const reqRow = reqRes.rows[0];
    if (reqRow.status !== 'PENDING_APPROVAL') {
      throw new DigitalMenuError(
        `This order request is already ${reqRow.status.toLowerCase().replace(/_/g, ' ')}.`,
        'ALREADY_PROCESSED',
        409
      );
    }

    if (new Date(reqRow.expires_at).getTime() < Date.now()) {
      await client.query(`UPDATE qr_order_requests SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [requestId]);
      await client.query('COMMIT');
      throw new DigitalMenuError('This order request has expired.', 'REQUEST_EXPIRED', 400);
    }

    // 2. Resolve billing group (waiter selection > guest authorized group > requested group > single group)
    const targetGroupId = billingGroupId || reqRow.guest_auth_group_id || reqRow.requested_billing_group_id || null;
    const groupsRes = await client.query(
      `SELECT id, display_label FROM table_billing_groups
       WHERE table_id = $1 AND company_id = $2 AND is_active = TRUE
       ORDER BY group_index ASC`,
      [reqRow.table_id, companyId]
    );

    let resolvedGroup = targetGroupId
      ? groupsRes.rows.find((g) => g.id === targetGroupId)
      : (groupsRes.rows.length === 1 ? groupsRes.rows[0] : null);

    if (!resolvedGroup) {
      throw new DigitalMenuError(
        `Table ${reqRow.table_number} has multiple billing groups. Please select a billing group before approving.`,
        'BILLING_GROUP_REQUIRED',
        400
      );
    }

    // 3. Handle JOIN_SESSION (waiter-verified device linking to an already-occupied group)
    if (reqRow.request_type === 'JOIN_SESSION') {
      const openSessRes = await client.query(
        `SELECT id FROM table_sessions
         WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL
         FOR UPDATE`,
        [resolvedGroup.id, companyId]
      );
      if (openSessRes.rows.length === 0) {
        throw new DigitalMenuError(`${resolvedGroup.display_label} does not have an active dining session to join.`, 'SESSION_NOT_FOUND', 409);
      }
      const activeSessionId = openSessRes.rows[0].id;
      if (reqRow.approved_table_session_id && reqRow.approved_table_session_id !== activeSessionId) {
        await client.query(
          `UPDATE qr_order_requests SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
          [requestId]
        );
        await client.query('COMMIT');
        throw new DigitalMenuError(
          'This phone-link request was for a previous session that has already closed.',
          'STALE_JOIN_REQUEST',
          409
        );
      }
      await client.query(
        `UPDATE qr_order_requests
         SET status = 'APPROVED',
             approved_billing_group_id = $1,
             approved_table_session_id = $2,
             waiter_id = $3,
             waiter_notes = $4,
             reviewed_at = CURRENT_TIMESTAMP,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5`,
        [resolvedGroup.id, activeSessionId, waiterId, notes || 'Phone linked by waiter', requestId]
      );
      await client.query(
        `UPDATE qr_guest_sessions
         SET authorized_table_session_id = $1,
             authorized_billing_group_id = $2,
             last_seen_at = CURRENT_TIMESTAMP,
             expires_at = GREATEST(expires_at, CURRENT_TIMESTAMP + INTERVAL '12 hours')
         WHERE id = $3 AND company_id = $4`,
        [activeSessionId, resolvedGroup.id, reqRow.qr_guest_session_id, companyId]
      );
      await publishEventTx(client, {
        companyId,
        eventType: 'digital_order.updated',
        aggregateId: requestId,
        tableSessionId: activeSessionId,
        payload: {
          requestId,
          guestSessionId: reqRow.qr_guest_session_id,
          status: 'APPROVED',
          requestType: 'JOIN_SESSION',
          tableId: reqRow.table_id,
          billingGroupId: resolvedGroup.id,
          groupLabel: resolvedGroup.display_label
        }
      });
      await client.query('COMMIT');
      return {
        request: await formatQrRequestById(requestId, companyId, dbPool),
        kot: null
      };
    }

    // 4. Load and re-validate items against live product availability & prices
    const reqItemsRes = await client.query(
      `SELECT product_id, quantity, notes
       FROM qr_order_request_items
       WHERE request_id = $1`,
      [requestId]
    );
    await computeAuthoritativeOrderItems(
      client,
      companyId,
      reqItemsRes.rows.map((i) => ({ productId: i.product_id, quantity: i.quantity, notes: i.notes }))
    );

    // 5. Find existing open session for this billing group or open a new session atomically
    let activeSessionId = null;
    const openSessRes = await client.query(
      `SELECT id FROM table_sessions
       WHERE billing_group_id = $1 AND company_id = $2 AND closed_at IS NULL
       FOR UPDATE`,
      [resolvedGroup.id, companyId]
    );

    if (openSessRes.rows.length > 0) {
      if (!reqRow.guest_auth_session_id || reqRow.guest_auth_session_id !== openSessRes.rows[0].id) {
        throw new DigitalMenuError(
          `${resolvedGroup.display_label} is already occupied by another customer session. Please assign this order to an available billing group.`,
          'GROUP_OCCUPIED',
          409
        );
      }
      activeSessionId = openSessRes.rows[0].id;
    } else {
      const opened = await openTableSession(
        companyId,
        reqRow.table_id,
        waiterId,
        {
          billingGroupId: resolvedGroup.id,
          guestCount: 2,
          notes: reqRow.special_instructions || null,
          customerName: reqRow.guest_customer_name || null,
          allowQrApproval: true
        },
        client
      );
      activeSessionId = opened.sessionId;
    }

    // 5. Add approved items to table session (if session was BILL_REQUESTED, reopen inside tx first)
    await client.query(
      `UPDATE table_sessions
       SET status = CASE WHEN status = 'BILL_REQUESTED' THEN 'OCCUPIED' ELSE status END,
           customer_name = COALESCE(customer_name, $3)
       WHERE id = $1 AND company_id = $2`,
      [activeSessionId, companyId, reqRow.guest_customer_name || null]
    );

    const itemsPayload = reqItemsRes.rows.map((it) => ({
      productId: it.product_id,
      quantity: it.quantity,
      notes: it.notes || reqRow.special_instructions || null
    }));

    await addOrUpdateTableItems(companyId, activeSessionId, waiterId, itemsPayload, client);

    // 6. Generate official KOT and durable kitchen print job (SOURCE: QR MENU)
    const kotResult = await sendKotForTableSession(
      companyId,
      activeSessionId,
      waiterId,
      `qr-approve-${requestId}`,
      client,
      { orderSource: 'QR_MENU' }
    );

    // 7. Mark QR order request APPROVED and bind customer guest session to this authorized table session
    await client.query(
      `UPDATE qr_order_requests
       SET status = 'APPROVED',
           approved_billing_group_id = $1,
           approved_table_session_id = $2,
           kot_id = $3,
           waiter_id = $4,
           waiter_notes = $5,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [resolvedGroup.id, activeSessionId, kotResult.kotId || null, waiterId, notes || null, requestId]
    );

    await client.query(
      `UPDATE qr_guest_sessions
       SET authorized_table_session_id = $1,
           authorized_billing_group_id = $2,
           last_seen_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND company_id = $4`,
      [activeSessionId, resolvedGroup.id, reqRow.qr_guest_session_id, companyId]
    );

    await recordAuditEvent({
      companyId,
      userId: waiterId,
      action: 'QR_ORDER_APPROVED',
      entityType: 'QR_ORDER_REQUEST',
      entityId: requestId,
      newValues: {
        tableId: reqRow.table_id,
        tableNumber: reqRow.table_number,
        billingGroupId: resolvedGroup.id,
        groupLabel: resolvedGroup.display_label,
        tableSessionId: activeSessionId,
        kotId: kotResult.kotId || null,
        kotNumber: kotResult.kotNumber || null
      }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'digital_order.updated',
      aggregateId: requestId,
      tableSessionId: activeSessionId,
      payload: {
        requestId,
        guestSessionId: reqRow.qr_guest_session_id,
        status: 'APPROVED',
        tableId: reqRow.table_id,
        billingGroupId: resolvedGroup.id,
        groupLabel: resolvedGroup.display_label,
        kotNumber: kotResult.kotNumber || null
      }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'DIGITAL_ORDER',
      entityId: requestId,
      payload: { requestId, status: 'APPROVED', tableSessionId: activeSessionId, kotNumber: kotResult.kotNumber || null }
    });

    await client.query('COMMIT');
    return {
      request: await formatQrRequestById(requestId, companyId, dbPool),
      kot: kotResult
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function reviseQrOrderRequest(companyId, waiterId, waiterRole, requestId, { items = [], waiterNotes = '' } = {}, dbPool = pool) {
  assertWaiterCanApprove(waiterRole);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    const reqRes = await client.query(
      `SELECT id, status, qr_guest_session_id, table_id
       FROM qr_order_requests
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [requestId, companyId]
    );
    if (reqRes.rows.length === 0) {
      throw new DigitalMenuError('Digital order request not found.', 'REQUEST_NOT_FOUND', 404);
    }
    const reqRow = reqRes.rows[0];
    if (!['PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER'].includes(reqRow.status)) {
      throw new DigitalMenuError('Only pending digital orders can be revised.', 'INVALID_STATUS', 400);
    }

    const { resolvedItems, subtotalAmount, estimatedTaxAmount, totalAmount } =
      await computeAuthoritativeOrderItems(client, companyId, items);

    await client.query(`DELETE FROM qr_order_request_items WHERE request_id = $1`, [requestId]);
    for (const it of resolvedItems) {
      await client.query(
        `INSERT INTO qr_order_request_items (
           request_id, company_id, product_id, product_name_snapshot, unit_price_snapshot, quantity, line_total, notes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [requestId, companyId, it.productId, it.productName, it.unitPrice, it.quantity, it.lineTotal, it.notes]
      );
    }

    await client.query(
      `UPDATE qr_order_requests
       SET status = 'REVISION_PENDING_CUSTOMER',
           subtotal_amount = $1,
           estimated_tax_amount = $2,
           total_amount = $3,
           waiter_id = $4,
           waiter_notes = $5,
           revision_count = revision_count + 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [subtotalAmount, estimatedTaxAmount, totalAmount, waiterId, waiterNotes ? String(waiterNotes).trim() : null, requestId]
    );

    await recordAuditEvent({
      companyId,
      userId: waiterId,
      action: 'QR_ORDER_REVISED',
      entityType: 'QR_ORDER_REQUEST',
      entityId: requestId,
      newValues: { totalAmount, waiterNotes }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'digital_order.updated',
      aggregateId: requestId,
      payload: {
        requestId,
        guestSessionId: reqRow.qr_guest_session_id,
        status: 'REVISION_PENDING_CUSTOMER',
        tableId: reqRow.table_id
      }
    });

    await client.query('COMMIT');
    return formatQrRequestById(requestId, companyId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function rejectQrOrderRequest(companyId, waiterId, waiterRole, requestId, { reason = '' } = {}, dbPool = pool) {
  assertWaiterCanApprove(waiterRole);
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new DigitalMenuError('A rejection reason is required.', 'VALIDATION_FAILED', 400);
  }

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    const reqRes = await client.query(
      `SELECT id, status, qr_guest_session_id, table_id
       FROM qr_order_requests
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [requestId, companyId]
    );
    if (reqRes.rows.length === 0) {
      throw new DigitalMenuError('Digital order request not found.', 'REQUEST_NOT_FOUND', 404);
    }
    const reqRow = reqRes.rows[0];
    if (!['PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER'].includes(reqRow.status)) {
      throw new DigitalMenuError('Only pending digital orders can be rejected.', 'INVALID_STATUS', 400);
    }

    await client.query(
      `UPDATE qr_order_requests
       SET status = 'REJECTED',
           rejection_reason = $1,
           waiter_id = $2,
           reviewed_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [cleanReason, waiterId, requestId]
    );

    await recordAuditEvent({
      companyId,
      userId: waiterId,
      action: 'QR_ORDER_REJECTED',
      entityType: 'QR_ORDER_REQUEST',
      entityId: requestId,
      newValues: { reason: cleanReason }
    }, client);

    await publishEventTx(client, {
      companyId,
      eventType: 'digital_order.updated',
      aggregateId: requestId,
      payload: {
        requestId,
        guestSessionId: reqRow.qr_guest_session_id,
        status: 'REJECTED',
        rejectionReason: cleanReason,
        tableId: reqRow.table_id
      }
    });

    await client.query('COMMIT');
    return formatQrRequestById(requestId, companyId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function listCustomerOrders(tableToken, guestToken, dbPool = pool) {
  const details = await getCustomerSessionDetails(tableToken, guestToken, dbPool);
  return details.orders;
}

// ============================================================================
// 4. WAITER SERVICE CALLS ("CALL WAITER")
// ============================================================================

async function expireStaleServiceCalls(companyId, dbPool = pool) {
  await dbPool.query(
    `UPDATE waiter_service_calls
     SET status = 'EXPIRED', updated_at = CURRENT_TIMESTAMP
     WHERE company_id = $1
       AND status IN ('PENDING', 'ACKNOWLEDGED')
       AND expires_at < CURRENT_TIMESTAMP`,
    [companyId]
  );
}

async function formatServiceCallById(callId, companyId, dbClient = pool) {
  const res = await dbClient.query(
    `SELECT sc.*, t.table_number, t.name AS table_name,
            bg.display_label AS group_label,
            ua.full_name AS acknowledged_by_name,
            ur.full_name AS resolved_by_name
     FROM waiter_service_calls sc
     JOIN restaurant_tables t ON t.id = sc.table_id
     LEFT JOIN table_billing_groups bg ON bg.id = sc.billing_group_id
     LEFT JOIN users ua ON ua.id = sc.acknowledged_by
     LEFT JOIN users ur ON ur.id = sc.resolved_by
     WHERE sc.id = $1 AND sc.company_id = $2`,
    [callId, companyId]
  );
  if (res.rows.length === 0) return null;
  const r = res.rows[0];
  return {
    id: r.id,
    companyId: r.company_id,
    tableId: r.table_id,
    tableNumber: r.table_number,
    tableName: r.table_name,
    qrGuestSessionId: r.qr_guest_session_id,
    tableSessionId: r.table_session_id,
    billingGroupId: r.billing_group_id,
    groupLabel: r.group_label || null,
    customerName: r.customer_name || null,
    status: r.status,
    acknowledgedBy: r.acknowledged_by,
    acknowledgedByName: r.acknowledged_by_name || null,
    acknowledgedAt: r.acknowledged_at,
    resolvedBy: r.resolved_by,
    resolvedByName: r.resolved_by_name || null,
    resolvedAt: r.resolved_at,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at
  };
}

async function requestWaiterServiceCall(tableToken, guestToken = null, { idempotencyKey = null } = {}, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  const callEnabled = row.call_waiter_enabled !== null ? Boolean(row.call_waiter_enabled) : true;
  if (!callEnabled) {
    throw new DigitalMenuError('Waiter call service is currently disabled.', 'CALL_WAITER_DISABLED', 403);
  }

  await expireStaleServiceCalls(row.company_id, dbPool);

  // Only attach session/group/name if guestToken is verified for this exact physical table
  let verifiedGuest = null;
  if (guestToken && typeof guestToken === 'string') {
    try {
      verifiedGuest = await validateGuestSession(row, guestToken, dbPool);
    } catch {
      verifiedGuest = null;
    }
  }

  const tableSessionId = verifiedGuest?.authorized_table_session_id || null;
  const billingGroupId = verifiedGuest?.authorized_billing_group_id || null;
  const customerName = verifiedGuest?.customer_name || null;
  const qrGuestSessionId = verifiedGuest?.id || null;
  const cooldownSec = Number(row.call_waiter_cooldown_seconds || 60);
  const confirmationMsg = row.call_waiter_message || 'Your waiter has been notified. Please wait, someone will assist you shortly.';

  const findExistingActive = async (client) => {
    if (tableSessionId) {
      return client.query(
        `SELECT id FROM waiter_service_calls
         WHERE table_session_id = $1 AND company_id = $2 AND status IN ('PENDING', 'ACKNOWLEDGED')
         LIMIT 1`,
        [tableSessionId, row.company_id]
      );
    }
    return client.query(
      `SELECT id FROM waiter_service_calls
       WHERE table_id = $1 AND table_session_id IS NULL AND company_id = $2 AND status IN ('PENDING', 'ACKNOWLEDGED')
       LIMIT 1`,
      [row.id, row.company_id]
    );
  };

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, row.company_id);

    // Cooldown check: also prevent rapid-fire resolved->new spam within cooldown window
    const existingRes = await findExistingActive(client);
    if (existingRes.rows.length > 0) {
      await client.query('COMMIT');
      const existingCall = await formatServiceCallById(existingRes.rows[0].id, row.company_id, dbPool);
      return {
        call: existingCall,
        alreadyActive: true,
        message: existingCall.status === 'ACKNOWLEDGED'
          ? 'Your waiter is on the way.'
          : confirmationMsg
      };
    }

    const recentCoolRes = await client.query(
      `SELECT created_at FROM waiter_service_calls
       WHERE table_id = $1 AND company_id = $2
         AND ($3::uuid IS NULL OR table_session_id = $3)
         AND created_at > CURRENT_TIMESTAMP - ($4 || ' seconds')::INTERVAL
       ORDER BY created_at DESC LIMIT 1`,
      [row.id, row.company_id, tableSessionId, String(cooldownSec)]
    );
    if (recentCoolRes.rows.length > 0) {
      const elapsed = Math.floor((Date.now() - new Date(recentCoolRes.rows[0].created_at).getTime()) / 1000);
      const remaining = Math.max(1, cooldownSec - elapsed);
      throw new DigitalMenuError(
        `A waiter was recently called. Please wait ${remaining}s before calling again.`,
        'CALL_WAITER_COOLDOWN',
        429
      );
    }

    const callId = crypto.randomUUID();
    const cleanIdemp = idempotencyKey ? String(idempotencyKey).trim().slice(0, 120) : null;
    await client.query(
      `INSERT INTO waiter_service_calls (
         id, company_id, table_id, qr_guest_session_id, table_session_id, billing_group_id,
         customer_name, status, idempotency_key, expires_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8, CURRENT_TIMESTAMP + INTERVAL '60 minutes')`,
      [callId, row.company_id, row.id, qrGuestSessionId, tableSessionId, billingGroupId, customerName, cleanIdemp]
    );

    const formatted = await formatServiceCallById(callId, row.company_id, client);
    await publishEventTx(client, {
      companyId: row.company_id,
      eventType: 'service_call.created',
      aggregateId: callId,
      tableSessionId,
      payload: formatted
    });

    await client.query('COMMIT');
    return {
      call: formatted,
      alreadyActive: false,
      message: confirmationMsg
    };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505') {
      const existingRes = await findExistingActive(dbPool);
      if (existingRes.rows.length > 0) {
        const existingCall = await formatServiceCallById(existingRes.rows[0].id, row.company_id, dbPool);
        return {
          call: existingCall,
          alreadyActive: true,
          message: existingCall.status === 'ACKNOWLEDGED'
            ? 'Your waiter is on the way.'
            : confirmationMsg
        };
      }
    }
    throw err;
  } finally {
    client.release();
  }
}

async function getCustomerServiceCallStatus(tableToken, guestToken = null, callId = null, dbPool = pool) {
  const row = await resolveTableRowByToken(tableToken, dbPool);
  await expireStaleServiceCalls(row.company_id, dbPool);

  let verifiedGuest = null;
  if (guestToken && typeof guestToken === 'string') {
    try { verifiedGuest = await validateGuestSession(row, guestToken, dbPool); } catch { verifiedGuest = null; }
  }

  let res;
  if (verifiedGuest?.authorized_table_session_id) {
    res = await dbPool.query(
      `SELECT id FROM waiter_service_calls
       WHERE table_session_id = $1 AND company_id = $2
         AND status IN ('PENDING', 'ACKNOWLEDGED')
       ORDER BY created_at DESC LIMIT 1`,
      [verifiedGuest.authorized_table_session_id, row.company_id]
    );
  } else if (callId) {
    res = await dbPool.query(
      `SELECT id FROM waiter_service_calls
       WHERE id = $1 AND table_id = $2 AND company_id = $3
       LIMIT 1`,
      [callId, row.id, row.company_id]
    );
  } else {
    res = await dbPool.query(
      `SELECT id FROM waiter_service_calls
       WHERE table_id = $1 AND table_session_id IS NULL AND company_id = $2
         AND status IN ('PENDING', 'ACKNOWLEDGED')
       ORDER BY created_at DESC LIMIT 1`,
      [row.id, row.company_id]
    );
  }

  if (res.rows.length === 0) return null;
  const formatted = await formatServiceCallById(res.rows[0].id, row.company_id, dbPool);
  if (!formatted) return null;
  if (!verifiedGuest) {
    return {
      id: formatted.id,
      tableNumber: formatted.tableNumber,
      status: formatted.status,
      acknowledgedByName: formatted.acknowledgedByName,
      createdAt: formatted.createdAt,
      updatedAt: formatted.updatedAt
    };
  }
  return formatted;
}

async function listWaiterServiceCalls(companyId, { status = null } = {}, dbPool = pool) {
  await expireStaleServiceCalls(companyId, dbPool);
  const params = [companyId];
  let whereExtra = `AND (status IN ('PENDING', 'ACKNOWLEDGED') OR created_at >= CURRENT_TIMESTAMP - INTERVAL '2 hours')`;
  if (status) {
    params.push(status);
    whereExtra = `AND status = $2`;
  }
  const res = await dbPool.query(
    `SELECT id FROM waiter_service_calls
     WHERE company_id = $1 ${whereExtra}
     ORDER BY
       CASE WHEN status = 'PENDING' THEN 0 WHEN status = 'ACKNOWLEDGED' THEN 1 ELSE 2 END,
       created_at ASC
     LIMIT 50`,
    params
  );
  const list = [];
  for (const r of res.rows) {
    const formatted = await formatServiceCallById(r.id, companyId, dbPool);
    if (formatted) list.push(formatted);
  }
  return list;
}

async function acknowledgeServiceCall(companyId, waiterId, waiterRole, callId, dbPool = pool) {
  assertWaiterCanApprove(waiterRole);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    const upd = await client.query(
      `UPDATE waiter_service_calls
       SET status = 'ACKNOWLEDGED',
           acknowledged_by = $1,
           acknowledged_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND company_id = $3 AND status = 'PENDING'
       RETURNING id`,
      [waiterId, callId, companyId]
    );
    if (upd.rows.length === 0) {
      const check = await client.query(
        `SELECT status FROM waiter_service_calls WHERE id = $1 AND company_id = $2`,
        [callId, companyId]
      );
      if (check.rows.length === 0) {
        throw new DigitalMenuError('Service call not found.', 'SERVICE_CALL_NOT_FOUND', 404);
      }
      throw new DigitalMenuError(
        `This service call is already ${check.rows[0].status.toLowerCase()}.`,
        'ALREADY_PROCESSED',
        409
      );
    }

    const formatted = await formatServiceCallById(callId, companyId, client);
    await publishEventTx(client, {
      companyId,
      eventType: 'service_call.updated',
      aggregateId: callId,
      tableSessionId: formatted.tableSessionId,
      payload: { ...formatted, guestSessionId: formatted.qrGuestSessionId }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'SERVICE_CALL',
      entityId: callId,
      payload: formatted
    });
    await client.query('COMMIT');
    return formatted;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function resolveServiceCall(companyId, waiterId, waiterRole, callId, dbPool = pool) {
  assertWaiterCanApprove(waiterRole);
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    const upd = await client.query(
      `UPDATE waiter_service_calls
       SET status = 'RESOLVED',
           resolved_by = $1,
           resolved_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $2 AND company_id = $3 AND status IN ('PENDING', 'ACKNOWLEDGED')
       RETURNING id`,
      [waiterId, callId, companyId]
    );
    if (upd.rows.length === 0) {
      const check = await client.query(
        `SELECT status FROM waiter_service_calls WHERE id = $1 AND company_id = $2`,
        [callId, companyId]
      );
      if (check.rows.length === 0) {
        throw new DigitalMenuError('Service call not found.', 'SERVICE_CALL_NOT_FOUND', 404);
      }
      throw new DigitalMenuError(
        `This service call is already ${check.rows[0].status.toLowerCase()}.`,
        'ALREADY_PROCESSED',
        409
      );
    }

    const formatted = await formatServiceCallById(callId, companyId, client);
    await publishEventTx(client, {
      companyId,
      eventType: 'service_call.updated',
      aggregateId: callId,
      tableSessionId: formatted.tableSessionId,
      payload: { ...formatted, guestSessionId: formatted.qrGuestSessionId }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'SERVICE_CALL',
      entityId: callId,
      payload: formatted
    });
    await client.query('COMMIT');
    return formatted;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  DigitalMenuError,
  getDigitalMenuSettings,
  updateDigitalMenuSettings,
  listDigitalMenuAdminCatalog,
  updateDigitalMenuItem,
  updateDigitalMenuCategory,
  listTableQrCodes,
  toggleTableQr,
  regenerateTableQr,
  renderQrCode,
  resolveTableRowByToken,
  validateGuestSession,
  resolveTableByQrToken,
  confirmCustomerTable,
  getPublicMenuCatalog,
  submitCustomerOrderRequest,
  requestJoinOccupiedGroup,
  getCustomerSessionDetails,
  listCustomerOrders,
  confirmRevisedCustomerOrder,
  cancelCustomerOrderRequest,
  listWaiterIncomingOrders,
  approveQrOrderRequest,
  reviseQrOrderRequest,
  rejectQrOrderRequest,
  requestWaiterServiceCall,
  getCustomerServiceCallStatus,
  listWaiterServiceCalls,
  acknowledgeServiceCall,
  resolveServiceCall
};
