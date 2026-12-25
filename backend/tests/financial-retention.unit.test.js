const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  FinancialRetentionError,
  archiveGenuineInvoiceTx,
  getRetainedInvoiceByOriginalId,
  resolveFinancialInvoiceParent
} = require('../src/services/financial-retention.service');

describe('Financial Retention Service & Migration 041 Unit Tests', () => {
  it('should reject missing parameters or empty reason in archiveGenuineInvoiceTx', async () => {
    const fakeClient = { query: async () => ({ rows: [] }) };

    await assert.rejects(
      () => archiveGenuineInvoiceTx(fakeClient, { invoiceId: null, companyId: 'comp-1', reason: 'audit' }),
      (err) => err instanceof FinancialRetentionError && err.code === 'INVALID_RETENTION_PARAMS'
    );

    await assert.rejects(
      () => archiveGenuineInvoiceTx(fakeClient, { invoiceId: 'inv-1', companyId: 'comp-1', reason: '   ' }),
      (err) => err instanceof FinancialRetentionError && err.code === 'MISSING_ARCHIVE_REASON'
    );
  });

  it('should return idempotently when retained_financial_records already exists for original_invoice_id', async () => {
    const queries = [];
    const fakeClient = {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (sql.includes('FROM retained_financial_records')) {
          return {
            rows: [{
              id: 'ret-1',
              original_invoice_id: 'inv-1',
              company_id: 'comp-1',
              invoice_number: 'INV-20261220-00001',
              payment_status: 'PAID',
              grand_total: '500.00'
            }]
          };
        }
        return { rows: [] };
      }
    };

    const result = await archiveGenuineInvoiceTx(fakeClient, {
      invoiceId: 'inv-1',
      companyId: 'comp-1',
      archivedByUserId: 'admin-1',
      reason: 'Owner approved archival'
    });

    assert.strictEqual(result.alreadyArchived, true);
    assert.strictEqual(result.retainedRecordId, 'ret-1');
    assert.strictEqual(queries.length, 2);
    assert.ok(queries[0].sql.includes('pg_advisory_xact_lock'));
    assert.ok(queries[1].sql.includes('FROM retained_financial_records'));
  });

  it('should reject archiving PENDING operational invoices', async () => {
    const fakeClient = {
      query: async (sql) => {
        if (sql.includes('FROM retained_financial_records')) {
          return { rows: [] };
        }
        if (sql.includes('FROM invoices')) {
          return {
            rows: [{
              id: 'inv-pending',
              company_id: 'comp-1',
              payment_status: 'PENDING'
            }]
          };
        }
        return { rows: [] };
      }
    };

    await assert.rejects(
      () => archiveGenuineInvoiceTx(fakeClient, {
        invoiceId: 'inv-pending',
        companyId: 'comp-1',
        reason: 'Attempt archive'
      }),
      (err) => err instanceof FinancialRetentionError && err.code === 'PENDING_INVOICE_NOT_RETAINABLE'
    );
  });

  it('should archive PAID invoice, items, and reassign financial children non-destructively', async () => {
    const executedSql = [];
    const fakeClient = {
      query: async (sql, params) => {
        executedSql.push({ sql, params });
        if (sql.includes('FROM retained_financial_records')) {
          return { rows: [] };
        }
        if (sql.includes('FROM invoices')) {
          return {
            rows: [{
              id: 'inv-100',
              company_id: 'comp-1',
              cashier_id: 'cash-1',
              invoice_number: 'INV-20261220-00010',
              financial_year: '2026-27',
              counter_code: 'POS-01',
              company_legal_name_snapshot: 'Eightight Cafe',
              company_trade_name_snapshot: '8it Cafe',
              company_gstin_snapshot: '32AAACA0000A1Z0',
              company_address_snapshot: 'Kottakkal',
              company_state_code_snapshot: '32',
              cashier_name_snapshot: 'Cashier A',
              subtotal_gross: '200.00',
              total_discount_amount: '0.00',
              total_taxable_amount: '190.48',
              total_cgst_amount: '4.76',
              total_sgst_amount: '4.76',
              total_igst_amount: '0.00',
              total_cess_amount: '0.00',
              rounding_adjustment: '0.00',
              grand_total: '200.00',
              is_interstate: false,
              place_of_supply_state: '32',
              payment_status: 'PAID',
              order_type: 'PARCEL',
              table_session_id: null,
              table_number_snapshot: null,
              parcel_order_number: 'PCL-1',
              customer_name: 'Walk-in',
              notes: null,
              created_at: new Date('2026-12-20T10:00:00Z')
            }]
          };
        }
        if (sql.includes('FROM invoice_items')) {
          return {
            rows: [{
              id: 'item-1',
              product_id: 'prod-1',
              brand_id: 'brand-1',
              brand_name_snapshot: '8it Cafe',
              brand_code_snapshot: '8IT',
              item_name_snapshot: 'Spanish Latte',
              sku_snapshot: 'SKU-1',
              hsn_sac_code_snapshot: '996331',
              is_kitchen_item_snapshot: true,
              quantity: 1,
              unit_price: '200.00',
              gross_amount: '200.00',
              discount_amount: '0.00',
              taxable_value: '190.48',
              tax_rate_percentage: '5.00',
              cgst_rate: '2.50',
              cgst_amount: '4.76',
              sgst_rate: '2.50',
              sgst_amount: '4.76',
              igst_rate: '0.00',
              igst_amount: '0.00',
              cess_rate: '0.00',
              cess_amount: '0.00',
              rounding_residual: '0.00',
              line_total: '200.00',
              notes: null
            }]
          };
        }
        if (sql.includes('FROM payments')) {
          return {
            rows: [{
              id: 'pay-1',
              payment_method: 'CASH',
              amount: '200.00',
              status: 'SUCCESS',
              gateway_transaction_ref: null,
              paid_at: new Date('2026-12-20T10:00:05Z')
            }]
          };
        }
        if (sql.includes('INSERT INTO retained_financial_records')) {
          return {
            rows: [{
              id: 'ret-100',
              original_invoice_id: 'inv-100',
              company_id: 'comp-1',
              invoice_number: 'INV-20261220-00010',
              payment_status: 'PAID',
              grand_total: '200.00'
            }]
          };
        }
        if (sql.includes('INSERT INTO retained_financial_items')) {
          return { rows: [{ id: 'ret-item-1' }] };
        }
        if (sql.startsWith('UPDATE payments') || sql.startsWith('UPDATE gst_credit_note_items')) {
          return { rowCount: 1, rows: [] };
        }
        return { rowCount: 0, rows: [] };
      }
    };

    const result = await archiveGenuineInvoiceTx(fakeClient, {
      invoiceId: 'inv-100',
      companyId: 'comp-1',
      archivedByUserId: 'admin-1',
      reason: 'Genuine bill archival'
    });

    assert.strictEqual(result.alreadyArchived, false);
    assert.strictEqual(result.retainedRecordId, 'ret-100');
    assert.strictEqual(result.itemMap.get('item-1'), 'ret-item-1');
    assert.strictEqual(result.reassignedCounts.payments, 1);
    assert.strictEqual(result.reassignedCounts.creditNoteItems, 1);
    assert.ok(!executedSql.some((q) => q.sql.includes('DELETE FROM invoices')), 'Must be non-destructive');
  });

  it('should resolve operational parent first and fall back to retained record by original_invoice_id', async () => {
    const dbClient = {
      query: async (sql) => {
        if (sql.includes('FROM invoices')) {
          return { rows: [] };
        }
        if (sql.includes('FROM retained_financial_records')) {
          return {
            rows: [{
              id: 'ret-200',
              original_invoice_id: 'inv-200',
              company_id: 'comp-1',
              invoice_number: 'INV-20261220-00020',
              payment_status: 'PAID',
              grand_total: '350.00'
            }]
          };
        }
        return { rows: [] };
      }
    };

    const parent = await resolveFinancialInvoiceParent(dbClient, 'inv-200', 'comp-1');
    assert.strictEqual(parent.source, 'RETAINED');
    assert.strictEqual(parent.retainedRecordId, 'ret-200');
    assert.strictEqual(parent.operationalInvoiceId, null);

    const retainedDoc = await getRetainedInvoiceByOriginalId(dbClient, 'inv-200', 'comp-1');
    assert.strictEqual(retainedDoc.record_source, 'RETAINED');
    assert.strictEqual(retainedDoc.id, 'ret-200');
  });

  it('should verify migration 041 up/down SQL contains immutability, XOR constraints, and views', () => {
    const upSql = fs.readFileSync(
      path.join(__dirname, '../../database/migrations/041_financial_retention_foundation.up.sql'),
      'utf8'
    );
    const downSql = fs.readFileSync(
      path.join(__dirname, '../../database/migrations/041_financial_retention_foundation.down.sql'),
      'utf8'
    );

    assert.ok(upSql.includes('CREATE TABLE IF NOT EXISTS retained_financial_records'));
    assert.ok(upSql.includes('CREATE TABLE IF NOT EXISTS retained_financial_items'));
    assert.ok(upSql.includes('fn_retained_financial_immutable'));
    assert.ok(upSql.includes('chk_payments_single_parent'));
    assert.ok(upSql.includes('chk_refund_vouchers_single_parent'));
    assert.ok(upSql.includes('chk_refund_allocations_single_parent'));
    assert.ok(upSql.includes('chk_gst_credit_notes_single_parent'));
    assert.ok(upSql.includes('chk_gst_credit_note_items_single_parent'));
    assert.ok(upSql.includes('CREATE OR REPLACE VIEW v_financial_invoices'));
    assert.ok(upSql.includes('CREATE OR REPLACE VIEW v_financial_invoice_items'));
    assert.ok(upSql.includes('reconciliation_metadata'));
    assert.ok(downSql.includes('IF EXISTS (SELECT 1 FROM retained_financial_records LIMIT 1)'));
  });
});
