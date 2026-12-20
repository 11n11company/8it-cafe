const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const { pool } = require('../src/config/database');
const billingService = require('../src/services/billing.service');
const reportsService = require('../src/services/reports.service');
const creditNoteService = require('../src/services/credit-note.service');
const webhookService = require('../src/services/webhook.service');
const {
  archiveGenuineInvoiceTx,
  getRetainedInvoiceByOriginalId
} = require('../src/services/financial-retention.service');

describe('Phase 2 Real PostgreSQL Integration: Financial Retention Foundation', () => {
  let companyAId;
  let companyBId;
  let cashierAId;
  let brandAId;
  let categoryAId;
  let taxRate5Id;
  let productAId;

  before(async () => {
    const dbCheck = await pool.query('SELECT current_database() AS db, version() AS ver');
    assert.ok(
      dbCheck.rows[0].db === 'test' || dbCheck.rows[0].db.endsWith('_test'),
      `Refusing to run against non-test DB: ${dbCheck.rows[0].db}`
    );

    const uid = Date.now().toString(36).slice(-5).toUpperCase();

    const compARes = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES (
         $1, $1, $2, '9999900001', $3, 'Main St',
         'Kottakkal', 'Kerala', '32', '676503', TRUE
       ) RETURNING id`,
      [`Retention Cafe A ${uid}`, `32RET${uid}1Z1`, `reta_${uid}@test.local`]
    );
    companyAId = compARes.rows[0].id;

    const compBRes = await pool.query(
      `INSERT INTO companies (
         legal_name, trade_name, gstin, phone, email, address_line1,
         city, state_name, state_code, pincode, is_active
       ) VALUES (
         $1, $1, $2, '9999900002', $3, 'Second St',
         'Kottakkal', 'Kerala', '32', '676503', TRUE
       ) RETURNING id`,
      [`Retention Cafe B ${uid}`, `32RTB${uid}1Z2`, `retb_${uid}@test.local`]
    );
    companyBId = compBRes.rows[0].id;

    const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
    let roleId = roleRes.rows[0]?.id;
    if (!roleId) {
      const rIns = await pool.query(
        `INSERT INTO roles (company_id, code, name, description, is_system_role) VALUES (NULL, 'ADMIN', 'Admin', 'Admin', TRUE) RETURNING id`
      );
      roleId = rIns.rows[0].id;
    }

    const userRes = await pool.query(
      `INSERT INTO users (company_id, role_id, username, full_name, password_hash, is_active)
       VALUES ($1, $2, $3, 'Cashier Retention', 'hashed', TRUE) RETURNING id`,
      [companyAId, roleId, `cashier_ret_${uid}`]
    );
    cashierAId = userRes.rows[0].id;

    const brandRes = await pool.query(
      `INSERT INTO brands (company_id, name, code, is_active)
       VALUES ($1, '8it Cafe', '8IT', TRUE) RETURNING id`,
      [companyAId]
    );
    brandAId = brandRes.rows[0].id;

    const catRes = await pool.query(
      `INSERT INTO categories (company_id, brand_id, name, is_active)
       VALUES ($1, $2, 'Beverages', TRUE) RETURNING id`,
      [companyAId, brandAId]
    );
    categoryAId = catRes.rows[0].id;

    const taxRes = await pool.query(
      `INSERT INTO tax_rates (company_id, name, rate_percentage, cgst_rate, sgst_rate, igst_rate, is_active)
       VALUES ($1, 'GST 5%', 5.00, 2.50, 2.50, 5.00, TRUE) RETURNING id`,
      [companyAId]
    );
    taxRate5Id = taxRes.rows[0].id;

    const prodRes = await pool.query(
      `INSERT INTO products (
         company_id, brand_id, category_id, tax_rate_id, name, sku,
         hsn_sac_code, base_price, is_kitchen_item, is_active
       ) VALUES ($1, $2, $3, $4, 'Spanish Iced Latte', $5, '996331', 190.48, TRUE, TRUE) RETURNING id`,
      [companyAId, brandAId, categoryAId, taxRate5Id, `SKU-RET-${uid}`]
    );
    productAId = prodRes.rows[0].id;
  });

  after(async () => {
    // Cleanup handled by isolated test DB lifecycle
  });

  async function createSettledInvoice({
    orderType = 'PARCEL',
    tenders = [{ method: 'CASH', amount: 200 }],
    discountAmount = 0,
    gatewayRef = null
  } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const invNum = await billingService.generateInvoiceNumber(client, companyAId);
      const gross = 200.00;
      const grandTotal = Number((gross - discountAmount).toFixed(2));
      const taxable = Number((grandTotal / 1.05).toFixed(2));
      const cgst = Number(((grandTotal - taxable) / 2).toFixed(2));
      const sgst = Number((grandTotal - taxable - cgst).toFixed(2));

      const invRes = await client.query(
        `INSERT INTO invoices (
           company_id, cashier_id, invoice_number, financial_year, counter_code,
           company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
           company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
           subtotal_gross, total_discount_amount, total_taxable_amount,
           total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
           rounding_adjustment, grand_total, is_interstate, place_of_supply_state,
           payment_status, order_type, customer_name
         ) VALUES (
           $1, $2, $3, '2026-27', 'POS-01',
           'Retention Cafe A', 'Retention Cafe A', '32RET00001Z1',
           'Kottakkal', '32', 'Cashier Retention',
           $4, $5, $6,
           $7, $8, 0.00, 0.00,
           0.00, $9, FALSE, '32',
           'PAID', $10, 'Test Customer'
         ) RETURNING id, invoice_number, grand_total`,
        [companyAId, cashierAId, invNum, gross, discountAmount, taxable, cgst, sgst, grandTotal, orderType]
      );
      const inv = invRes.rows[0];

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
           '8it Cafe', '8IT', 'Spanish Iced Latte', 'SKU-RET',
           '996331', TRUE, 1, 200.00,
           $5, $6, $7, 5.00,
           2.50, $8, 2.50, $9,
           0.00, 0.00, $10
         ) RETURNING id`,
        [companyAId, inv.id, productAId, brandAId, gross, discountAmount, taxable, cgst, sgst, grandTotal]
      );

      const paymentIds = [];
      for (let idx = 0; idx < tenders.length; idx++) {
        const t = tenders[idx];
        const pRes = await client.query(
          `INSERT INTO payments (
             company_id, invoice_id, payment_method, amount, tendered_amount,
             change_returned, status, gateway_transaction_ref
           ) VALUES ($1, $2, $3, $4, $4, 0.00, $5, $6) RETURNING id`,
          [
            companyAId,
            inv.id,
            t.method,
            t.amount,
            t.status || 'SUCCESS',
            idx === 0 ? gatewayRef : null
          ]
        );
        paymentIds.push(pRes.rows[0].id);
      }

      await client.query('COMMIT');
      return { invoiceId: inv.id, invoiceNumber: inv.invoice_number, itemId: itemRes.rows[0].id, paymentIds };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  it('Section 1: rejects unapproved deleteInvoice classifications and stays fail-closed outside test/explicit enablement', async () => {
    await assert.rejects(
      () => billingService.deleteInvoice(companyAId, cashierAId, crypto.randomUUID(), { reason: 'Test' }),
      (err) => err.code === 'INVALID_DELETE_CLASSIFICATION' && err.statusCode === 400
    );

    const prevEnv = process.env.NODE_ENV;
    const prevFlag = process.env.ALLOW_PERMANENT_INVOICE_DELETE;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.ALLOW_PERMANENT_INVOICE_DELETE;
      await assert.rejects(
        () => billingService.deleteInvoice(companyAId, cashierAId, crypto.randomUUID(), {
          reason: 'Test',
          classification: 'GENUINE_COMPLETED',
          confirmPermanent: true
        }),
        (err) => err.code === 'HARD_DELETE_DISABLED_PENDING_APPROVAL' && err.statusCode === 503
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
      if (prevFlag !== undefined) process.env.ALLOW_PERMANENT_INVOICE_DELETE = prevFlag;
    }
  });

  it('Section 3: verifies Migration 041 tables, views, XOR constraints, tenant FKs, and immutability triggers', async () => {
    const tablesRes = await pool.query(
      `SELECT table_name, table_type
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'retained_financial_records', 'retained_financial_items',
           'v_financial_invoices', 'v_financial_invoice_items'
         )
       ORDER BY table_name`
    );
    assert.strictEqual(tablesRes.rows.length, 4);

    const constraintsRes = await pool.query(
      `SELECT conname
       FROM pg_constraint
       WHERE conname IN (
         'chk_payments_single_parent',
         'chk_refund_vouchers_single_parent',
         'chk_refund_allocations_single_parent',
         'chk_gst_credit_notes_single_parent',
         'chk_gst_credit_note_items_single_parent',
         'fk_payments_retained_record',
         'fk_refund_vouchers_retained_record',
         'fk_refund_allocations_retained_record',
         'fk_gst_credit_notes_retained_record'
       )`
    );
    assert.strictEqual(constraintsRes.rows.length, 9);

    const { invoiceId, itemId } = await createSettledInvoice();

    // Dual-parent XOR violation: both NULL
    await assert.rejects(
      () => pool.query(
        `INSERT INTO payments (company_id, invoice_id, retained_record_id, payment_method, amount, tendered_amount, status)
         VALUES ($1, NULL, NULL, 'CASH', 10.00, 10.00, 'SUCCESS')`,
        [companyAId]
      ),
      (err) => err.code === '23514'
    );

    // Archive into retained_financial_records inside a transaction
    const client = await pool.connect();
    let retainedId;
    let retainedItemId;
    try {
      await client.query('BEGIN');
      const arch = await archiveGenuineInvoiceTx(client, {
        invoiceId,
        companyId: companyAId,
        archivedByUserId: cashierAId,
        reason: 'Constraint test'
      });
      retainedId = arch.retainedRecordId;
      retainedItemId = arch.itemMap.get(itemId);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Dual-parent XOR violation: both NON-NULL
    await assert.rejects(
      () => pool.query(
        `INSERT INTO payments (company_id, invoice_id, retained_record_id, payment_method, amount, tendered_amount, status)
         VALUES ($1, $2, $3, 'CASH', 10.00, 10.00, 'SUCCESS')`,
        [companyAId, invoiceId, retainedId]
      ),
      (err) => err.code === '23514'
    );

    // Cross-company retained_record_id rejected by composite tenant FK
    await assert.rejects(
      () => pool.query(
        `INSERT INTO payments (company_id, invoice_id, retained_record_id, payment_method, amount, tendered_amount, status)
         VALUES ($1, NULL, $2, 'CASH', 10.00, 10.00, 'SUCCESS')`,
        [companyBId, retainedId]
      ),
      (err) => err.code === '23503'
    );

    // Immutability triggers block UPDATE, DELETE, TRUNCATE
    await assert.rejects(
      () => pool.query(`UPDATE retained_financial_records SET grand_total = 0.00 WHERE id = $1`, [retainedId]),
      (err) => /immutable/i.test(err.message)
    );
    await assert.rejects(
      () => pool.query(`DELETE FROM retained_financial_records WHERE id = $1`, [retainedId]),
      (err) => /immutable/i.test(err.message)
    );
    await assert.rejects(
      () => pool.query(`TRUNCATE TABLE retained_financial_items`),
      (err) => /immutable|cannot truncate/i.test(err.message)
    );

    // Duplicate original_invoice_id / original_invoice_item_id rejected
    await assert.rejects(
      () => pool.query(
        `INSERT INTO retained_financial_records (
           original_invoice_id, company_id, invoice_number, financial_year,
           company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot,
           company_state_code_snapshot, cashier_name_snapshot, subtotal_gross,
           total_taxable_amount, grand_total, payment_status, original_created_at, archived_reason
         ) VALUES ($1, $2, 'DUP-1', '2026-27', 'A', '32A', 'Addr', '32', 'C', 10, 10, 10, 'PAID', NOW(), 'dup')`,
        [invoiceId, companyAId]
      ),
      (err) => err.code === '23505'
    );
    assert.ok(retainedItemId);
  });

  it('Section 4: rolls back archiveGenuineInvoiceTx atomically on mid-transaction failure', async () => {
    const { invoiceId } = await createSettledInvoice();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await archiveGenuineInvoiceTx(client, {
        invoiceId,
        companyId: companyAId,
        archivedByUserId: cashierAId,
        reason: 'Rollback test'
      });
      // Simulate mid-transaction failure
      await client.query('ROLLBACK');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const retRes = await pool.query(
      `SELECT id FROM retained_financial_records WHERE original_invoice_id = $1`,
      [invoiceId]
    );
    assert.strictEqual(retRes.rows.length, 0);

    const payRes = await pool.query(
      `SELECT invoice_id, retained_record_id FROM payments WHERE invoice_id = $1`,
      [invoiceId]
    );
    assert.strictEqual(payRes.rows.length, 1);
    assert.strictEqual(payRes.rows[0].retained_record_id, null);
  });

  it('Section 5: preserves 100% financial reporting parity before and after operational removal', async () => {
    const inv1 = await createSettledInvoice({
      orderType: 'DINE_IN',
      tenders: [{ method: 'CASH', amount: 200 }]
    });
    const inv2 = await createSettledInvoice({
      orderType: 'PARCEL',
      tenders: [{ method: 'UPI', amount: 100 }, { method: 'CARD', amount: 100 }]
    });

    const opts = { preset: 'today' };
    const [
      beforeDash,
      beforeDaily,
      beforeBrand,
      beforeProd,
      beforeCat,
      beforeCashier,
      beforeGst,
      beforePay,
      beforeRefunds,
      beforeHourly,
      beforeCashierDetail
    ] = await Promise.all([
      reportsService.getDashboardSummary(companyAId, opts),
      reportsService.getDailySalesReport(companyAId, opts),
      reportsService.getBrandWiseSalesReport(companyAId, opts),
      reportsService.getProductWiseSalesReport(companyAId, opts),
      reportsService.getCategoryWiseSalesReport(companyAId, opts),
      reportsService.getCashierWiseSalesReport(companyAId, opts),
      reportsService.getTaxSummaryReport(companyAId, opts),
      reportsService.getPaymentMethodReport(companyAId, opts),
      reportsService.getRefundReport(companyAId, opts),
      reportsService.getHourlySalesReport(companyAId, opts),
      reportsService.getCashierDetailReport(companyAId, cashierAId, opts)
    ]);

    // Transition inv1 & inv2 into retained_financial_records and remove operational rows in isolated test fixture
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (const id of [inv1.invoiceId, inv2.invoiceId]) {
        await archiveGenuineInvoiceTx(client, {
          invoiceId: id,
          companyId: companyAId,
          archivedByUserId: cashierAId,
          reason: 'Parity verification'
        });
        await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [id]);
        await client.query(`DELETE FROM invoices WHERE id = $1`, [id]);
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    const [
      afterDash,
      afterDaily,
      afterBrand,
      afterProd,
      afterCat,
      afterCashier,
      afterGst,
      afterPay,
      afterRefunds,
      afterHourly,
      afterCashierDetail
    ] = await Promise.all([
      reportsService.getDashboardSummary(companyAId, opts),
      reportsService.getDailySalesReport(companyAId, opts),
      reportsService.getBrandWiseSalesReport(companyAId, opts),
      reportsService.getProductWiseSalesReport(companyAId, opts),
      reportsService.getCategoryWiseSalesReport(companyAId, opts),
      reportsService.getCashierWiseSalesReport(companyAId, opts),
      reportsService.getTaxSummaryReport(companyAId, opts),
      reportsService.getPaymentMethodReport(companyAId, opts),
      reportsService.getRefundReport(companyAId, opts),
      reportsService.getHourlySalesReport(companyAId, opts),
      reportsService.getCashierDetailReport(companyAId, cashierAId, opts)
    ]);

    assert.deepStrictEqual(afterDash.summary, beforeDash.summary);
    assert.deepStrictEqual(afterDash.todaySummary, beforeDash.todaySummary);
    assert.deepStrictEqual(afterDash.payments, beforeDash.payments);
    assert.deepStrictEqual(afterDash.brandPerformance, beforeDash.brandPerformance);
    assert.deepStrictEqual(afterDash.orderTypeBreakdown, beforeDash.orderTypeBreakdown);
    assert.deepStrictEqual(afterDash.topSellingProducts, beforeDash.topSellingProducts);
    assert.deepStrictEqual(afterDash.categorySales, beforeDash.categorySales);
    assert.deepStrictEqual(afterDash.taxBreakdown, beforeDash.taxBreakdown);
    assert.deepStrictEqual(afterDaily.summary, beforeDaily.summary);
    assert.deepStrictEqual(afterBrand.brands, beforeBrand.brands);
    assert.deepStrictEqual(afterProd.products, beforeProd.products);
    assert.deepStrictEqual(afterCat.categories, beforeCat.categories);
    assert.deepStrictEqual(afterCashier.cashiers, beforeCashier.cashiers);
    assert.deepStrictEqual(afterGst.outwardSummary, beforeGst.outwardSummary);
    assert.deepStrictEqual(afterPay.methods, beforePay.methods);
    assert.deepStrictEqual(afterRefunds.summary, beforeRefunds.summary);
    assert.deepStrictEqual(afterHourly.hours, beforeHourly.hours);
    assert.deepStrictEqual(afterCashierDetail.invoices, beforeCashierDetail.invoices);
  });

  it('Section 6: supports refunds, GST credit notes, webhooks, and historical lookup on retained invoices', async () => {
    const gwRef = `GW-${Date.now()}`;
    const { invoiceId, itemId } = await createSettledInvoice({
      orderType: 'PARCEL',
      tenders: [{ method: 'CARD', amount: 200, status: 'SUCCESS' }],
      gatewayRef: gwRef
    });

    const client = await pool.connect();
    let retainedId;
    let retainedItemId;
    try {
      await client.query('BEGIN');
      const arch = await archiveGenuineInvoiceTx(client, {
        invoiceId,
        companyId: companyAId,
        archivedByUserId: cashierAId,
        reason: 'Post-retention ops test'
      });
      retainedId = arch.retainedRecordId;
      retainedItemId = arch.itemMap.get(itemId);
      await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [invoiceId]);
      await client.query(`DELETE FROM invoices WHERE id = $1`, [invoiceId]);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // 1. Historical lookup by original invoiceId
    const fetched = await billingService.getInvoiceById(companyAId, invoiceId);
    assert.strictEqual(fetched.record_source, 'RETAINED');
    assert.strictEqual(fetched.id, invoiceId);

    const directRetained = await getRetainedInvoiceByOriginalId(pool, invoiceId, companyAId);
    assert.strictEqual(directRetained.id, retainedId);

    // 2. Partial refund against retained invoice
    const refundRes = await billingService.refundInvoice(companyAId, cashierAId, invoiceId, {
      amount: 50,
      reason: 'Partial refund post-retention'
    });
    assert.strictEqual(refundRes.refundAmount, '50.00');
    assert.strictEqual(refundRes.paymentStatus, 'PAID');

    // 3. GST credit note against retained invoice
    const cnRes = await creditNoteService.issueCreditNote(companyAId, cashierAId, invoiceId, {
      reason: 'Post-retention credit note',
      items: [{ invoiceItemId: retainedItemId, quantity: 1 }]
    });
    assert.strictEqual(cnRes.creditNote.originalInvoiceId, invoiceId);
    const cnDb = await pool.query(
      `SELECT invoice_id, retained_record_id FROM gst_credit_notes WHERE id = $1`,
      [cnRes.creditNote.id]
    );
    assert.strictEqual(cnDb.rows[0].retained_record_id, retainedId);
    assert.strictEqual(cnDb.rows[0].invoice_id, null);

    // 4. Late gateway webhook + duplicate delivery
    const latePayInv = await createSettledInvoice({
      tenders: [{ method: 'UPI', amount: 200, status: 'PENDING' }],
      gatewayRef: `${gwRef}-LATE`
    });
    const client2 = await pool.connect();
    try {
      await client2.query('BEGIN');
      await archiveGenuineInvoiceTx(client2, {
        invoiceId: latePayInv.invoiceId,
        companyId: companyAId,
        archivedByUserId: cashierAId,
        reason: 'Late webhook test'
      });
      await client2.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [latePayInv.invoiceId]);
      await client2.query(`DELETE FROM invoices WHERE id = $1`, [latePayInv.invoiceId]);
      await client2.query('COMMIT');
    } finally {
      client2.release();
    }

    const evtId = `evt_${Date.now()}`;
    const wh1 = await webhookService.processGatewayWebhook({
      event_id: evtId,
      event_type: 'payment.captured',
      gateway_reference_id: `${gwRef}-LATE`,
      gateway_payment_id: 'pay_gw_123',
      amount: 200
    });
    assert.strictEqual(wh1.body.status, 'LATE_CAPTURE_ORPHAN');

    const wh2 = await webhookService.processGatewayWebhook({
      event_id: evtId,
      event_type: 'payment.captured',
      gateway_reference_id: `${gwRef}-LATE`,
      gateway_payment_id: 'pay_gw_123',
      amount: 200
    });
    assert.strictEqual(wh2.body.status, 'IDEMPOTENT_ACK');

    const orphanRes = await pool.query(
      `SELECT invoice_id, reconciliation_metadata
       FROM gateway_orphan_captures
       WHERE gateway_reference_id = $1`,
      [`${gwRef}-LATE`]
    );
    assert.strictEqual(orphanRes.rows.length, 1);
    assert.strictEqual(orphanRes.rows[0].invoice_id, null);
    assert.strictEqual(orphanRes.rows[0].reconciliation_metadata.original_invoice_id, latePayInv.invoiceId);
    assert.ok(orphanRes.rows[0].reconciliation_metadata.retained_record_id);
  });

  it('Section 7: verifies concurrent invoice numbering, non-reuse, and concurrent retention + refund', async () => {
    // Concurrent invoice number generation
    const nums = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const n = await billingService.generateInvoiceNumber(c, companyAId);
          await c.query('COMMIT');
          return n;
        } finally {
          c.release();
        }
      })
    );
    assert.strictEqual(new Set(nums).size, 5);

    // Non-reuse after deleting an invoice row
    const { invoiceId, invoiceNumber } = await createSettledInvoice();
    await pool.query(`DELETE FROM payments WHERE invoice_id = $1`, [invoiceId]);
    await pool.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [invoiceId]);
    await pool.query(`DELETE FROM invoices WHERE id = $1`, [invoiceId]);

    const c2 = await pool.connect();
    let nextNum;
    try {
      await c2.query('BEGIN');
      nextNum = await billingService.generateInvoiceNumber(c2, companyAId);
      await c2.query('COMMIT');
    } finally {
      c2.release();
    }
    assert.notStrictEqual(nextNum, invoiceNumber);

    // Concurrent retention + refund on the same invoice
    const concInv = await createSettledInvoice({ tenders: [{ method: 'CASH', amount: 200 }] });
    const [archRes, refRes] = await Promise.all([
      (async () => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const r = await archiveGenuineInvoiceTx(c, {
            invoiceId: concInv.invoiceId,
            companyId: companyAId,
            archivedByUserId: cashierAId,
            reason: 'Concurrent retention'
          });
          await c.query('COMMIT');
          return r;
        } finally {
          c.release();
        }
      })(),
      billingService.refundInvoice(companyAId, cashierAId, concInv.invoiceId, {
        amount: 25,
        reason: 'Concurrent refund'
      })
    ]);

    assert.ok(archRes.retainedRecordId);
    assert.strictEqual(refRes.refundAmount, '25.00');
  });
});
