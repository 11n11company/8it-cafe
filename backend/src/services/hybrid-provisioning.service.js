/**
 * Cafe Cloud POS - Cloud-to-Local Provisioning & Snapshot Verification Service
 * Generates scoped, checksum-verified outlet snapshots on the cloud server and
 * atomically applies them into the local gateway PostgreSQL database.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { HybridError } = require('./hybrid-gateway.service');

function stableStringify(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (val instanceof Date) return JSON.stringify(val.toISOString());
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(val[k])}`).join(',')}}`;
}

function computeSnapshotSha256(snapshot) {
  return crypto.createHash('sha256').update(stableStringify(snapshot)).digest('hex');
}

/**
 * Cloud-side: builds a consistent, outlet-scoped provisioning snapshot with checksum & record counts.
 */
async function buildCloudProvisioningSnapshot({ gateway, schemaVersion = '059' }, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');

    const companyRes = await client.query(`SELECT * FROM companies WHERE id = $1`, [gateway.companyId]);
    const outletRes = await client.query(`SELECT * FROM outlets WHERE id = $1 AND company_id = $2`, [gateway.outletId, gateway.companyId]);
    if (companyRes.rows.length === 0 || outletRes.rows.length === 0) {
      throw new HybridError('Company or outlet not found for provisioning.', 'OUTLET_NOT_FOUND', 404);
    }

    const cfgRes = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2`,
      [gateway.companyId, gateway.outletId]
    );
    const configVersion = Number(cfgRes.rows[0]?.config_version || 1);
    const invoiceSeriesPrefix = cfgRes.rows[0]?.invoice_series_prefix || null;

    const stockLocations = await client.query(
      `SELECT * FROM stock_locations WHERE company_id = $1 AND (outlet_id = $2 OR outlet_id IS NULL)`,
      [gateway.companyId, gateway.outletId]
    );
    const roles = await client.query(`SELECT * FROM roles`);
    const users = await client.query(
      `SELECT u.id, u.company_id, u.role_id, r.code AS role_code, u.username, u.full_name, u.email, u.is_active, u.token_version, u.created_at, u.updated_at
       FROM users u
       JOIN roles r ON r.id = u.role_id
       WHERE u.company_id = $1 AND u.is_active = TRUE`,
      [gateway.companyId]
    );
    const staffAuthorizations = await client.query(
      `SELECT * FROM offline_staff_authorizations WHERE gateway_id = $1`,
      [gateway.id]
    );
    const brands = await client.query(`SELECT * FROM brands WHERE company_id = $1`, [gateway.companyId]);
    const categories = await client.query(`SELECT * FROM categories WHERE company_id = $1`, [gateway.companyId]);
    const taxRates = await client.query(`SELECT * FROM tax_rates WHERE company_id = $1`, [gateway.companyId]);
    const products = await client.query(`SELECT * FROM products WHERE company_id = $1`, [gateway.companyId]);
    const restaurantTables = await client.query(`SELECT * FROM restaurant_tables WHERE company_id = $1`, [gateway.companyId]);
    const tableBillingGroups = await client.query(
      `SELECT tbg.* FROM table_billing_groups tbg
       JOIN restaurant_tables rt ON rt.id = tbg.table_id
       WHERE rt.company_id = $1`,
      [gateway.companyId]
    );
    const printers = await client.query(`SELECT * FROM printers WHERE company_id = $1`, [gateway.companyId]);
    const units = await client.query(`SELECT * FROM units_of_measurement WHERE company_id = $1`, [gateway.companyId]);
    const inventoryItems = await client.query(`SELECT * FROM inventory_items WHERE company_id = $1`, [gateway.companyId]);
    const productRecipes = await client.query(`SELECT * FROM product_recipes WHERE company_id = $1`, [gateway.companyId]);
    const recipeComponents = await client.query(
      `SELECT rc.* FROM recipe_components rc
       JOIN product_recipes pr ON pr.id = rc.recipe_id
       WHERE pr.company_id = $1`,
      [gateway.companyId]
    );
    const stockBalances = await client.query(`SELECT * FROM stock_balances WHERE company_id = $1`, [gateway.companyId]);
    const suppliers = await client.query(`SELECT * FROM suppliers WHERE company_id = $1`, [gateway.companyId]);
    const expenseCategories = await client.query(`SELECT * FROM expense_categories WHERE company_id = $1`, [gateway.companyId]);
    const invoiceSequences = await client.query(`SELECT * FROM invoice_sequences WHERE company_id = $1`, [gateway.companyId]);
    const invoicesRes = await client.query(
      `SELECT * FROM invoices
       WHERE company_id = $1 AND COALESCE(is_deleted, FALSE) = FALSE
       ORDER BY created_at ASC`,
      [gateway.companyId]
    );
    const invoiceIds = invoicesRes.rows.map((r) => r.id);
    const invoiceItemsRes = invoiceIds.length > 0
      ? await client.query(`SELECT * FROM invoice_items WHERE company_id = $1 AND invoice_id = ANY($2::uuid[])`, [gateway.companyId, invoiceIds])
      : { rows: [] };
    const paymentsRes = invoiceIds.length > 0
      ? await client.query(`SELECT * FROM payments WHERE company_id = $1 AND invoice_id = ANY($2::uuid[]) ORDER BY created_at ASC`, [gateway.companyId, invoiceIds])
      : { rows: [] };
    const refundVouchersRes = invoiceIds.length > 0
      ? await client.query(`SELECT * FROM refund_vouchers WHERE company_id = $1 AND invoice_id = ANY($2::uuid[]) ORDER BY created_at ASC`, [gateway.companyId, invoiceIds])
      : { rows: [] };
    const openSessionsRes = await client.query(
      `SELECT * FROM table_sessions WHERE company_id = $1 AND closed_at IS NULL ORDER BY created_at ASC`,
      [gateway.companyId]
    );
    const openSessionIds = openSessionsRes.rows.map((r) => r.id);
    const openSessionItemsRes = openSessionIds.length > 0
      ? await client.query(`SELECT * FROM table_order_items WHERE company_id = $1 AND session_id = ANY($2::uuid[]) ORDER BY created_at ASC`, [gateway.companyId, openSessionIds])
      : { rows: [] };
    const kotsRes = (openSessionIds.length > 0 || invoiceIds.length > 0)
      ? await client.query(
          `SELECT * FROM kots
           WHERE company_id = $1
             AND (
               ($2::uuid[] IS NOT NULL AND cardinality($2::uuid[]) > 0 AND table_session_id = ANY($2::uuid[]))
               OR ($3::uuid[] IS NOT NULL AND cardinality($3::uuid[]) > 0 AND invoice_id = ANY($3::uuid[]))
             )
           ORDER BY created_at ASC`,
          [gateway.companyId, openSessionIds, invoiceIds]
        )
      : { rows: [] };
    const kotIds = kotsRes.rows.map((r) => r.id);
    const kotItemsRes = kotIds.length > 0
      ? await client.query(`SELECT * FROM kot_items WHERE kot_id = ANY($1::uuid[])`, [kotIds])
      : { rows: [] };
    const cashierShiftsRes = await client.query(
      `SELECT * FROM cashier_shifts WHERE company_id = $1 AND status = 'OPEN' ORDER BY opened_at DESC`,
      [gateway.companyId]
    );
    const checkpointRes = await client.query(`SELECT * FROM sync_checkpoints WHERE gateway_id = $1`, [gateway.id]);

    const snapshot = {
      company: companyRes.rows[0],
      outlet: outletRes.rows[0],
      hybridConfig: cfgRes.rows[0] || null,
      invoiceSeriesPrefix,
      stockLocations: stockLocations.rows,
      roles: roles.rows,
      users: users.rows,
      staffAuthorizations: staffAuthorizations.rows,
      brands: brands.rows,
      categories: categories.rows,
      taxRates: taxRates.rows,
      products: products.rows,
      restaurantTables: restaurantTables.rows,
      tableBillingGroups: tableBillingGroups.rows,
      printers: printers.rows,
      unitsOfMeasurement: units.rows,
      inventoryItems: inventoryItems.rows,
      productRecipes: productRecipes.rows,
      recipeComponents: recipeComponents.rows,
      stockBalances: stockBalances.rows,
      suppliers: suppliers.rows,
      expenseCategories: expenseCategories.rows,
      invoiceSequences: invoiceSequences.rows,
      invoices: invoicesRes.rows,
      invoiceItems: invoiceItemsRes.rows,
      payments: paymentsRes.rows,
      refundVouchers: refundVouchersRes.rows,
      openTableSessions: openSessionsRes.rows,
      openTableSessionItems: openSessionItemsRes.rows,
      kots: kotsRes.rows,
      kotItems: kotItemsRes.rows,
      cashierShifts: cashierShiftsRes.rows,
      syncCheckpoint: checkpointRes.rows[0] || { last_contiguous_seq: 0, last_config_version: configVersion }
    };

    const recordCounts = {
      stockLocations: snapshot.stockLocations.length,
      users: snapshot.users.length,
      staffAuthorizations: snapshot.staffAuthorizations.length,
      brands: snapshot.brands.length,
      categories: snapshot.categories.length,
      taxRates: snapshot.taxRates.length,
      products: snapshot.products.length,
      restaurantTables: snapshot.restaurantTables.length,
      tableBillingGroups: snapshot.tableBillingGroups.length,
      printers: snapshot.printers.length,
      inventoryItems: snapshot.inventoryItems.length,
      productRecipes: snapshot.productRecipes.length,
      suppliers: snapshot.suppliers.length,
      expenseCategories: snapshot.expenseCategories.length,
      invoices: snapshot.invoices.length,
      payments: snapshot.payments.length,
      openTableSessions: snapshot.openTableSessions.length,
      kots: snapshot.kots.length,
      cashierShifts: snapshot.cashierShifts.length
    };

    const snapshotSha256 = computeSnapshotSha256(snapshot);
    await client.query('COMMIT');

    const snapRow = await dbPool.query(
      `INSERT INTO provisioning_snapshots (
         company_id, outlet_id, gateway_id, config_version, schema_version,
         snapshot_sha256, record_counts, status, completed_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'COMPLETED', clock_timestamp())
       RETURNING id`,
      [gateway.companyId, gateway.outletId, gateway.id, configVersion, schemaVersion, snapshotSha256, JSON.stringify(recordCounts)]
    );

    return {
      snapshotId: snapRow.rows[0].id,
      schemaVersion,
      configVersion,
      snapshotSha256,
      recordCounts,
      snapshot
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Local-gateway-side: validates checksum, tenant/outlet scope, and record counts,
 * then atomically hydrates the local PostgreSQL database.
 */
async function applyProvisioningSnapshotToLocalDb(
  { cloudBaseUrl, gateway, snapshotEnvelope },
  localPool = pool
) {
  const { schemaVersion, configVersion, snapshotSha256, recordCounts, snapshot } = snapshotEnvelope || {};
  if (!snapshot || !snapshotSha256) {
    throw new HybridError('Invalid or incomplete provisioning snapshot.', 'INVALID_SNAPSHOT', 400);
  }
  if (snapshot.company?.id !== gateway.companyId || snapshot.outlet?.id !== gateway.outletId) {
    throw new HybridError('Provisioning snapshot tenant/outlet mismatch.', 'TENANT_MISMATCH', 403);
  }

  const computedHash = computeSnapshotSha256(snapshot);
  if (computedHash !== snapshotSha256) {
    throw new HybridError('Provisioning snapshot checksum verification failed.', 'SNAPSHOT_CHECKSUM_MISMATCH', 422);
  }

  if (recordCounts) {
    if (
      Number(recordCounts.products) !== snapshot.products.length ||
      Number(recordCounts.restaurantTables) !== snapshot.restaurantTables.length ||
      Number(recordCounts.users) !== snapshot.users.length
    ) {
      throw new HybridError('Provisioning snapshot record count mismatch.', 'SNAPSHOT_COUNT_MISMATCH', 422);
    }
  }

  const client = await localPool.connect();
  try {
    await client.query('BEGIN');

    const c = snapshot.company;
    await client.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO UPDATE SET
         legal_name = EXCLUDED.legal_name,
         trade_name = EXCLUDED.trade_name,
         is_active = EXCLUDED.is_active`,
      [c.id, c.legal_name, c.trade_name, c.gstin, c.state_code, c.state_name, c.phone, c.address_line1, c.city, c.pincode, c.is_active]
    );

    const o = snapshot.outlet;
    await client.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
      [o.id, o.company_id, o.code, o.name, o.is_default, o.is_active]
    );

    for (const sl of snapshot.stockLocations || []) {
      await client.query(
        `INSERT INTO stock_locations (id, company_id, outlet_id, name, code, is_default, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
        [sl.id, sl.company_id, o.id, sl.name, sl.code, sl.is_default, sl.is_active]
      );
    }

    for (const r of snapshot.roles || []) {
      await client.query(
        `INSERT INTO roles (id, code, name, description, is_system)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT DO NOTHING`,
        [r.id, r.code, r.name, r.description || null, Boolean(r.is_system)]
      );
    }

    // Scoped active staff metadata (placeholder unusable password_hash; offline auth uses scoped PIN/token)
    for (const u of snapshot.users || []) {
      await client.query(
        `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, email, is_active, token_version)
         VALUES ($1, $2, $3, $4, '$2b$10$LOCALGATEWAYSCOPEDAUTHONLY00000000000000000000000000000', $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
           role_id = EXCLUDED.role_id,
           full_name = EXCLUDED.full_name,
           is_active = EXCLUDED.is_active,
           token_version = EXCLUDED.token_version`,
        [u.id, u.company_id, u.role_id, u.username, u.full_name, u.email, u.is_active, u.token_version]
      );
    }

    for (const b of snapshot.brands || []) {
      await client.query(
        `INSERT INTO brands (id, company_id, name, code, is_active)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
        [b.id, b.company_id, b.name, b.code, b.is_active]
      );
    }

    for (const cat of snapshot.categories || []) {
      await client.query(
        `INSERT INTO categories (id, company_id, brand_id, name, is_active)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, is_active = EXCLUDED.is_active`,
        [cat.id, cat.company_id, cat.brand_id, cat.name, cat.is_active]
      );
    }

    for (const tr of snapshot.taxRates || []) {
      await client.query(
        `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, rate_percentage = EXCLUDED.rate_percentage, is_active = EXCLUDED.is_active`,
        [tr.id, tr.company_id, tr.name, tr.rate_percentage, tr.cgst_rate || 0, tr.sgst_rate || 0, tr.igst_rate || 0, tr.is_active]
      );
    }

    for (const p of snapshot.products || []) {
      await client.query(
        `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           base_price = EXCLUDED.base_price,
           is_active = EXCLUDED.is_active`,
        [p.id, p.company_id, p.brand_id, p.category_id, p.tax_rate_id, p.sku, p.name, p.base_price, p.is_active]
      );
    }

    for (const t of snapshot.restaurantTables || []) {
      await client.query(
        `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, billing_group_count, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           billing_group_count = EXCLUDED.billing_group_count,
           is_active = EXCLUDED.is_active`,
        [t.id, t.company_id, t.table_number, t.name, t.capacity || 4, t.billing_group_count || 1, t.is_active]
      );
    }

    for (const pr of snapshot.printers || []) {
      await client.query(
        `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (id) DO UPDATE SET
           printer_name = EXCLUDED.printer_name,
           ip_address = EXCLUDED.ip_address,
           port = EXCLUDED.port,
           is_active = EXCLUDED.is_active`,
        [pr.id, pr.company_id, pr.printer_code, pr.printer_name, pr.printer_role, pr.ip_address, pr.port, pr.is_active]
      );
    }

    // Register local gateway identity & scoped staff authorizations
    await client.query(
      `INSERT INTO hybrid_gateways (
         id, company_id, outlet_id, device_identity, gateway_name,
         credential_hash, credential_status, authority_generation, protocol_version, is_active
       )
       VALUES ($1, $2, $3, $4, $5, 'LOCAL_NODE', 'ACTIVE', $6, 1, TRUE)
       ON CONFLICT (id) DO UPDATE SET authority_generation = EXCLUDED.authority_generation`,
      [gateway.id, gateway.companyId, gateway.outletId, gateway.deviceIdentity || 'LOCAL-GW', gateway.gatewayName || 'Local Gateway', gateway.authorityGeneration || 1]
    );

    for (const sa of snapshot.staffAuthorizations || []) {
      await client.query(
        `INSERT INTO offline_staff_authorizations (
           id, company_id, outlet_id, gateway_id, user_id, role_code, token_version,
           pin_hash_scoped, max_offline_until, is_revoked, revoked_at, last_online_verified_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (gateway_id, user_id) DO UPDATE SET
           role_code = EXCLUDED.role_code,
           token_version = EXCLUDED.token_version,
           pin_hash_scoped = COALESCE(EXCLUDED.pin_hash_scoped, offline_staff_authorizations.pin_hash_scoped),
           max_offline_until = EXCLUDED.max_offline_until,
           is_revoked = EXCLUDED.is_revoked,
           revoked_at = EXCLUDED.revoked_at`,
        [
          sa.id, sa.company_id, sa.outlet_id, gateway.id, sa.user_id, sa.role_code, sa.token_version,
          sa.pin_hash_scoped, sa.max_offline_until, sa.is_revoked, sa.revoked_at, sa.last_online_verified_at
        ]
      );
    }

    await client.query(
      `INSERT INTO local_gateway_state (
         id, gateway_id, company_id, outlet_id, gateway_name, cloud_base_url,
         authority_generation, invoice_series_prefix, last_config_version,
         last_applied_snapshot_sha256, last_provisioned_at
       )
       VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())
       ON CONFLICT (id) DO UPDATE SET
         gateway_id = EXCLUDED.gateway_id,
         company_id = EXCLUDED.company_id,
         outlet_id = EXCLUDED.outlet_id,
         gateway_name = EXCLUDED.gateway_name,
         cloud_base_url = EXCLUDED.cloud_base_url,
         authority_generation = EXCLUDED.authority_generation,
         invoice_series_prefix = EXCLUDED.invoice_series_prefix,
         last_config_version = EXCLUDED.last_config_version,
         last_applied_snapshot_sha256 = EXCLUDED.last_applied_snapshot_sha256,
         last_provisioned_at = clock_timestamp(),
         updated_at = clock_timestamp()`,
      [
        gateway.id,
        gateway.companyId,
        gateway.outletId,
        gateway.gatewayName || 'Local Gateway',
        cloudBaseUrl,
        Number(gateway.authorityGeneration || 1),
        snapshot.invoiceSeriesPrefix || null,
        Number(configVersion || 1),
        snapshotSha256
      ]
    );

    await client.query('COMMIT');
    return {
      applied: true,
      schemaVersion,
      configVersion,
      snapshotSha256,
      recordCounts
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  computeSnapshotSha256,
  buildCloudProvisioningSnapshot,
  applyProvisioningSnapshotToLocalDb
};
