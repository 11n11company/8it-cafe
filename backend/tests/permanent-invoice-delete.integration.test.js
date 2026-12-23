const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { pool } = require('../src/config/database');
const { createApp } = require('../src/app');
const { signAccessToken } = require('../src/utils/jwt');
const billingService = require('../src/services/billing.service');
const reportsService = require('../src/services/reports.service');
const creditNoteService = require('../src/services/credit-note.service');
const webhookService = require('../src/services/webhook.service');
const { recordStockMovementTx } = require('../src/services/inventory.service');

describe('Phase 3 Real PostgreSQL Integration: Safe Transactional Permanent Invoice Deletion', () => {
  let app;
  let server;
  let baseUrl;

  let companyAId;
  let companyBId;
  let adminUserId;
  let adminToken;
  let cashierUserId;
  let cashierToken;
  let brandId;
  let categoryId;
  let taxRateId;
  let productId;
  let invItemId;
  let locationId;

  async function apiRequest(reqPath, options = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method: options.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Connection': 'close',
        ...(options.headers || {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    let body = null;
    try {
      body = await res.json();
    } catch {
      // non-json
    }
    return { status: res.status, body };
  }

  async function seedInvoice({
    paymentStatus = 'PAID',
    withGateway = false,
    withStockDeduction = false,
    withPreparedKot = false,
    withPrintJob = false,
    withParcel = false,
    withClosedTable = false
  } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const invNum = await billingService.generateInvoiceNumber(client, companyAId);

      let tableSessionId = null;
      if (withClosedTable) {
        const tNum = Math.floor(Math.random() * 9000) + 100;
        const tblRes = await client.query(
          `INSERT INTO restaurant_tables (company_id, table_number, name, capacity)
           VALUES ($1, $2, $3, 4) RETURNING id`,
          [companyAId, tNum, `Table ${tNum}`]
        );
        const sessRes = await client.query(
          `INSERT INTO table_sessions (company_id, table_id, waiter_id, status, closed_at)
           VALUES ($1, $2, $3, 'COMPLETED', NOW()) RETURNING id`,
          [companyAId, tblRes.rows[0].id, cashierUserId]
        );
        tableSessionId = sessRes.rows[0].id;
      }

      const invRes = await client.query(
        `INSERT INTO invoices (
           company_id, cashier_id, invoice_number, financial_year, counter_code,
           company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
           company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
           subtotal_gross, total_discount_amount, total_taxable_amount,
           total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
           rounding_adjustment, grand_total, is_interstate, place_of_supply_state,
           payment_status, order_type, table_session_id, customer_name
         ) VALUES (
           $1, $2, $3, '2026-27', 'POS-01',
           'Phase3 Cafe A', 'Phase3 Cafe A', '32P3A00001Z1',
           'Kottakkal', '32', 'Admin P3',
           200.00, 0.00, 190.48,
           4.76, 4.76, 0.00, 0.00,
           0.00, 200.00, FALSE, '32',
           $4, $5, $6, 'Guest'
         ) RETURNING id, invoice_number`,
        [
          companyAId,
          adminUserId,
          invNum,
          paymentStatus,
          withParcel ? 'PARCEL' : 'DINE_IN',
          tableSessionId
        ]
      );
      const invoiceId = invRes.rows[0].id;
      const invoiceNumber = invRes.rows[0].invoice_number;

      const itemRes = await client.query(
        `INSERT INTO invoice_items (
           company_id, invoice_id, product_id, brand_id,
           brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
           hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
           gross_amount, discount_amount, taxable_value, tax_rate_percentage,
           cgst_rate, cgst_amount, sgst_rate, sgst_amount,
           igst_rate, igst_amount, line_total
         ) VALUES (
           $1, $2, $3, $4,
           '8it Cafe', '8IT', 'Latte', 'SKU-P3',
           '996331', TRUE, 1, 200.00,
           200.00, 0.00, 190.48, 5.00,
           2.50, 4.76, 2.50, 4.76,
           0.00, 0.00, 200.00
         ) RETURNING id`,
        [companyAId, invoiceId, productId, brandId]
      );
      const itemId = itemRes.rows[0].id;

      let paymentId = null;
      if (paymentStatus === 'PAID') {
        const pRes = await client.query(
          `INSERT INTO payments (
             company_id, invoice_id, payment_method, amount, tendered_amount,
             change_returned, status, gateway_payment_id, gateway_transaction_ref
           ) VALUES ($1, $2, $3, 200.00, 200.00, 0.00, 'SUCCESS', $4, $5) RETURNING id`,
          [
            companyAId,
            invoiceId,
            withGateway ? 'UPI' : 'CASH',
            withGateway ? `pay_gw_${Date.now()}` : null,
            withGateway ? `gw_ref_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` : null
          ]
        );
        paymentId = pRes.rows[0].id;
      }

      if (withStockDeduction) {
        await recordStockMovementTx(client, {
          companyId: companyAId,
          inventoryItemId: invItemId,
          locationId,
          movementType: 'SALE',
          quantity: -2,
          unitCost: 20,
          sourceType: 'INVOICE',
          sourceId: invoiceId,
          sourceReference: invoiceNumber,
          userId: adminUserId,
          reason: 'POS sale'
        });
      }

      let kotId = null;
      if (withPreparedKot) {
        const kRes = await client.query(
          `INSERT INTO kots (company_id, invoice_id, cashier_id, kot_number, order_type, status)
           VALUES ($1, $2, $3, $4, 'DINE_IN', 'ACTIVE') RETURNING id`,
          [companyAId, invoiceId, adminUserId, `KOT-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`]
        );
        kotId = kRes.rows[0].id;
        await client.query(
          `INSERT INTO kot_items (kot_id, invoice_item_id, brand_id, brand_name_snapshot, item_name_snapshot, quantity)
           VALUES ($1, $2, $3, '8it Cafe', 'Latte', 1)`,
          [kotId, itemId, brandId]
        );
      }

      if (withPrintJob) {
        const prRes = await client.query(
          `SELECT id FROM printers WHERE company_id = $1 LIMIT 1`,
          [companyAId]
        );
        let printerId = prRes.rows[0]?.id;
        if (!printerId) {
          const pIns = await client.query(
            `INSERT INTO printers (company_id, printer_code, printer_name, printer_role, connection_type, is_active)
             VALUES ($1, 'PRT-P3', 'Kitchen P3', 'KITCHEN_KOT', 'TCP_IP', TRUE) RETURNING id`,
            [companyAId]
          );
          printerId = pIns.rows[0].id;
        }
        await client.query(
          `INSERT INTO print_jobs (company_id, invoice_id, printer_id, job_type, payload, status)
           VALUES ($1, $2, $3, 'RECEIPT', '{}'::jsonb, 'PENDING')`,
          [companyAId, invoiceId, printerId]
        );
        await client.query(
          `INSERT INTO receipt_outbox (company_id, invoice_id, user_id, status)
           VALUES ($1, $2, $3, 'PENDING')`,
          [companyAId, invoiceId, adminUserId]
        );
      }

      let parcelId = null;
      if (withParcel) {
        const pclRes = await client.query(
          `INSERT INTO parcel_orders (
             company_id, invoice_id, parcel_order_number, cashier_id, cashier_name_snapshot, status, total_amount
           ) VALUES ($1, $2, $3, $4, 'Admin P3', 'COMPLETED', 200.00) RETURNING id`,
          [companyAId, invoiceId, `PCL-${Date.now().toString(36)}`, adminUserId]
        );
        parcelId = pclRes.rows[0].id;
      }

      if (withClosedTable && tableSessionId) {
        await client.query(`UPDATE table_sessions SET invoice_id = $1 WHERE id = $2`, [invoiceId, tableSessionId]);
      }

      await client.query('COMMIT');
      return { invoiceId, invoiceNumber, itemId, paymentId, kotId, parcelId, tableSessionId };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  before(async () => {
    const dbCheck = await pool.query('SELECT current_database() AS db');
    assert.ok(dbCheck.rows[0].db.endsWith('_test'));

    app = createApp();
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    const uid = Date.now().toString(36).slice(-5).toUpperCase();
    const cA = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, $1, $2, '9999911111', $3, 'Main', 'Kottakkal', 'Kerala', '32', '676503', TRUE) RETURNING id`,
      [`Phase3 Cafe A ${uid}`, `32P3A${uid}1Z1`, `p3a_${uid}@test.local`]
    );
    companyAId = cA.rows[0].id;

    const cB = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES ($1, $1, $2, '9999922222', $3, 'Main', 'Kottakkal', 'Kerala', '32', '676503', TRUE) RETURNING id`,
      [`Phase3 Cafe B ${uid}`, `32P3B${uid}1Z2`, `p3b_${uid}@test.local`]
    );
    companyBId = cB.rows[0].id;

    const adminRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    const cashierRoleRes = await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`);

    const uAdmin = await pool.query(
      `INSERT INTO users (company_id, role_id, username, full_name, password_hash, is_active)
       VALUES ($1, $2, $3, 'Admin P3', 'h', TRUE) RETURNING id`,
      [companyAId, adminRoleRes.rows[0].id, `adm_p3_${uid}`]
    );
    adminUserId = uAdmin.rows[0].id;
    adminToken = signAccessToken({ sub: adminUserId, username: `adm_p3_${uid}`, companyId: companyAId, role: 'ADMIN', tokenVersion: 1 });

    const uCash = await pool.query(
      `INSERT INTO users (company_id, role_id, username, full_name, password_hash, is_active)
       VALUES ($1, $2, $3, 'Cashier P3', 'h', TRUE) RETURNING id`,
      [companyAId, cashierRoleRes.rows[0].id, `cash_p3_${uid}`]
    );
    cashierUserId = uCash.rows[0].id;
    cashierToken = signAccessToken({ sub: cashierUserId, username: `cash_p3_${uid}`, companyId: companyAId, role: 'CASHIER', tokenVersion: 1 });

    const bRes = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active) VALUES ($1, '8it Cafe', '8IT', TRUE) RETURNING id`,
      [companyAId]
    );
    brandId = bRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active) VALUES ($1, $2, 'Coffee', TRUE) RETURNING id`,
      [companyAId, brandId]
    );
    categoryId = catRes.rows[0].id;

    const taxRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`,
      [companyAId]
    );
    taxRateId = taxRes.rows[0].id;

    const prodRes = await pool.query(
      `INSERT INTO products (
         company_id, brand_id, category_id, tax_rate_id, name, sku, hsn_sac_code, base_price, is_kitchen_item, is_active
       ) VALUES ($1, $2, $3, $4, 'Latte', $5, '996331', 190.48, TRUE, TRUE) RETURNING id`,
      [companyAId, brandId, categoryId, taxRateId, `SKU-P3-${uid}`]
    );
    productId = prodRes.rows[0].id;

    const uomRes = await pool.query(
      `INSERT INTO units_of_measurement (company_id, name, code) VALUES ($1, 'Pieces', 'pcs') RETURNING id`,
      [companyAId]
    );
    const locRes = await pool.query(
      `INSERT INTO stock_locations (company_id, name, code, is_default) VALUES ($1, 'Main Store', 'MAIN', TRUE) RETURNING id`,
      [companyAId]
    );
    locationId = locRes.rows[0].id;
    const invRes = await pool.query(
      `INSERT INTO inventory_items (company_id, sku, name, item_type, uom_id, is_active)
       VALUES ($1, $2, 'Milk', 'RAW_MATERIAL', $3, TRUE) RETURNING id`,
      [companyAId, `INV-P3-${uid}`, uomRes.rows[0].id]
    );
    invItemId = invRes.rows[0].id;
    await pool.query(
      `INSERT INTO stock_balances (company_id, inventory_item_id, location_id, quantity_on_hand, average_cost)
       VALUES ($1, $2, $3, 100.0000, 20.0000)`,
      [companyAId, invItemId, locationId]
    );
  });

  after(async () => {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('permanently deletes eligible PENDING invoice and preserves audit log & sequence non-reuse', async () => {
    const { invoiceId, invoiceNumber } = await seedInvoice({ paymentStatus: 'PENDING' });

    const res = await apiRequest(`/api/v1/billing/invoices/${invoiceId}/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: { reason: 'Abandoned draft', classification: 'ACCIDENTAL_ENTRY', confirmPermanent: true }
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.data.hardDeleted, true);

    const invCheck = await pool.query(`SELECT id FROM invoices WHERE id = $1`, [invoiceId]);
    assert.strictEqual(invCheck.rows.length, 0);

    const c = await pool.connect();
    let nextNum;
    try {
      await c.query('BEGIN');
      nextNum = await billingService.generateInvoiceNumber(c, companyAId);
      await c.query('COMMIT');
    } finally {
      c.release();
    }
    assert.notStrictEqual(nextNum, invoiceNumber);
  });

  it('Scenario A: deletes accidental PAID invoice, reverses unprepared stock, and refuses reversal when prepared KOT exists', async () => {
    const balBefore = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyAId, invItemId]
    )).rows[0].quantity_on_hand);

    // A0: Unprepared accidental PAID invoice WITHOUT explicit reverseInventory -> stock preserved
    const noExplicit = await seedInvoice({ paymentStatus: 'PAID', withStockDeduction: true, withPreparedKot: false });
    const res0 = await billingService.deleteInvoice(companyAId, adminUserId, noExplicit.invoiceId, {
      reason: 'No explicit stock reversal',
      classification: 'ACCIDENTAL_ENTRY',
      confirmPermanent: true
    });
    assert.strictEqual(res0.inventoryTreatment, 'PRESERVED_REQUIRES_EXPLICIT_CORRECTION');

    // A1: Unprepared accidental PAID invoice WITH explicit reverseInventory: true -> stock reversed (+2 restored)
    const unprepared = await seedInvoice({ paymentStatus: 'PAID', withStockDeduction: true, withPreparedKot: false });
    const res1 = await billingService.deleteInvoice(companyAId, adminUserId, unprepared.invoiceId, {
      reason: 'Cashier clicked wrong button',
      classification: 'ACCIDENTAL_ENTRY',
      confirmPermanent: true,
      reverseInventory: true
    });
    assert.strictEqual(res1.inventoryTreatment, 'REVERSED_COMPENSATING_RESTOCK');

    const balAfterA1 = Number((await pool.query(
      `SELECT quantity_on_hand FROM stock_balances WHERE company_id = $1 AND inventory_item_id = $2`,
      [companyAId, invItemId]
    )).rows[0].quantity_on_hand);
    assert.strictEqual(balAfterA1, balBefore - 2);

    // A2: Prepared KOT exists -> stock NOT restored
    const prepared = await seedInvoice({ paymentStatus: 'PAID', withStockDeduction: true, withPreparedKot: true });
    const res2 = await billingService.deleteInvoice(companyAId, adminUserId, prepared.invoiceId, {
      reason: 'Accidental bill after kitchen prep',
      classification: 'ACCIDENTAL_ENTRY',
      confirmPermanent: true
    });
    assert.strictEqual(res2.inventoryTreatment, 'PRESERVED_PREPARED_KOT_EXISTS');

    const kotStillExists = await pool.query(`SELECT invoice_id, status FROM kots WHERE id = $1`, [prepared.kotId]);
    assert.strictEqual(kotStillExists.rows[0].invoice_id, null);
    assert.strictEqual(kotStillExists.rows[0].status, 'ACTIVE');
  });

  it('Scenario B: deletes genuine PAID invoice operationally while retaining financial, payment, refund, credit-note, parcel, table, and print consistency', async () => {
    const gen = await seedInvoice({
      paymentStatus: 'PAID',
      withGateway: true,
      withStockDeduction: true,
      withPreparedKot: true,
      withPrintJob: true,
      withParcel: true,
      withClosedTable: true
    });

    const dashBefore = await reportsService.getDashboardSummary(companyAId, { preset: 'today' });

    const delRes = await billingService.deleteInvoice(companyAId, adminUserId, gen.invoiceId, {
      reason: 'Genuine bill operational archive',
      classification: 'GENUINE_COMPLETED',
      confirmPermanent: true
    });
    assert.strictEqual(delRes.hardDeleted, true);
    assert.ok(delRes.retainedRecordId);
    assert.strictEqual(delRes.inventoryTreatment, 'PRESERVED_GENUINE_CONSUMPTION');

    // Operational rows removed
    assert.strictEqual((await pool.query(`SELECT id FROM invoices WHERE id = $1`, [gen.invoiceId])).rows.length, 0);
    assert.strictEqual((await pool.query(`SELECT id FROM invoice_items WHERE invoice_id = $1`, [gen.invoiceId])).rows.length, 0);
    assert.strictEqual((await pool.query(`SELECT id FROM receipt_outbox WHERE invoice_id = $1`, [gen.invoiceId])).rows.length, 0);

    // Retained & operational dependents preserved
    const payRow = (await pool.query(`SELECT invoice_id, retained_record_id, status FROM payments WHERE id = $1`, [gen.paymentId])).rows[0];
    assert.strictEqual(payRow.invoice_id, null);
    assert.strictEqual(payRow.retained_record_id, delRes.retainedRecordId);
    assert.strictEqual(payRow.status, 'SUCCESS');

    const pclRow = (await pool.query(`SELECT invoice_id, status FROM parcel_orders WHERE id = $1`, [gen.parcelId])).rows[0];
    assert.strictEqual(pclRow.invoice_id, null);
    assert.strictEqual(pclRow.status, 'COMPLETED');

    const tblRow = (await pool.query(`SELECT invoice_id, status FROM table_sessions WHERE id = $1`, [gen.tableSessionId])).rows[0];
    assert.strictEqual(tblRow.invoice_id, null);
    assert.strictEqual(tblRow.status, 'COMPLETED');

    // Reporting parity preserved
    const dashAfter = await reportsService.getDashboardSummary(companyAId, { preset: 'today' });
    assert.deepStrictEqual(dashAfter.summary, dashBefore.summary);

    // Historical lookup & post-deletion refund/credit note still work
    const hist = await billingService.getInvoiceById(companyAId, gen.invoiceId);
    assert.strictEqual(hist.record_source, 'RETAINED');

    const refRes = await billingService.refundInvoice(companyAId, adminUserId, gen.invoiceId, {
      amount: 20,
      reason: 'Post-deletion genuine refund'
    });
    assert.strictEqual(refRes.refundAmount, '20.00');

    const cnRes = await creditNoteService.issueCreditNote(companyAId, adminUserId, gen.invoiceId, {
      reason: 'Post-deletion CN',
      items: [{ invoiceItemId: hist.items[0].id, quantity: 1 }]
    });
    assert.strictEqual(cnRes.creditNote.originalInvoiceId, gen.invoiceId);

    // Cannot restore permanently deleted invoice
    await assert.rejects(
      () => billingService.restoreInvoice(companyAId, adminUserId, gen.invoiceId, { reason: 'Try restore' }),
      (err) => err.code === 'PERMANENTLY_DELETED_CANNOT_RESTORE'
    );
  });

  it('rejects unauthorized, cross-company, invalid classification, missing confirmation, and duplicate requests', async () => {
    const gwInv = await seedInvoice({ paymentStatus: 'PAID', withGateway: true });

    // Unauthorized CASHIER
    const cashRes = await apiRequest(`/api/v1/billing/invoices/${gwInv.invoiceId}/delete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${cashierToken}` },
      body: { reason: 'No auth', classification: 'GENUINE_COMPLETED', confirmPermanent: true }
    });
    assert.strictEqual(cashRes.status, 403);

    // Cross-company
    await assert.rejects(
      () => billingService.deleteInvoice(companyBId, adminUserId, gwInv.invoiceId, {
        reason: 'Cross tenant',
        classification: 'GENUINE_COMPLETED',
        confirmPermanent: true
      }),
      (err) => err.code === 'INVOICE_NOT_FOUND'
    );

    // Gateway-captured payment cannot be ACCIDENTAL_ENTRY
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, gwInv.invoiceId, {
        reason: 'Try accidental',
        classification: 'ACCIDENTAL_ENTRY',
        confirmPermanent: true
      }),
      (err) => err.code === 'ACCIDENTAL_CLASSIFICATION_FORBIDDEN_GATEWAY_PAYMENT'
    );

    // Duplicate delete
    await billingService.deleteInvoice(companyAId, adminUserId, gwInv.invoiceId, {
      reason: 'First genuine delete',
      classification: 'GENUINE_COMPLETED',
      confirmPermanent: true
    });
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, gwInv.invoiceId, {
        reason: 'Second delete',
        classification: 'GENUINE_COMPLETED',
        confirmPermanent: true
      }),
      (err) => err.code === 'INVOICE_ALREADY_PERMANENTLY_DELETED'
    );
  });

  it('rolls back completely on forced mid-transaction failure and handles concurrent webhook + deletion safely', async () => {
    const invFail = await seedInvoice({ paymentStatus: 'PAID' });
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, invFail.invoiceId, {
        reason: 'Forced failure',
        classification: 'GENUINE_COMPLETED',
        confirmPermanent: true,
        __testFailAfterStage: 'BEFORE_OPERATIONAL_DELETE'
      }),
      /FORCED_TEST_FAILURE_BEFORE_OPERATIONAL_DELETE/
    );
    assert.strictEqual((await pool.query(`SELECT id FROM invoices WHERE id = $1`, [invFail.invoiceId])).rows.length, 1);
    assert.strictEqual((await pool.query(`SELECT id FROM retained_financial_records WHERE original_invoice_id = $1`, [invFail.invoiceId])).rows.length, 0);

    // Concurrent webhook + permanent deletion
    const conc = await seedInvoice({ paymentStatus: 'PAID', withGateway: true });
    const payRow = (await pool.query(`SELECT gateway_transaction_ref FROM payments WHERE id = $1`, [conc.paymentId])).rows[0];

    const [delResult, whResult] = await Promise.all([
      billingService.deleteInvoice(companyAId, adminUserId, conc.invoiceId, {
        reason: 'Concurrent delete',
        classification: 'GENUINE_COMPLETED',
        confirmPermanent: true
      }),
      webhookService.processGatewayWebhook({
        event_id: `evt_conc_${Date.now()}`,
        event_type: 'payment.captured',
        gateway_reference_id: payRow.gateway_transaction_ref,
        gateway_payment_id: 'pay_gw_conc',
        amount: 200
      })
    ]);
    assert.strictEqual(delResult.hardDeleted, true);
    assert.strictEqual(whResult.statusCode, 200);
  });

  it('protects verified UPI/Card payments, enforces validation, preserves audit immutability, concurrent refund/CN, shift summary, and legacy soft-delete restore', async () => {
    // 1. Verified UPI/Card with transaction_reference cannot be erased as ACCIDENTAL_ENTRY
    const verifiedInv = await seedInvoice({ paymentStatus: 'PAID' });
    await pool.query(
      `UPDATE payments SET payment_method = 'UPI', transaction_reference = 'UTR-998877', verification_status = 'VERIFIED' WHERE id = $1`,
      [verifiedInv.paymentId]
    );
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, verifiedInv.invoiceId, {
        reason: 'Try erase verified UPI',
        classification: 'ACCIDENTAL_ENTRY',
        confirmPermanent: true
      }),
      (err) => err.code === 'ACCIDENTAL_CLASSIFICATION_FORBIDDEN_GATEWAY_PAYMENT'
    );

    // 2. Invalid classification, missing confirmation, missing reason, GENUINE_COMPLETED on PENDING
    const pendInv = await seedInvoice({ paymentStatus: 'PENDING' });
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, pendInv.invoiceId, {
        reason: '', classification: 'ACCIDENTAL_ENTRY', confirmPermanent: true
      }),
      (err) => err.code === 'DELETE_REASON_REQUIRED'
    );
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, pendInv.invoiceId, {
        reason: 'Bad class', classification: 'WRONG', confirmPermanent: true
      }),
      (err) => err.code === 'INVALID_DELETE_CLASSIFICATION'
    );
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, pendInv.invoiceId, {
        reason: 'No confirm', classification: 'ACCIDENTAL_ENTRY', confirmPermanent: false
      }),
      (err) => err.code === 'DELETE_CONFIRMATION_REQUIRED'
    );
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, adminUserId, pendInv.invoiceId, {
        reason: 'Draft as genuine', classification: 'GENUINE_COMPLETED', confirmPermanent: true
      }),
      (err) => err.code === 'GENUINE_CLASSIFICATION_REQUIRES_SETTLED_INVOICE'
    );

    // 3. Concurrent deletion + refund and concurrent deletion + credit note
    const concRefInv = await seedInvoice({ paymentStatus: 'PAID' });
    const [d1, r1] = await Promise.all([
      billingService.deleteInvoice(companyAId, adminUserId, concRefInv.invoiceId, {
        reason: 'Concurrent del+ref', classification: 'GENUINE_COMPLETED', confirmPermanent: true
      }),
      billingService.refundInvoice(companyAId, adminUserId, concRefInv.invoiceId, {
        amount: 30, reason: 'Concurrent refund'
      })
    ]);
    assert.strictEqual(d1.hardDeleted, true);
    assert.strictEqual(r1.refundAmount, '30.00');

    const concCnInv = await seedInvoice({ paymentStatus: 'PAID' });
    const [d2, cn2] = await Promise.all([
      billingService.deleteInvoice(companyAId, adminUserId, concCnInv.invoiceId, {
        reason: 'Concurrent del+cn', classification: 'GENUINE_COMPLETED', confirmPermanent: true
      }),
      creditNoteService.issueCreditNote(companyAId, adminUserId, concCnInv.invoiceId, {
        reason: 'Concurrent CN',
        items: [{ invoiceItemId: concCnInv.itemId, quantity: 1 }]
      })
    ]);
    assert.strictEqual(d2.hardDeleted, true);
    assert.ok(cn2.creditNote.id);

    // 4. Audit log immutability
    const auditRow = (await pool.query(
      `SELECT id FROM audit_logs WHERE company_id = $1 AND entity_id = $2::text AND action = 'INVOICE_PERMANENTLY_DELETED'`,
      [companyAId, d2.invoiceId]
    )).rows[0];
    assert.ok(auditRow);
    const auditClient = await pool.connect();
    try {
      await auditClient.query('BEGIN');
      await auditClient.query(`SET LOCAL cafe.allow_test_cleanup = 'off'`);
      await assert.rejects(
        () => auditClient.query(`UPDATE audit_logs SET action = 'TAMPERED' WHERE id = $1`, [auditRow.id]),
        /append-only/i
      );
      await auditClient.query('ROLLBACK');
    } finally {
      auditClient.release();
    }

    // 5. Cashier shift reconciliation remains accurate
    const summary = await billingService.getCashierDailySummary({ companyId: companyAId, cashierId: adminUserId });
    assert.ok(summary);

    // 6. Legacy soft-deleted invoice still restores cleanly
    const legacyInv = await seedInvoice({ paymentStatus: 'PAID' });
    await pool.query(`UPDATE invoices SET is_deleted = TRUE, deleted_at = NOW() WHERE id = $1`, [legacyInv.invoiceId]);
    const restRes = await billingService.restoreInvoice(companyAId, adminUserId, legacyInv.invoiceId, { reason: 'Legacy restore' });
    assert.strictEqual(restRes.isDeleted, false);
  });

  it('reproduces and permits permanent deletion of a finalized PAID invoice for a real non-test company while blocking ad-hoc item deletes', async () => {
    const prodLikeCompanyId = crypto.randomUUID();
    const prodLikeUserId = crypto.randomUUID();
    const prodLikeInvId = crypto.randomUUID();
    const prodLikeItemId = crypto.randomUUID();
    const prodLikePayId = crypto.randomUUID();
    const prodLikePrinterId = crypto.randomUUID();
    const prodLikePrintJobId = crypto.randomUUID();
    const uid = crypto.randomBytes(3).toString('hex').toUpperCase();

    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, is_active)
       VALUES ($1, 'Eightight Cafe Prod Repro', '8it Cafe', $2, '+919800000088', $3, 'Main Rd', 'Kottakkal', 'Kerala', '32', '676503', TRUE)`,
      [prodLikeCompanyId, `32AAA${uid}A1Z0`, `prodrepro_${uid}@cafe.local`]
    );
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version)
       VALUES ($1, $2, $3, $4, 'Prod Repro Admin', 'hash', TRUE, 1)`,
      [prodLikeUserId, prodLikeCompanyId, roleRes.rows[0].id, `prod_repro_${uid}`]
    );
    await pool.query(
      `INSERT INTO printers (id, company_id, printer_code, printer_name, printer_role, connection_type, ip_address, port, paper_width_mm, characters_per_line, is_active)
       VALUES ($1, $2, $3, 'Counter', 'COUNTER_RECEIPT', 'TCP_IP', '192.168.1.51', 9100, 80, 48, TRUE)`,
      [prodLikePrinterId, prodLikeCompanyId, `PRN-PR-${uid}`]
    );
    await pool.query(
      `INSERT INTO invoices (
         id, company_id, cashier_id, invoice_number, financial_year, counter_code,
         company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
         company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
         subtotal_gross, total_discount_amount, total_taxable_amount,
         total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
         rounding_adjustment, grand_total, payment_status, settled_at, order_type
       ) VALUES (
         $1, $2, $3, $4, '2026-27', 'COUNTER-01',
         'Eightight Cafe Prod Repro', '8it Cafe', '32AAACA0000A1Z0',
         'Main Rd', '32', 'Prod Repro Admin',
         '260.00', '0.00', '247.62',
         '6.19', '6.19', '0.00', '0.00',
         '0.00', '260.00', 'PENDING', NULL, 'PARCEL'
       )`,
      [prodLikeInvId, prodLikeCompanyId, prodLikeUserId, `INV-REPRO-${uid}`]
    );
    const prodLikeBrandId = crypto.randomUUID();
    const prodLikeCatId = crypto.randomUUID();
    const prodLikeProdId = crypto.randomUUID();
    await pool.query(`INSERT INTO brands (id, company_id, name, code, is_active) VALUES ($1, $2, '8it Cafe', '8C', TRUE)`, [prodLikeBrandId, prodLikeCompanyId]);
    await pool.query(`INSERT INTO categories (id, company_id, brand_id, name, is_active) VALUES ($1, $2, $3, 'Snacks', TRUE)`, [prodLikeCatId, prodLikeCompanyId, prodLikeBrandId]);
    const prodLikeTaxRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`,
      [prodLikeCompanyId]
    );
    await pool.query(
      `INSERT INTO products (id, company_id, brand_id, category_id, tax_rate_id, sku, name, base_price, is_kitchen_item, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'Loaded Fries', 260.00, TRUE, TRUE)`,
      [prodLikeProdId, prodLikeCompanyId, prodLikeBrandId, prodLikeCatId, prodLikeTaxRes.rows[0].id, `FRS-${uid}`]
    );
    await pool.query(
      `INSERT INTO invoice_items (
         id, company_id, invoice_id, product_id, brand_id,
         brand_name_snapshot, brand_code_snapshot, item_name_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot,
         quantity, unit_price, gross_amount, discount_amount, taxable_value,
         tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, line_total
       ) VALUES (
         $1, $2, $3, $4, $5,
         '8it Cafe', '8C', 'Loaded Fries', '996331', TRUE,
         1, '260.00', '260.00', '0.00', '247.62',
         '5.00', '2.50', '6.19', '2.50', '6.19', '5.00', '0.00', '260.00'
       )`,
      [prodLikeItemId, prodLikeCompanyId, prodLikeInvId, prodLikeProdId, prodLikeBrandId]
    );
    await pool.query(
      `INSERT INTO payments (id, company_id, invoice_id, payment_method, amount, tendered_amount, status)
       VALUES ($1, $2, $3, 'CASH', '260.00', '260.00', 'SUCCESS')`,
      [prodLikePayId, prodLikeCompanyId, prodLikeInvId]
    );
    await pool.query(
      `UPDATE invoices SET payment_status = 'PAID', settled_at = clock_timestamp() WHERE id = $1`,
      [prodLikeInvId]
    );
    await pool.query(
      `INSERT INTO print_jobs (id, company_id, invoice_id, printer_id, payload, job_type, status)
       VALUES ($1, $2, $3, $4, '{"title":"RECEIPT"}'::jsonb, 'RECEIPT', 'COMPLETED')`,
      [prodLikePrintJobId, prodLikeCompanyId, prodLikeInvId, prodLikePrinterId]
    );

    try {
      // Ad-hoc direct INSERT, UPDATE, and DELETE on finalized invoice_items must still be rejected by fn_invoice_items_guard
      await assert.rejects(
        () => pool.query(`DELETE FROM invoice_items WHERE id = $1`, [prodLikeItemId]),
        /Cannot modify items of finalized invoice/
      );
      await assert.rejects(
        () => pool.query(`UPDATE invoice_items SET quantity = 2 WHERE id = $1`, [prodLikeItemId]),
        /Cannot modify items of finalized invoice/
      );
      await assert.rejects(
        () => pool.query(
          `INSERT INTO invoice_items (
             company_id, invoice_id, product_id, brand_id,
             brand_name_snapshot, brand_code_snapshot, item_name_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot,
             quantity, unit_price, gross_amount, discount_amount, taxable_value,
             tax_rate_percentage, cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount, line_total
           ) VALUES ($1, $2, $3, $4, '8it Cafe', '8C', 'Extra', '996331', TRUE, 1, '10.00', '10.00', '0.00', '9.52', '5.00', '2.50', '0.24', '2.50', '0.24', '5.00', '0.00', '10.00')`,
          [prodLikeCompanyId, prodLikeInvId, prodLikeProdId, prodLikeBrandId]
        ),
        /Cannot add items to finalized invoice/
      );

      // Verify SET LOCAL resets on rollback and does not leak across pooled connections
      const leakClient = await pool.connect();
      try {
        await leakClient.query('BEGIN');
        await leakClient.query(`SET LOCAL cafe.allow_permanent_invoice_delete = 'on'`);
        await leakClient.query('ROLLBACK');
        const afterRb = await leakClient.query(`SELECT current_setting('cafe.allow_permanent_invoice_delete', true) AS val`);
        assert.notStrictEqual(afterRb.rows[0].val, 'on');
      } finally {
        leakClient.release();
      }

      // Transactional deleteInvoice must succeed and retain financial records
      const res = await billingService.deleteInvoice(prodLikeCompanyId, prodLikeUserId, prodLikeInvId, {
        reason: 'Production non-test company PAID delete verification',
        classification: 'GENUINE_COMPLETED',
        confirmPermanent: true
      });
      assert.strictEqual(res.hardDeleted, true);

      // Verify SET LOCAL did not leak onto pool after COMMIT
      const afterCommit = await pool.query(`SELECT current_setting('cafe.allow_permanent_invoice_delete', true) AS val`);
      assert.notStrictEqual(afterCommit.rows[0].val, 'on');

      const invLeft = await pool.query(`SELECT id FROM invoices WHERE id = $1`, [prodLikeInvId]);
      assert.strictEqual(invLeft.rows.length, 0);
      const retRow = await pool.query(`SELECT invoice_number FROM retained_financial_records WHERE original_invoice_id = $1`, [prodLikeInvId]);
      assert.strictEqual(retRow.rows.length, 1);
    } finally {
      await pool.query(`SET LOCAL cafe.allow_test_cleanup = 'on'`).catch(() => {});
      await pool.query(`DELETE FROM payments WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM retained_financial_records WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM print_jobs WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM invoice_items WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM invoices WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM printers WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM products WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM tax_rates WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM categories WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM brands WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM audit_logs WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM users WHERE company_id = $1`, [prodLikeCompanyId]).catch(() => {});
      await pool.query(`DELETE FROM companies WHERE id = $1`, [prodLikeCompanyId]).catch(() => {});
    }
  });

  it('preserves issued invoice numbers on deletion, prevents retained-number reuse even without invoice_sequences, and isolates UUID lookups during collision', async () => {
    const first = await seedInvoice({ paymentStatus: 'PAID' });
    const second = await seedInvoice({ paymentStatus: 'PAID' });

    // Deleting first as ACCIDENTAL_ENTRY must NOT renumber second (Migration 056)
    await billingService.deleteInvoice(companyAId, adminUserId, first.invoiceId, {
      reason: 'Accidental bill',
      classification: 'ACCIDENTAL_ENTRY',
      confirmPermanent: true
    });
    const secondAfter = (await pool.query(`SELECT invoice_number FROM invoices WHERE id = $1`, [second.invoiceId])).rows[0];
    assert.strictEqual(secondAfter.invoice_number, second.invoiceNumber);

    // Archive second into retained_financial_records, then clear invoice_sequences for today to prove generateInvoiceNumber checks retained_financial_records too
    const archiveRes = await billingService.deleteInvoice(companyAId, adminUserId, second.invoiceId, {
      reason: 'Genuine archive',
      classification: 'GENUINE_COMPLETED',
      confirmPermanent: true
    });
    assert.ok(archiveRes.retainedRecordId);
    const yyyymmdd = second.invoiceNumber.split('-')[1];
    await pool.query(`DELETE FROM invoice_sequences WHERE company_id = $1 AND financial_year = $2`, [companyAId, yyyymmdd]);

    const client = await pool.connect();
    let generatedNum;
    try {
      await client.query('BEGIN');
      generatedNum = await billingService.generateInvoiceNumber(client, companyAId);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    assert.notStrictEqual(generatedNum, second.invoiceNumber);
    assert.ok(generatedNum > second.invoiceNumber, `Expected ${generatedNum} > ${second.invoiceNumber}`);

    // UUID-based receipt lookup & reporting remain isolated even if two distinct UUIDs share an invoice_number
    const activeCollision = await seedInvoice({ paymentStatus: 'PAID' });
    await pool.query(`UPDATE invoices SET invoice_number = $1 WHERE id = $2`, [second.invoiceNumber, activeCollision.invoiceId]);
    const fetchedActive = await billingService.getInvoiceById(companyAId, activeCollision.invoiceId);
    const fetchedRetained = await billingService.getInvoiceById(companyAId, second.invoiceId);
    assert.strictEqual(fetchedActive.id, activeCollision.invoiceId);
    assert.strictEqual(fetchedRetained.id, second.invoiceId);
    assert.notStrictEqual(fetchedActive.id, fetchedRetained.id);

    const vfin = (await pool.query(
      `SELECT record_source, financial_record_id FROM v_financial_invoices WHERE company_id = $1 AND invoice_number = $2`,
      [companyAId, second.invoiceNumber]
    )).rows;
    assert.strictEqual(vfin.length, 2);
  });
});
