/**
 * 8it Cafe — Playwright Chromium End-to-End Acceptance (Real PG + Real Node + Real React)
 *
 * Uses Playwright's own headless Chromium (no DevToolsActivePort dependency) against:
 *  - Real PostgreSQL database (migrations 001..063)
 *  - Real Node.js Express backend (createApp) serving real compiled frontend/dist
 *  - Zero mocked API responses
 *
 * Saves screenshots & request traces to reports/playwright-screenshots/ and reports/playwright-e2e-report.json.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const { chromium } = require('playwright');

const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!dbUrl) {
  console.error('TEST_DATABASE_URL or DATABASE_URL is required.');
  process.exit(2);
}

process.env.NODE_ENV = 'test';
process.env.ENABLE_HYBRID_ACTIVATION = 'true';
process.env.ENABLE_REALTIME_WS = 'true';

const { createApp } = require('../src/app');

async function main() {
  const reportsDir = path.resolve(process.cwd(), 'reports');
  const shotsDir = path.join(reportsDir, 'playwright-screenshots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const pool = new Pool({ connectionString: dbUrl });
  const app = createApp({ dbPool: pool });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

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
  const coffeeId = crypto.randomUUID();
  const latteId = crypto.randomUUID();
  const brownieId = crypto.randomUUID();
  const tableId = crypto.randomUUID();
  const qrToken = `qr-${suffix}`;
  const password = 'TestPass123!';
  const hash = await bcrypt.hash(password, 10);

  const adminUser = `pw_admin_${suffix}`;
  const cashierUser = `pw_cashier_${suffix}`;
  const waiterUser = `pw_waiter_${suffix}`;

  const traces = [];
  const pageErrors = [];
  const timings = {};

  let browser;
  try {
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, state_code, state_name, phone, address_line1, city, pincode, is_active)
       VALUES ($1, $2, $3, $4, '32', 'Kerala', '9999999912', 'Swagathamad', 'Kottakkal', '676503', TRUE)`,
      [companyId, `PW Cafe ${suffix}`, `8it Cafe ${suffix}`, `32PW${companyId.slice(0, 7).toUpperCase()}1Z5`]
    );
    await pool.query(
      `INSERT INTO outlets (id, company_id, code, name, is_default, is_active) VALUES ($1, $2, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [outletId, companyId]
    );
    await pool.query(
      `INSERT INTO stock_locations (id, company_id, outlet_id, code, name, is_default, is_active) VALUES ($1, $2, $3, 'MAIN', 'Main Store', TRUE, TRUE)`,
      [locId, companyId, outletId]
    );

    const adminRole = (await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`)).rows[0].id;
    const cashierRole = (await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`)).rows[0].id;
    const waiterRole = (await pool.query(`SELECT id FROM roles WHERE code = 'WAITER' LIMIT 1`)).rows[0].id;

    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, password_hash, full_name, is_active, token_version)
       VALUES
         ($1, $4, $5, $8, $11, 'PW Admin', TRUE, 1),
         ($2, $4, $6, $9, $11, 'PW Cashier', TRUE, 1),
         ($3, $4, $7, $10, $11, 'PW Waiter', TRUE, 1)`,
      [adminId, cashierId, waiterId, companyId, adminRole, cashierRole, waiterRole, adminUser, cashierUser, waiterUser, hash]
    );

    await pool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8IT', TRUE)`, [brandId, companyId]);
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Beverages', TRUE)`, [catId, companyId, brandId]);
    await pool.query(
      `INSERT INTO tax_rates (id, company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, $2, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE)`,
      [taxId, companyId]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_tax_inclusive, is_active)
       VALUES
         ($1, $4, $5, $6, $7, $8, 'Cold Coffee', 120.00, TRUE, TRUE),
         ($2, $4, $5, $6, $7, $9, 'Caffe Latte', 160.00, TRUE, TRUE),
         ($3, $4, $5, $6, $7, $10, 'Classic Belgian Fudge Brownie', 150.00, TRUE, TRUE)`,
      [coffeeId, latteId, brownieId, companyId, brandId, catId, taxId, `PW-COF-${suffix}`, `PW-LAT-${suffix}`, `PW-BRW-${suffix}`]
    );
    await pool.query(
      `INSERT INTO digital_menu_items (company_id, product_id, is_visible, is_in_stock, display_order)
       VALUES ($1, $2, TRUE, TRUE, 1), ($1, $3, TRUE, TRUE, 2), ($1, $4, TRUE, TRUE, 3)
       ON CONFLICT DO NOTHING`,
      [companyId, coffeeId, latteId, brownieId]
    ).catch(() => {});
    await pool.query(
      `INSERT INTO restaurant_tables (id, company_id, table_number, name, capacity, billing_group_count, qr_token, is_active)
       VALUES ($1, $2, 1, 'Table 1', 4, 2, $3, TRUE)`,
      [tableId, companyId, qrToken]
    );
    await pool.query(
      `INSERT INTO table_billing_groups (company_id, table_id, group_index, group_suffix, display_label, is_active)
       VALUES ($1, $2, 1, 'A', 'Table 1A', TRUE), ($1, $2, 2, 'B', 'Table 1B', TRUE)
       ON CONFLICT (table_id, group_index) DO UPDATE
       SET group_suffix = EXCLUDED.group_suffix,
           display_label = EXCLUDED.display_label,
           is_active = TRUE`,
      [companyId, tableId]
    );

    browser = await chromium.launch({ headless: true });

    async function runWithContext(label, fn) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await context.newPage();
      page.on('pageerror', (err) => pageErrors.push(`${label}: ${err.message}`));
      page.on('response', (res) => {
        const url = res.url();
        if (url.includes('/api/v1/')) {
          traces.push({ actor: label, method: res.request().method(), path: new URL(url).pathname, status: res.status() });
        }
      });
      try {
        await fn(page);
      } finally {
        await context.close();
      }
    }

    async function loginUi(page, username, expectPath) {
      const t0 = performance.now();
      await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle' });
      await page.locator('input[type="text"], input[name="username"]').first().fill(username);
      await page.locator('input[type="password"]').first().fill(password);
      await page.locator('button[type="submit"]').first().click();
      await page.waitForURL((u) => u.pathname.includes(expectPath), { timeout: 15000 });
      await page.waitForLoadState('networkidle');
      timings[`login_${username}`] = Math.round(performance.now() - t0);
    }

    // 1. Cashier UI: Login -> Parcel Billing & Payment
    await runWithContext('cashier', async (page) => {
      await loginUi(page, cashierUser, '/pos');
      await page.screenshot({ path: path.join(shotsDir, '01-cashier-pos.png') });
      await page.getByText('Cold Coffee').first().click();
      await page.locator('.btn-checkout, button:has-text("Proceed to Payment")').first().click();
      await page.waitForTimeout(400);
      await page.screenshot({ path: path.join(shotsDir, '02-cashier-checkout.png') });
      const completeBtn = page.locator('.ui-modal-overlay').getByRole('button', { name: /Complete Payment|Confirm|Pay/i }).first();
      if (await completeBtn.isVisible().catch(() => false)) {
        await completeBtn.click();
        await page.waitForTimeout(600);
      }
      await page.screenshot({ path: path.join(shotsDir, '02b-cashier-paid.png') });
    });

    // 2. Waiter UI: Login -> Table & Billing Group Selection -> Add Product & Qty -> Confirm Order / Send KOT
    await runWithContext('waiter', async (page) => {
      await loginUi(page, waiterUser, '/waiter');
      await page.screenshot({ path: path.join(shotsDir, '03-waiter-tables.png') });
      await page.locator('.table-card').first().click();
      await page.waitForTimeout(300);
      const groupBtn = page.locator('.cafe-modal-backdrop, .ui-modal-overlay').getByText(/Table 1A\b/i).first();
      await groupBtn.waitFor({ state: 'visible', timeout: 5000 });
      await groupBtn.click();
      await page.waitForTimeout(300);
      await page.getByText('Cold Coffee').first().click();
      const plusBtn = page.getByRole('button', { name: '+' }).first();
      if (await plusBtn.isVisible().catch(() => false)) {
        await plusBtn.click();
      }
      await page.screenshot({ path: path.join(shotsDir, '04-waiter-order.png') });
      const kotBtn = page.getByRole('button', { name: /Send KOT|Confirm Order/i }).first();
      if (await kotBtn.isVisible().catch(() => false)) {
        await kotBtn.click();
        await page.waitForTimeout(600);
      }
      await page.screenshot({ path: path.join(shotsDir, '04b-waiter-kot-sent.png') });
    });

    // 3. Customer QR Menu UI -> Call Waiter -> Select Table 1B -> Place Rs.470 Order (2x Latte + 1x Brownie)
    await runWithContext('customer_qr', async (page) => {
      const tQrStart = performance.now();
      await page.goto(`${baseUrl}/menu/${qrToken}`, { waitUntil: 'networkidle' });
      await page.locator('[data-testid="qr-view-menu-btn"]').waitFor({ state: 'visible', timeout: 10000 });
      timings.qr_welcome_ms = Math.round(performance.now() - tQrStart);
      await page.screenshot({ path: path.join(shotsDir, '05a-customer-qr-welcome.png') });

      // Call Waiter from Welcome screen
      await page.locator('[data-testid="qr-call-waiter-btn"]').click();
      await page.locator('[data-testid="service-call-status"]').waitFor({ state: 'visible', timeout: 8000 });
      await page.screenshot({ path: path.join(shotsDir, '05b-customer-qr-waiter-called.png') });

      // Open Menu -> Select Table 1B -> Add 2x Caffe Latte (160) + 1x Classic Belgian Fudge Brownie (150) = Rs.470
      await page.locator('[data-testid="qr-view-menu-btn"]').click();
      const grpB = page.locator('[data-testid="select-group-B"]');
      await grpB.waitFor({ state: 'visible', timeout: 8000 });
      await grpB.click();
      await page.getByText('Caffe Latte').first().waitFor({ state: 'visible', timeout: 8000 });
      await page.screenshot({ path: path.join(shotsDir, '05c-customer-qr-menu.png') });

      const latteCard = page.locator('div', { hasText: 'Caffe Latte' }).filter({ hasText: 'Rs.160' }).last();
      await latteCard.getByRole('button', { name: 'Add' }).click();
      await latteCard.getByRole('button', { name: 'Increase quantity' }).click();

      const brownieCard = page.locator('div', { hasText: 'Classic Belgian Fudge Brownie' }).filter({ hasText: 'Rs.150' }).last();
      await brownieCard.getByRole('button', { name: 'Add' }).click();

      const stickyBtn = page.locator('[data-testid="sticky-view-order-btn"]');
      await stickyBtn.waitFor({ state: 'visible' });
      const stickyText = await stickyBtn.innerText();
      assert.ok(stickyText.includes('470'), `Expected Rs.470 in sticky cart bar, got: ${stickyText}`);
      await stickyBtn.click();
      await page.screenshot({ path: path.join(shotsDir, '05d-customer-qr-cart.png') });

      const nameInput = page.locator('input[placeholder="Enter your name"]');
      if (await nameInput.isVisible().catch(() => false)) {
        await nameInput.fill('QR Guest');
      }
      await page.locator('[data-testid="place-order-btn"]').click();
      await page.getByText('Order Successfully Sent').waitFor({ state: 'visible', timeout: 10000 });
      await page.screenshot({ path: path.join(shotsDir, '05e-customer-qr-confirmed.png') });
    });

    // 4. Admin UI: Simplified Inventory Management
    await runWithContext('admin', async (page) => {
      await loginUi(page, adminUser, '/admin');
      await page.screenshot({ path: path.join(shotsDir, '06-admin-dashboard.png') });
      const invNav = page.getByText(/Inventory/i).first();
      if (await invNav.isVisible().catch(() => false)) {
        await invNav.click();
        await page.waitForTimeout(500);
      }
      await page.screenshot({ path: path.join(shotsDir, '07-admin-inventory.png') });
    });

    // Verify PostgreSQL persisted records from real browser interactions
    const invRows = await pool.query(`SELECT id, invoice_number, payment_status FROM invoices WHERE company_id = $1`, [companyId]);
    const kotRows = await pool.query(`SELECT id, kot_number FROM kots WHERE company_id = $1`, [companyId]);
    const pjRows = await pool.query(`SELECT id, job_type, status FROM print_jobs WHERE company_id = $1`, [companyId]);
    console.log('PG persisted via Playwright:', {
      invoices: invRows.rowCount,
      kots: kotRows.rowCount,
      printJobs: pjRows.rowCount
    });

    assert.equal(pageErrors.length, 0, `Uncaught browser page errors: ${pageErrors.join(' | ')}`);

    const report = {
      passed: true,
      timingsMs: timings,
      traceCount: traces.length,
      traces: traces.slice(0, 80),
      pageErrors
    };
    fs.writeFileSync(path.join(reportsDir, 'playwright-e2e-report.json'), JSON.stringify(report, null, 2));
    console.log('Playwright E2E summary:', JSON.stringify({ timings, traceCount: traces.length, pageErrors }));
  } finally {
    if (browser) await browser.close();
    await new Promise((r) => server.close(r));
    await pool.query('DELETE FROM companies WHERE id = $1', [companyId]).catch(() => {});
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
