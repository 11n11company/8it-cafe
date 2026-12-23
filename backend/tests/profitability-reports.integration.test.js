const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

process.env.NODE_ENV = 'test';
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = 'test_secret_key_for_profitability_32chars';
}

const { createApp } = require('../src/app');
const { pool } = require('../src/config/database');
const { signAccessToken } = require('../src/utils/jwt');

const app = createApp();

let companyId;
let otherCompanyId;
let adminToken;
let cashierToken;
let otherAdminToken;
let adminUserId;
let cashierUserId;

test.before(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const stale = await client.query("SELECT id FROM companies WHERE gstin IN ('29AABCP6666Z1Z6', '29AABCP6667Z1Z7')");
    if (stale.rowCount > 0) {
      const ids = stale.rows.map((r) => r.id);
      await client.query('DELETE FROM cash_drawer_movements WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expenses WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM supplier_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchases WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recipe_components WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM product_recipes WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }

    const c1 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Phase 6 Profit Cafe', '29AABCP6666Z1Z6', '9999900066', 'p6@test.local', '600 Profit Rd', 'Bengaluru', 'Karnataka', '29', '560006')
       RETURNING id`
    );
    companyId = c1.rows[0].id;

    const c2 = await client.query(
      `INSERT INTO companies (legal_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode)
       VALUES ('Other P6 Cafe', '29AABCP6667Z1Z7', '9999900067', 'p6other@test.local', '601 Other Rd', 'Bengaluru', 'Karnataka', '29', '560007')
       RETURNING id`
    );
    otherCompanyId = c2.rows[0].id;

    const adminRoleRes = await client.query("SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1");
    const cashierRoleRes = await client.query("SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1");
    const hash = await bcrypt.hash('TestPass123!', 10);

    const uAdmin = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P6 Admin', TRUE) RETURNING id, token_version`,
      [companyId, adminRoleRes.rows[0].id, `p6_adm_${Date.now()}`, `p6_adm_${Date.now()}@test.local`, hash]
    );
    adminUserId = uAdmin.rows[0].id;

    const uCash = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'P6 Cashier', TRUE) RETURNING id, token_version`,
      [companyId, cashierRoleRes.rows[0].id, `p6_csh_${Date.now()}`, `p6_csh_${Date.now()}@test.local`, hash]
    );
    cashierUserId = uCash.rows[0].id;

    const uOther = await client.query(
      `INSERT INTO users (company_id, role_id, username, email, password_hash, full_name, is_active)
       VALUES ($1, $2, $3, $4, $5, 'Other Admin', TRUE) RETURNING id, token_version`,
      [otherCompanyId, adminRoleRes.rows[0].id, `p6_oth_${Date.now()}`, `p6_oth_${Date.now()}@test.local`, hash]
    );

    adminToken = signAccessToken({ sub: adminUserId, companyId, role: 'ADMIN', tokenVersion: uAdmin.rows[0].token_version });
    cashierToken = signAccessToken({ sub: cashierUserId, companyId, role: 'CASHIER', tokenVersion: uCash.rows[0].token_version });
    otherAdminToken = signAccessToken({ sub: uOther.rows[0].id, companyId: otherCompanyId, role: 'ADMIN', tokenVersion: uOther.rows[0].token_version });

    // Seed Brand, Category, Product, Recipe, Location, Inventory Item, Stock Movements, Invoice, Payments, Expenses, Supplier Payments
    const brandRes = await client.query(`INSERT INTO brands (company_id, name, code) VALUES ($1, '8it Cafe', '8IT') RETURNING id`, [companyId]);
    const brandId = brandRes.rows[0].id;
    const catRes = await client.query(`INSERT INTO categories (company_id, brand_id, name) VALUES ($1, $2, 'Coffee') RETURNING id`, [companyId, brandId]);
    const taxRes = await client.query(`INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active) VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`, [companyId]);
    const prodRes = await client.query(
      `INSERT INTO products (company_id, brand_id, category_id, tax_rate_id, name, sku, base_price, is_active)
       VALUES ($1, $2, $3, $4, 'Spanish Latte', 'SL-01', 200.00, TRUE) RETURNING id`,
      [companyId, brandId, catRes.rows[0].id, taxRes.rows[0].id]
    );
    const productId = prodRes.rows[0].id;

    const locRes = await client.query(`INSERT INTO stock_locations (company_id, name, code, is_default) VALUES ($1, 'Main Cafe', 'MAIN', TRUE) RETURNING id`, [companyId]);
    const locId = locRes.rows[0].id;
    const uomRes = await client.query(`INSERT INTO units_of_measurement (company_id, name, code, dimension, symbol) VALUES ($1, 'Millilitre', 'ml', 'VOLUME', 'ml') RETURNING id`, [companyId]);
    const uomId = uomRes.rows[0].id;
    const invCatRes = await client.query(`INSERT INTO inventory_categories (company_id, name, code) VALUES ($1, 'Dairy', 'DAIRY') RETURNING id`, [companyId]);
    const invItemRes = await client.query(
      `INSERT INTO inventory_items (company_id, category_id, name, sku, item_type, uom_id, current_cost)
       VALUES ($1, $2, 'Whole Milk', 'MILK-01', 'INGREDIENT', $3, 0.0800) RETURNING id`,
      [companyId, invCatRes.rows[0].id, uomId]
    );
    const invItemId = invItemRes.rows[0].id;

    const recRes = await client.query(
      `INSERT INTO product_recipes (company_id, product_id, version, is_active, created_by)
       VALUES ($1, $2, 1, TRUE, $3) RETURNING id`,
      [companyId, productId, adminUserId]
    );
    await client.query(
      `INSERT INTO recipe_components (company_id, recipe_id, inventory_item_id, quantity, uom_id, conversion_factor_snapshot)
       VALUES ($1, $2, $3, 500.0000, $4, 1.000000)`,
      [companyId, recRes.rows[0].id, invItemId, uomId]
    );

    // Settled Invoice: 2 x 200 = 400.00 taxable, 20.00 GST, 420.00 grand_total
    const invRes = await client.query(
      `INSERT INTO invoices (
         company_id, invoice_number, financial_year, order_type, subtotal_gross, total_discount_amount,
         total_taxable_amount, total_cgst_amount, total_sgst_amount, grand_total, payment_status, cashier_id,
         company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot
       ) VALUES ($1, 'INV-P6-0001', '2026-27', 'DINE_IN', 400.00, 0.00, 400.00, 10.00, 10.00, 420.00, 'PAID', $2, 'Phase 6 Profit Cafe', '29AABCP6666Z1Z6', '600 Profit Rd, Bengaluru', '29', 'P6 Cashier')
       RETURNING id`,
      [companyId, cashierUserId]
    );
    const invoiceId = invRes.rows[0].id;
    await client.query(
      `INSERT INTO invoice_items (
         company_id, invoice_id, product_id, brand_id, brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
         gross_amount, discount_amount, taxable_value, tax_rate_percentage, cgst_amount, sgst_amount, line_total
       ) VALUES ($1, $2, $3, $4, '8it Cafe', '8IT', 'Spanish Latte', 'SL-01', '996331', TRUE, 2, 200.00, 400.00, 0.00, 400.00, 5.00, 10.00, 10.00, 420.00)`,
      [companyId, invoiceId, productId, brandId]
    );
    const insertedItemRes = await client.query(`SELECT id FROM invoice_items WHERE invoice_id = $1 LIMIT 1`, [invoiceId]);
    await client.query(
      `INSERT INTO invoice_item_cogs_snapshots (
         company_id, invoice_id, invoice_item_id, product_id, location_id, recipe_id, recipe_version,
         quantity_sold, gross_amount, discount_allocated, net_sales_excl_gst,
         ingredient_cost, packaging_cost, total_cogs, cost_incomplete
       ) VALUES ($1, $2, $3, $4, $5, $6, 1, 2.0000, 400.0000, 0.0000, 400.0000, 70.0000, 10.0000, 80.0000, FALSE)`,
      [companyId, invoiceId, insertedItemRes.rows[0].id, productId, locId, recRes.rows[0].id]
    );
    // Simulate later ingredient price increase (0.08 -> 0.16) AFTER sale: historical COGS must NOT change
    await client.query(`UPDATE inventory_items SET current_cost = 0.1600 WHERE id = $1`, [invItemId]);
    await client.query(
      `INSERT INTO payments (company_id, invoice_id, payment_method, amount, tendered_amount, status, created_by)
       VALUES ($1, $2, 'UPI', 420.00, 420.00, 'SUCCESS', $3)`,
      [companyId, invoiceId, cashierUserId]
    );

    // COGS = 80.00 (SALE), Wastage = 25.00 (WASTAGE)
    await client.query(
      `INSERT INTO stock_movement_ledger (company_id, inventory_item_id, location_id, movement_type, quantity, balance_after, unit_cost, total_cost, created_by)
       VALUES
         ($1, $2, $3, 'SALE', -1000, 4000, 0.0800, 80.0000, $4),
         ($1, $2, $3, 'WASTAGE', -312.5, 3687.5, 0.0800, 25.0000, $4)`,
      [companyId, invItemId, locId, adminUserId]
    );

    const istDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    // Supplier purchase (2000.00) + supplier payment (1500.00) -> MUST NOT be counted as Operating Expenses or COGS
    const supRes = await client.query(`INSERT INTO suppliers (company_id, name) VALUES ($1, 'Milk Co') RETURNING id`, [companyId]);
    await client.query(
      `INSERT INTO stock_purchases (company_id, location_id, supplier_id, purchase_number, status, total_amount, paid_amount, purchase_date, created_by)
       VALUES ($1, $2, $3, 'PO-P6-01', 'RECEIVED', 2000.00, 1500.00, $5::date, $4)`,
      [companyId, locId, supRes.rows[0].id, adminUserId, istDateStr]
    );
    await client.query(
      `INSERT INTO supplier_payments (company_id, supplier_id, amount, payment_method, payment_date, created_by)
       VALUES ($1, $2, 1500.00, 'BANK_TRANSFER', $4::date, $3)`,
      [companyId, supRes.rows[0].id, adminUserId, istDateStr]
    );

    // Approved Expense = 100.00 (paid 60.00); Pending Expense = 500.00 (must be excluded from P&L)
    const expCatRes = await client.query(
      `INSERT INTO expense_categories (company_id, name, code, expense_class, created_by)
       VALUES ($1, 'Utilities', 'UTIL_P6', 'UTILITY', $2) RETURNING id`,
      [companyId, adminUserId]
    );
    const expApprovedRes = await client.query(
      `INSERT INTO expenses (
         company_id, expense_number, category_id, category_name_snapshot, expense_class_snapshot,
         description, amount, paid_amount, incurred_date, approval_status, payment_status, recorded_by, approved_by
       ) VALUES ($1, 'EXP-P6-01', $2, 'Utilities', 'UTILITY', 'Electricity bill', 100.00, 60.00, $4::date, 'APPROVED', 'PARTIALLY_PAID', $3, $3)
       RETURNING id`,
      [companyId, expCatRes.rows[0].id, adminUserId, istDateStr]
    );
    await client.query(
      `INSERT INTO expense_payments (company_id, expense_id, amount, payment_method, payment_source, payment_date, status, recorded_by)
       VALUES ($1, $2, 60.00, 'UPI', 'BUSINESS_BANK', $4::date, 'POSTED', $3)`,
      [companyId, expApprovedRes.rows[0].id, adminUserId, istDateStr]
    );
    await client.query(
      `INSERT INTO expenses (
         company_id, expense_number, category_id, category_name_snapshot, expense_class_snapshot,
         description, amount, paid_amount, incurred_date, approval_status, payment_status, recorded_by
       ) VALUES ($1, 'EXP-P6-02', $2, 'Utilities', 'UTILITY', 'Pending claim', 500.00, 0.00, $4::date, 'PENDING_APPROVAL', 'UNPAID', $3)`,
      [companyId, expCatRes.rows[0].id, cashierUserId, istDateStr]
    );

    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
});

test.after(async () => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = [companyId, otherCompanyId].filter(Boolean);
    if (ids.length > 0) {
      await client.query('DELETE FROM cash_drawer_movements WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expenses WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM expense_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM supplier_payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_purchases WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM suppliers WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_movement_ledger WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_balances WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM recipe_components WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM product_recipes WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM inventory_categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM units_of_measurement WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM stock_locations WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM payments WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoice_items WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM invoices WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM products WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM categories WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM tax_rates WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM brands WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM audit_logs WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM users WHERE company_id = ANY($1::uuid[])', [ids]);
      await client.query('DELETE FROM companies WHERE id = ANY($1::uuid[])', [ids]);
    }
    await client.query('COMMIT');
  } finally {
    client.release();
  }
});

test('Phase 6 Integrated Financial Reports & Profitability — Accuracy, RBAC & Isolation', async () => {
  // 1. Cashier blocked from P&L profitability report (403)
  const cshRes = await request(app)
    .get('/api/v1/reports/profitability?preset=today')
    .set('Authorization', `Bearer ${cashierToken}`);
  assert.equal(cshRes.status, 403);

  // 2. Admin retrieves consolidated P&L profitability report
  const admRes = await request(app)
    .get('/api/v1/reports/profitability?preset=today')
    .set('Authorization', `Bearer ${adminToken}`);
  assert.equal(admRes.status, 200);
  const d = admRes.body.data;

  // Net Revenue (Excl. GST) = 400.00; COGS = 80.00 -> Gross Profit = 320.00 (80.00%)
  assert.equal(d.summary.netRevenueExclTax, '400.00');
  assert.equal(d.summary.totalGstCollected, '20.00');
  assert.equal(d.summary.cogsTotal, '80.00');
  assert.equal(d.summary.grossProfit, '320.00');
  assert.equal(d.summary.grossMarginPct, '80.00');

  // Wastage = 25.00; Approved Operating Expenses = 100.00 (500.00 pending excluded, 2000 PO & 1500 supplier payment NOT double-counted)
  assert.equal(d.summary.wastageCost, '25.00');
  assert.equal(d.summary.operatingExpensesTotal, '100.00');
  assert.equal(d.summary.expensePaidTotal, '60.00');
  assert.equal(d.summary.expenseUnpaidTotal, '40.00');

  // Estimated Operating Profit = 320.00 - 25.00 - 100.00 = 195.00 (48.75%)
  assert.equal(d.summary.estimatedOperatingProfit, '195.00');
  assert.equal(d.summary.estimatedOperatingMarginPct, '48.75');
  assert.equal(d.summary.completenessStatus, 'COMPLETE');
  assert.equal(d.summary.cogsReconciliationVariance, '0.00');

  // Cash Flow View (separate): 420.00 sales inflow - 60.00 expense paid - 1500.00 supplier paid = -1140.00
  assert.equal(d.cashFlow.cashInflowSales, '420.00');
  assert.equal(d.cashFlow.cashOutflowExpenses, '60.00');
  assert.equal(d.cashFlow.cashOutflowSuppliers, '1500.00');
  assert.equal(d.cashFlow.inventoryPurchasesReceived, '2000.00');
  assert.equal(d.cashFlow.netCashFlow, '-1140.00');

  // Product profitability: historical snapshot COGS = 80.00 (preserved despite later price hike to 160.00 current recipe cost)
  assert.equal(d.productProfitability.length, 1);
  assert.equal(d.productProfitability[0].productName, 'Spanish Latte');
  assert.equal(d.productProfitability[0].historicalRecordedCogs, '80.00');
  assert.equal(d.productProfitability[0].estimatedCurrentRecipeCogs, '160.00');
  assert.equal(d.productProfitability[0].grossProfit, '320.00');
  assert.equal(d.productProfitability[0].costIncomplete, false);

  // 3. Cross-tenant isolation: Other company sees 0.00
  const othRes = await request(app)
    .get('/api/v1/reports/profitability?preset=today')
    .set('Authorization', `Bearer ${otherAdminToken}`);
  assert.equal(othRes.status, 200);
  assert.equal(othRes.body.data.summary.netRevenueExclTax, '0.00');
  assert.equal(othRes.body.data.summary.estimatedOperatingProfit, '0.00');
});
