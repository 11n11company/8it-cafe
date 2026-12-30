/**
 * Isolated Dual-Database E2E Runner:
 * Starts the actual 8it Cafe Express backend against an isolated PostgreSQL test DB
 * (migrations 001..060), seeds full POS/inventory/supplier/expense master data,
 * runs Kotlin RealCloudPostgresE2ETest against the live Node/PostgreSQL server,
 * and asserts actual persisted PostgreSQL rows across all financial & operational tables.
 */
const { spawn } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');

const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!dbUrl) {
  console.error('TEST_DATABASE_URL is required for real Kotlin-to-PostgreSQL E2E acceptance.');
  process.exit(2);
}

process.env.NODE_ENV = 'test';
process.env.ENABLE_HYBRID_ACTIVATION = 'true';

const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const {
  configureOutletHybridMode,
  createEnrollmentToken
} = require('../src/services/hybrid-gateway.service');
const { getSyncReconciliation } = require('../src/services/hybrid-sync.service');

async function main() {
  const pool = new Pool({ connectionString: dbUrl });
  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const outletId = crypto.randomUUID();
  const locId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const cashierId = crypto.randomUUID();
  const waiterId = crypto.randomUUID();
  const brandId = crypto.randomUUID();
  const catId = crypto.randomUUID();
  const taxId = crypto.randomUUID();
  const prodLatteId = crypto.randomUUID();
  const prodBunId = crypto.randomUUID();
  const tbl1Id = crypto.randomUUID();
  const tbl2Id = crypto.randomUUID();
  const kotPrinterId = crypto.randomUUID();
  const cashPrinterId = crypto.randomUUID();
  const invMilkId = crypto.randomUUID();
  const recipeId = crypto.randomUUID();
  const supplierId = crypto.randomUUID();
  const expCatId = crypto.randomUUID();

  await pool.query(
    `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
     VALUES ($1, $2, $3, $4, '29', 'Karnataka', '9999999920', '200 Church St', 'Bengaluru', '560001', TRUE)`,
    [companyId, `E2E Cafe ${suffix}`, `E2E Cafe ${suffix}`, `29E2E${companyId.slice(0, 6).toUpperCase()}1Z5`]
  );
  await pool.query(
    `INSERT INTO outlets (id, company_id, code, name, is_default, is_active)
     VALUES ($1, $2, 'MAIN', 'Main Outlet', TRUE, TRUE)`,
    [outletId, companyId]
  );
  await pool.query(
    `INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active)
     VALUES ($1, $2, $3, 'KITCHEN', 'Main Kitchen', TRUE, TRUE)`,
    [locId, companyId, outletId]
  );

  const adminRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
  const cashierRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
  const waiterRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;
  const hash = await bcrypt.hash('TestPass123!', 10);

  await pool.query(
    `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
     VALUES
       ($1, $4, $5, $8, $11, 'E2E Admin', TRUE, 1),
       ($2, $4, $6, $9, $11, 'E2E Cashier', TRUE, 1),
       ($3, $4, $7, $10, $11, 'E2E Waiter', TRUE, 1)`,
    [
      adminId, cashierId, waiterId, companyId,
      adminRole, cashierRole, waiterRole,
      `e2e_admin_${suffix}`, `e2e_cashier_${suffix}`, `e2e_waiter_${suffix}`, hash
    ]
  );

  await pool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
  await pool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Coffee', TRUE)`, [catId, companyId, brandId]);
  await pool.query(`INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`, [taxId, companyId]);
  await pool.query(
    `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_active)
     VALUES
       ($1, $3, $4, $5, $6, $7, 'Caffe Latte', 160.00, FALSE, TRUE),
       ($2, $3, $4, $5, $6, $8, 'Bun Maskah', 100.00, FALSE, TRUE)`,
    [prodLatteId, prodBunId, companyId, brandId, catId, taxId, `LAT-${suffix}`, `BUN-${suffix}`]
  );
  await pool.query(
    `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, billing_group_count, is_active)
     VALUES
       ($1, $3, 1, 'Table 1', 4, 1, TRUE),
       ($2, $3, 2, 'Table 2', 4, 1, TRUE)`,
    [tbl1Id, tbl2Id, companyId]
  );
  await pool.query(
    `INSERT INTO table_billing_groups (id, company_id, table_id, group_index, group_suffix, display_label, is_active)
     VALUES
       ($1, $5, $3, 1, '', 'Table 1', TRUE),
       ($2, $5, $4, 1, '', 'Table 2', TRUE)
     ON CONFLICT DO NOTHING`,
    [crypto.randomUUID(), crypto.randomUUID(), tbl1Id, tbl2Id, companyId]
  );
  await pool.query(
    `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, ip_address, port, is_active)
     VALUES
       ($1, $3, 'KIT-01', 'Kitchen Printer', 'KITCHEN_KOT', '127.0.0.1', 9100, TRUE),
       ($2, $3, 'REC-01', 'Receipt Printer', 'COUNTER_RECEIPT', '127.0.0.1', 9101, TRUE)`,
    [kotPrinterId, cashPrinterId, companyId]
  );
  const uomId = crypto.randomUUID();
  await pool.query(
    `INSERT INTO units_of_measurement (id, company_id, code, name, is_active) VALUES ($1, $2, 'ML', 'Milliliter', TRUE)`,
    [uomId, companyId]
  );
  await pool.query(
    `INSERT INTO inventory_items (id, company_id, uom_id, sku, name, item_type, current_cost, minimum_stock, is_active)
     VALUES ($1, $2, $3, $4, 'Milk', 'INGREDIENT', 0.06, 500, TRUE)`,
    [invMilkId, companyId, uomId, `MILK-${suffix}`]
  );
  await pool.query(
    `INSERT INTO stock_balances (id, company_id, inventory_item_id, location_id, quantity_on_hand, reserved_quantity, average_cost)
     VALUES ($1, $2, $3, $4, 2000, 0, 0.06)`,
    [crypto.randomUUID(), companyId, invMilkId, locId]
  );
  await pool.query(
    `INSERT INTO product_recipes (id, company_id, product_id, version, is_active) VALUES ($1, $2, $3, 1, TRUE)`,
    [recipeId, companyId, prodLatteId]
  );
  await pool.query(
    `INSERT INTO recipe_components (id, company_id, recipe_id, inventory_item_id, quantity, uom_id) VALUES ($1, $2, $3, $4, 200, $5)`,
    [crypto.randomUUID(), companyId, recipeId, invMilkId, uomId]
  );
  await pool.query(
    `INSERT INTO suppliers (id, company_id, name, code, is_active) VALUES ($1, $2, 'Daily Dairy', $3, TRUE)`,
    [supplierId, companyId, `SUP-${suffix}`]
  );
  await pool.query(
    `INSERT INTO expense_categories (id, company_id, code, name, expense_class, is_active) VALUES ($1, $2, $3, 'Dairy Supplies', 'OPERATING', TRUE)`,
    [expCatId, companyId, `EXP-${suffix}`]
  );

  await configureOutletHybridMode(companyId, outletId, { hybridModeEnabled: true, authorityMode: 'PROVISIONING', invoiceSeriesPrefix: 'G1' }, adminId, pool);
  const enrollment = await createEnrollmentToken(companyId, outletId, { gatewayName: 'Android CI Tablet', gatewayType: 'ANDROID_GATEWAY' }, adminId, pool);
  const adminToken = signAccessToken({ sub: adminId, username: `e2e_admin_${suffix}`, role: 'ADMIN', companyId, tokenVersion: 1 });

  // Enroll-ready offline staff authorizations will be bound once gateway enrolls, or pre-issue after enroll
  const app = createApp({ dbPool: pool });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const cloudUrl = `http://127.0.0.1:${server.address().port}`;
  console.log(`Started isolated Node/PostgreSQL cloud server at ${cloudUrl}`);

  try {
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(
        gradlew,
        [':app:testDebugUnitTest', '--tests', 'com.eightitcafe.printagent.gateway.RealCloudPostgresE2ETest'],
        {
          cwd: path.resolve(__dirname, '../../android-print-agent'),
          stdio: 'inherit',
          env: {
            ...process.env,
            E2E_CLOUD_URL: cloudUrl,
            E2E_COMPANY_ID: companyId,
            E2E_OUTLET_ID: outletId,
            E2E_ENROLLMENT_TOKEN: enrollment.enrollmentToken,
            E2E_ADMIN_TOKEN: adminToken,
            E2E_ADMIN_ID: adminId,
            E2E_CASHIER_ID: cashierId,
            E2E_WAITER_ID: waiterId,
            E2E_PROD_LATTE_ID: prodLatteId,
            E2E_PROD_BUN_ID: prodBunId,
            E2E_TBL1_ID: tbl1Id,
            E2E_TBL2_ID: tbl2Id,
            E2E_LOC_ID: locId,
            E2E_INV_MILK_ID: invMilkId,
            E2E_SUPPLIER_ID: supplierId,
            E2E_EXP_CAT_ID: expCatId
          }
        }
      );
      child.on('error', reject);
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (exitCode !== 0) {
      const fs = require('fs');
      const xmlPath = path.resolve(__dirname, '../../android-print-agent/app/build/test-results/testDebugUnitTest/TEST-com.eightitcafe.printagent.gateway.RealCloudPostgresE2ETest.xml');
      if (fs.existsSync(xmlPath)) console.error(fs.readFileSync(xmlPath, 'utf8'));
      process.exitCode = exitCode;
      return;
    }

    const invRes = await pool.query(`SELECT COUNT(*)::int AS c, COALESCE(SUM(grand_total),0)::numeric AS tot FROM invoices WHERE company_id = $1`, [companyId]);
    const payRes = await pool.query(`SELECT COUNT(*)::int AS c FROM payments WHERE company_id = $1`, [companyId]);
    const kotRes = await pool.query(`SELECT COUNT(*)::int AS c FROM kots WHERE company_id = $1`, [companyId]);
    const sessRes = await pool.query(`SELECT COUNT(*)::int AS c FROM table_sessions WHERE company_id = $1`, [companyId]);
    const refRes = await pool.query(`SELECT COUNT(*)::int AS c FROM refund_vouchers WHERE company_id = $1`, [companyId]);
    const expRes = await pool.query(`SELECT COUNT(*)::int AS c, MAX(attachment_sync_status) AS att FROM expenses WHERE company_id = $1`, [companyId]);
    const opRes = await pool.query(`SELECT COUNT(*)::int AS c FROM sync_applied_operations WHERE company_id = $1`, [companyId]);
    const rec = await getSyncReconciliation(companyId, outletId, pool);

    console.log('=== POSTGRES PERSISTENCE VERIFICATION ===');
    console.log({
      invoices: invRes.rows[0],
      payments: payRes.rows[0],
      kots: kotRes.rows[0],
      tableSessions: sessRes.rows[0],
      refundVouchers: refRes.rows[0],
      expenses: expRes.rows[0],
      syncAppliedOps: opRes.rows[0],
      reconciliation: rec
    });

    if (invRes.rows[0].c < 2 || payRes.rows[0].c < 2 || kotRes.rows[0].c < 1 || refRes.rows[0].c < 1 || expRes.rows[0].c < 1 || opRes.rows[0].c < 5) {
      throw new Error('PostgreSQL persistence verification failed: expected synced records missing.');
    }
  } finally {
    server.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
