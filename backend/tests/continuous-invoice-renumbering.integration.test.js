/**
 * Continuous Daily Invoice Numbering — Real PostgreSQL Integration Tests
 *
 * Verifies trg_invoices_continuous_renumber (Migration 048) across:
 * 1. Removing the first invoice
 * 2. Removing a middle invoice (e.g. 00004 from 00001..00007)
 * 3. Removing the last invoice
 * 4. Removing multiple invoices in one DELETE
 * 5. Maintaining independent sequences for different dates
 * 6. Generating the next invoice number without gaps via generateInvoiceNumber
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { pool } = require('../src/config/database');
const { generateInvoiceNumber } = require('../src/services/billing.service');

describe('Continuous Daily Invoice Numbering (Migration 048 Trigger)', () => {
  let companyId;
  let cashierId;

  before(async () => {
    companyId = crypto.randomUUID();
    cashierId = crypto.randomUUID();
    const suf = Date.now().toString(36).slice(-4).toUpperCase();

    await pool.query(
      `INSERT INTO companies (id, legal_name, trade_name, gstin, phone, email, address_line1, city, state_name, state_code, pincode, currency_code, is_active)
       VALUES ($1, 'Test Cafe Renum', '8it Renum', $2, '+919876543210', 'renum@example.com', 'Street 1', 'Kottakkal', 'Kerala', '32', '676503', 'INR', TRUE)`,
      [companyId, `32RENU${suf}A1Z5`]
    );

    const roleCashier = await pool.query(`SELECT id FROM roles WHERE code = 'CASHIER' LIMIT 1`);
    await pool.query(
      `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active, token_version)
       VALUES ($1, $2, $3, $4, 'Cashier Renum', 'hash', TRUE, 1)`,
      [cashierId, companyId, roleCashier.rows[0].id, `cashier_renum_${suf}`]
    );
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM invoices WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM invoice_sequences WHERE company_id = $1`, [companyId]);
  });

  after(async () => {
    await pool.query(`DELETE FROM invoices WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM invoice_sequences WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM users WHERE company_id = $1`, [companyId]);
    await pool.query(`DELETE FROM companies WHERE id = $1`, [companyId]);
  });

  async function seedPaidInvoices(dateStr, count) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const [y, m, d] = [Number(dateStr.slice(0, 4)), Number(dateStr.slice(4, 6)), Number(dateStr.slice(6, 8))];
      const refDate = new Date(Date.UTC(y, m - 1, d, 6, 0, 0));
      for (let i = 1; i <= count; i++) {
        const invNum = await generateInvoiceNumber(client, companyId, refDate);
        await client.query(
          `INSERT INTO invoices (
             id, company_id, cashier_id, invoice_number, financial_year,
             company_legal_name_snapshot, company_gstin_snapshot, company_address_snapshot,
             company_state_code_snapshot, cashier_name_snapshot,
             subtotal_gross, total_taxable_amount, total_cgst_amount, total_sgst_amount,
             total_igst_amount, total_cess_amount, rounding_adjustment, grand_total,
             order_type, payment_status, created_at
           ) VALUES (
             $1, $2, $3, $4, '2026-27',
             'Test Cafe Renum', '32RENUTEST1A1Z5', 'Street 1, Kottakkal',
             '32', 'Cashier Renum',
             100.00, 100.00, 0.00, 0.00, 0.00, 0.00, 0.00, 100.00,
             'PARCEL', 'PAID', $5
           )`,
          [crypto.randomUUID(), companyId, cashierId, invNum, new Date(refDate.getTime() + i * 1000)]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async function getNumbers(dateStr) {
    const res = await pool.query(
      `SELECT invoice_number FROM invoices
       WHERE company_id = $1 AND invoice_number LIKE $2
       ORDER BY LENGTH(invoice_number) ASC, invoice_number ASC`,
      [companyId, `INV-${dateStr}-%`]
    );
    return res.rows.map((r) => r.invoice_number);
  }

  it('1. Removing the first invoice (00001)', async () => {
    await seedPaidInvoices('20261216', 5);
    const before = await getNumbers('20261216');
    await pool.query(`DELETE FROM invoices WHERE company_id = $1 AND invoice_number = 'INV-20261216-00001'`, [companyId]);
    const after = await getNumbers('20261216');
    console.log('[PG Scenario 1] Before:', before, '-> After:', after);
    assert.deepStrictEqual(after, [
      'INV-20261216-00001',
      'INV-20261216-00002',
      'INV-20261216-00003',
      'INV-20261216-00004'
    ]);
  });

  it('2. Removing a middle invoice (00004 from 00001..00007)', async () => {
    await seedPaidInvoices('20261216', 7);
    const before = await getNumbers('20261216');
    await pool.query(`DELETE FROM invoices WHERE company_id = $1 AND invoice_number = 'INV-20261216-00004'`, [companyId]);
    const after = await getNumbers('20261216');
    console.log('[PG Scenario 2] Before:', before, '-> After:', after);
    assert.deepStrictEqual(after, [
      'INV-20261216-00001',
      'INV-20261216-00002',
      'INV-20261216-00003',
      'INV-20261216-00004',
      'INV-20261216-00005',
      'INV-20261216-00006'
    ]);
  });

  it('3. Removing the last invoice (00005)', async () => {
    await seedPaidInvoices('20261216', 5);
    const before = await getNumbers('20261216');
    await pool.query(`DELETE FROM invoices WHERE company_id = $1 AND invoice_number = 'INV-20261216-00005'`, [companyId]);
    const after = await getNumbers('20261216');
    console.log('[PG Scenario 3] Before:', before, '-> After:', after);
    assert.deepStrictEqual(after, [
      'INV-20261216-00001',
      'INV-20261216-00002',
      'INV-20261216-00003',
      'INV-20261216-00004'
    ]);
  });

  it('4. Removing multiple invoices (00002, 00004, 00006)', async () => {
    await seedPaidInvoices('20261216', 7);
    const before = await getNumbers('20261216');
    await pool.query(
      `DELETE FROM invoices WHERE company_id = $1 AND invoice_number = ANY($2::text[])`,
      [companyId, ['INV-20261216-00002', 'INV-20261216-00004', 'INV-20261216-00006']]
    );
    const after = await getNumbers('20261216');
    console.log('[PG Scenario 4] Before:', before, '-> After:', after);
    assert.deepStrictEqual(after, [
      'INV-20261216-00001',
      'INV-20261216-00002',
      'INV-20261216-00003',
      'INV-20261216-00004'
    ]);
  });

  it('5. Maintaining independent sequences for different dates', async () => {
    await seedPaidInvoices('20261216', 4);
    await seedPaidInvoices('20261217', 3);
    await pool.query(`DELETE FROM invoices WHERE company_id = $1 AND invoice_number = 'INV-20261216-00002'`, [companyId]);
    const d16 = await getNumbers('20261216');
    const d17 = await getNumbers('20261217');
    console.log('[PG Scenario 5] 20261216:', d16, '| 20261217:', d17);
    assert.deepStrictEqual(d16, ['INV-20261216-00001', 'INV-20261216-00002', 'INV-20261216-00003']);
    assert.deepStrictEqual(d17, ['INV-20261217-00001', 'INV-20261217-00002', 'INV-20261217-00003']);
  });

  it('6. Generating the next invoice number without gaps via generateInvoiceNumber', async () => {
    await seedPaidInvoices('20261216', 7);
    await pool.query(`DELETE FROM invoices WHERE company_id = $1 AND invoice_number = 'INV-20261216-00004'`, [companyId]);
    const client = await pool.connect();
    let nextNum;
    try {
      await client.query('BEGIN');
      nextNum = await generateInvoiceNumber(client, companyId, new Date(Date.UTC(2026, 11, 16, 6, 0, 0)));
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    console.log('[PG Scenario 6] Next generated after deleting 00004:', nextNum);
    assert.strictEqual(nextNum, 'INV-20261216-00007');
  });
});
