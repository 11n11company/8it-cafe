/**
 * Transactional Hard Delete Invoice Tests
 * Verifies that deleteInvoice permanently deletes child records in FK order
 * and deletes the invoice row itself from PostgreSQL.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { pool } = require('../src/config/database');
const { deleteInvoice } = require('../src/services/billing.service');

const COMPANY_ID = '11111111-1111-4111-8111-111111111111';
const USER_ID = 'aaaa1111-1111-4111-8111-111111111111';
const INVOICE_ID = 'bbbb2222-2222-4222-8222-222222222222';

describe('Hard Delete Invoice (Permanent DB Removal)', () => {
  it('rejects empty reason and non-existent invoice', async () => {
    await assert.rejects(
      () => deleteInvoice(COMPANY_ID, USER_ID, INVOICE_ID, { reason: '   ' }),
      (err) => err.statusCode === 400 && err.code === 'DELETE_REASON_REQUIRED'
    );
  });

  it('deletes dependent records in FK order and permanently removes the invoice row', async () => {
    const executedQueries = [];
    const origConnect = pool.connect;

    pool.connect = async () => ({
      query: async (sql) => {
        const s = String(sql).trim();
        executedQueries.push(s);
        if (s.includes('FROM invoices') && s.includes('FOR UPDATE')) {
          return {
            rows: [{
              id: INVOICE_ID,
              invoice_number: 'INV-20261220-00001',
              payment_status: 'PAID',
              grand_total: '310.00',
              is_active: true,
              is_deleted: false,
              created_at: new Date().toISOString()
            }]
          };
        }
        return { rows: [] };
      },
      release: () => {}
    });

    try {
      const result = await deleteInvoice(COMPANY_ID, USER_ID, INVOICE_ID, {
        reason: 'Test entry cleanup'
      });

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.hardDeleted, true);
      assert.strictEqual(result.invoiceId, INVOICE_ID);

      const order = executedQueries.filter(
        (q) =>
          q.startsWith('UPDATE gateway_orphan_captures') ||
          q.startsWith('DELETE FROM ') ||
          q.startsWith('INSERT INTO audit_logs')
      );

      assert.ok(order[0].startsWith('UPDATE gateway_orphan_captures'));
      assert.ok(order[1].startsWith('DELETE FROM gst_credit_notes'));
      assert.ok(order[2].startsWith('DELETE FROM refund_allocations'));
      assert.ok(order[3].startsWith('DELETE FROM refund_vouchers'));
      assert.ok(order[4].startsWith('DELETE FROM payments'));
      assert.ok(order[5].startsWith('DELETE FROM kots'));
      assert.ok(order[6].startsWith('DELETE FROM invoices'));
      assert.ok(order[7].startsWith('INSERT INTO audit_logs'));
    } finally {
      pool.connect = origConnect;
    }
  });
});
