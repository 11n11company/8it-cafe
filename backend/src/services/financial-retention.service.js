/**
 * Non-destructive Financial Retention Service (Phase 2 Foundation)
 * Archives genuine completed invoice headers and normalized line items into
 * immutable retention tables and reassigns financial child rows via the
 * dual-parent XOR architecture without deleting operational invoice rows.
 */

const nodeCrypto = require('crypto');

class FinancialRetentionError extends Error {
  constructor(message, code = 'FINANCIAL_RETENTION_ERROR', statusCode = 400) {
    super(message);
    this.name = 'FinancialRetentionError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Archive an operational invoice and its line items into retained_financial_records
 * and retained_financial_items within an active transaction, and reassign
 * payments, refund_vouchers, refund_allocations, gst_credit_notes, and
 * gst_credit_note_items to the retained parent.
 *
 * Non-destructive: does NOT delete the operational invoice row.
 */
async function archiveGenuineInvoiceTx(
  client,
  {
    invoiceId,
    companyId,
    archivedByUserId = null,
    reason,
    retentionReason = 'GENUINE_OPERATIONAL_REMOVAL'
  }
) {
  if (!invoiceId || !companyId) {
    throw new FinancialRetentionError(
      'invoiceId and companyId are required for financial retention.',
      'INVALID_RETENTION_PARAMS',
      400
    );
  }

  const lifecycleLockHash = nodeCrypto.createHash('sha256').update(`invoice_lifecycle:${companyId}:${invoiceId}`).digest().readInt32BE(0);
  await client.query('SELECT pg_advisory_xact_lock($1)', [lifecycleLockHash]);
  if (!reason || String(reason).trim().length === 0) {
    throw new FinancialRetentionError(
      'A non-empty archival reason is required.',
      'MISSING_ARCHIVE_REASON',
      400
    );
  }

  // Idempotency check: prevent duplicate retention records for the same original invoice
  const existingRetained = await client.query(
    `SELECT id, original_invoice_id, company_id, invoice_number, payment_status, grand_total
     FROM retained_financial_records
     WHERE original_invoice_id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );

  if (existingRetained.rows.length > 0) {
    return {
      alreadyArchived: true,
      retainedRecordId: existingRetained.rows[0].id,
      originalInvoiceId: invoiceId,
      record: existingRetained.rows[0],
      itemMap: new Map(),
      reassignedCounts: {
        payments: 0,
        refundVouchers: 0,
        refundAllocations: 0,
        creditNotes: 0,
        creditNoteItems: 0
      }
    };
  }

  // Lock operational invoice row
  const invRes = await client.query(
    `SELECT *
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId]
  );

  if (invRes.rows.length === 0) {
    throw new FinancialRetentionError(
      'Operational invoice not found for tenant company.',
      'INVOICE_NOT_FOUND',
      404
    );
  }

  const inv = invRes.rows[0];
  if (inv.payment_status === 'PENDING') {
    throw new FinancialRetentionError(
      'Unsettled PENDING draft invoices cannot be archived as genuine retained financial records.',
      'PENDING_INVOICE_NOT_RETAINABLE',
      400
    );
  }

  const itemsRes = await client.query(
    `SELECT *
     FROM invoice_items
     WHERE invoice_id = $1 AND company_id = $2
     ORDER BY id ASC
     FOR UPDATE`,
    [invoiceId, companyId]
  );

  const paymentsRes = await client.query(
    `SELECT id, payment_method, amount, status, gateway_transaction_ref, created_at
     FROM payments
     WHERE invoice_id = $1 AND company_id = $2
     ORDER BY created_at ASC, id ASC`,
    [invoiceId, companyId]
  );

  const snapshot = {
    invoiceId: inv.id,
    invoiceNumber: inv.invoice_number,
    financialYear: inv.financial_year,
    paymentStatus: inv.payment_status,
    grandTotal: inv.grand_total,
    itemsCount: itemsRes.rows.length,
    paymentRefs: paymentsRes.rows.map((p) => ({
      id: p.id,
      method: p.payment_method,
      amount: p.amount,
      status: p.status,
      gatewayTransactionRef: p.gateway_transaction_ref || null,
      createdAt: p.created_at
    }))
  };

  const retainedRes = await client.query(
    `INSERT INTO retained_financial_records (
       original_invoice_id, company_id, cashier_id, invoice_number, financial_year, counter_code,
       company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
       company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
       subtotal_gross, total_discount_amount, total_taxable_amount,
       total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
       rounding_adjustment, grand_total, currency, is_interstate, place_of_supply_state,
       payment_status, order_type, table_session_id, table_number_snapshot,
       parcel_order_number, customer_name, notes, original_created_at,
       retention_reason, archived_by_user_id, archived_reason, invoice_snapshot
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9,
       $10, $11, $12,
       $13, $14, $15,
       $16, $17, $18, $19,
       $20, $21, 'INR', $22, $23,
       $24, $25, $26, $27,
       $28, $29, $30, $31,
       $32, $33, $34, $35::jsonb
     )
     RETURNING id, original_invoice_id, company_id, invoice_number, payment_status, grand_total`,
    [
      inv.id,
      inv.company_id,
      inv.cashier_id,
      inv.invoice_number,
      inv.financial_year,
      inv.counter_code,
      inv.company_legal_name_snapshot,
      inv.company_trade_name_snapshot,
      inv.company_gstin_snapshot,
      inv.company_address_snapshot,
      inv.company_state_code_snapshot,
      inv.cashier_name_snapshot,
      inv.subtotal_gross,
      inv.total_discount_amount,
      inv.total_taxable_amount,
      inv.total_cgst_amount,
      inv.total_sgst_amount,
      inv.total_igst_amount,
      inv.total_cess_amount,
      inv.rounding_adjustment,
      inv.grand_total,
      inv.is_interstate,
      inv.place_of_supply_state,
      inv.payment_status,
      inv.order_type,
      inv.table_session_id,
      inv.table_number_snapshot,
      inv.parcel_order_number,
      inv.customer_name,
      inv.notes,
      inv.created_at,
      retentionReason,
      archivedByUserId,
      String(reason).trim(),
      JSON.stringify(snapshot)
    ]
  );

  const retainedRecord = retainedRes.rows[0];
  const retainedRecordId = retainedRecord.id;
  const itemMap = new Map();

  for (const item of itemsRes.rows) {
    const retItemRes = await client.query(
      `INSERT INTO retained_financial_items (
         retained_record_id, company_id, original_invoice_item_id, product_id, brand_id,
         brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
         hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
         gross_amount, discount_amount, taxable_value, tax_rate_percentage,
         cgst_rate, cgst_amount, sgst_rate, sgst_amount,
         igst_rate, igst_amount, cess_rate, cess_amount,
         rounding_residual, line_total, notes
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8, $9,
         $10, $11, $12, $13,
         $14, $15, $16, $17,
         $18, $19, $20, $21,
         $22, $23, $24, $25,
         $26, $27, $28
       )
       RETURNING id`,
      [
        retainedRecordId,
        companyId,
        item.id,
        item.product_id,
        item.brand_id,
        item.brand_name_snapshot,
        item.brand_code_snapshot,
        item.item_name_snapshot,
        item.sku_snapshot,
        item.hsn_sac_code_snapshot,
        item.is_kitchen_item_snapshot,
        item.quantity,
        item.unit_price,
        item.gross_amount,
        item.discount_amount,
        item.taxable_value,
        item.tax_rate_percentage,
        item.cgst_rate,
        item.cgst_amount,
        item.sgst_rate,
        item.sgst_amount,
        item.igst_rate,
        item.igst_amount,
        item.cess_rate || 0,
        item.cess_amount || 0,
        item.rounding_residual || 0,
        item.line_total,
        item.notes
      ]
    );
    itemMap.set(item.id, retItemRes.rows[0].id);
  }

  // Reassign financial child tables atomically via dual-parent XOR columns
  const payReassign = await client.query(
    `UPDATE payments
     SET retained_record_id = $1, invoice_id = NULL
     WHERE invoice_id = $2 AND company_id = $3`,
    [retainedRecordId, invoiceId, companyId]
  );

  const voucherReassign = await client.query(
    `UPDATE refund_vouchers
     SET retained_record_id = $1, invoice_id = NULL
     WHERE invoice_id = $2 AND company_id = $3`,
    [retainedRecordId, invoiceId, companyId]
  );

  const allocReassign = await client.query(
    `UPDATE refund_allocations
     SET retained_record_id = $1, invoice_id = NULL
     WHERE invoice_id = $2 AND company_id = $3`,
    [retainedRecordId, invoiceId, companyId]
  );

  const cnReassign = await client.query(
    `UPDATE gst_credit_notes
     SET retained_record_id = $1, invoice_id = NULL
     WHERE invoice_id = $2 AND company_id = $3`,
    [retainedRecordId, invoiceId, companyId]
  );

  let creditNoteItemsReassigned = 0;
  for (const [originalItemId, retainedItemId] of itemMap.entries()) {
    const cniReassign = await client.query(
      `UPDATE gst_credit_note_items
       SET retained_record_item_id = $1, invoice_item_id = NULL
       WHERE invoice_item_id = $2 AND company_id = $3`,
      [retainedItemId, originalItemId, companyId]
    );
    creditNoteItemsReassigned += cniReassign.rowCount || 0;
  }

  return {
    alreadyArchived: false,
    retainedRecordId,
    originalInvoiceId: invoiceId,
    record: retainedRecord,
    itemMap,
    reassignedCounts: {
      payments: payReassign.rowCount || 0,
      refundVouchers: voucherReassign.rowCount || 0,
      refundAllocations: allocReassign.rowCount || 0,
      creditNotes: cnReassign.rowCount || 0,
      creditNoteItems: creditNoteItemsReassigned
    }
  };
}

/**
 * Retrieve a retained financial record and its items, payments, refunds, and credit notes
 * by the original operational invoice ID.
 */
async function getRetainedInvoiceByOriginalId(dbClient, invoiceId, companyId) {
  const recRes = await dbClient.query(
    `SELECT *
     FROM retained_financial_records
     WHERE original_invoice_id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );

  if (recRes.rows.length === 0) {
    return null;
  }

  const record = recRes.rows[0];
  const [itemsRes, paymentsRes, vouchersRes, creditNotesRes] = await Promise.all([
    dbClient.query(
      `SELECT * FROM retained_financial_items WHERE retained_record_id = $1 AND company_id = $2 ORDER BY id ASC`,
      [record.id, companyId]
    ),
    dbClient.query(
      `SELECT * FROM payments WHERE retained_record_id = $1 AND company_id = $2 ORDER BY created_at ASC`,
      [record.id, companyId]
    ),
    dbClient.query(
      `SELECT * FROM refund_vouchers WHERE retained_record_id = $1 AND company_id = $2 ORDER BY created_at DESC`,
      [record.id, companyId]
    ),
    dbClient.query(
      `SELECT * FROM gst_credit_notes WHERE retained_record_id = $1 AND company_id = $2 ORDER BY created_at DESC`,
      [record.id, companyId]
    )
  ]);

  return {
    ...record,
    record_source: 'RETAINED',
    items: itemsRes.rows,
    payments: paymentsRes.rows,
    refund_vouchers: vouchersRes.rows,
    credit_notes: creditNotesRes.rows
  };
}

/**
 * Resolve either an operational invoice or a retained financial record by original invoice ID.
 */
async function resolveFinancialInvoiceParent(dbClient, invoiceId, companyId, { lock = false } = {}) {
  const lockClause = lock ? 'FOR UPDATE' : '';
  const retRes = await dbClient.query(
    `SELECT id, original_invoice_id, company_id, invoice_number, financial_year,
            place_of_supply_state, is_interstate, customer_name, payment_status,
            original_created_at AS created_at, grand_total
     FROM retained_financial_records
     WHERE original_invoice_id = $1 AND company_id = $2
     ${lockClause}`,
    [invoiceId, companyId]
  );

  if (retRes.rows.length > 0) {
    return {
      source: 'RETAINED',
      operationalInvoiceId: null,
      retainedRecordId: retRes.rows[0].id,
      record: retRes.rows[0]
    };
  }

  const invRes = await dbClient.query(
    `SELECT id, company_id, invoice_number, financial_year, place_of_supply_state,
            is_interstate, customer_name, payment_status, is_active, created_at, grand_total
     FROM invoices
     WHERE id = $1 AND company_id = $2
     ${lockClause}`,
    [invoiceId, companyId]
  );

  if (invRes.rows.length > 0) {
    return {
      source: 'OPERATIONAL',
      operationalInvoiceId: invRes.rows[0].id,
      retainedRecordId: null,
      record: invRes.rows[0]
    };
  }

  return null;
}

module.exports = {
  FinancialRetentionError,
  archiveGenuineInvoiceTx,
  getRetainedInvoiceByOriginalId,
  resolveFinancialInvoiceParent
};
