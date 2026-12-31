/**
 * Cafe Cloud POS - Billing & Invoice Management Service
 * Handles cart calculation previews, draft invoice creation, draft basket editing,
 * atomic checkout settlement, voiding, refunds, and orphan capture recovery.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const logger = require('../utils/logger');
const { recordAuditEventTx } = require('./audit.service');
const { publishEventTx } = require('./realtime-events.service');
const { calculateLineTax, resolvePlaceOfSupply } = require('./gst-calculation.service');
const { stringToPaise, paiseToString, roundDiv } = require('../utils/tax-decimal');
const { consumeStockForInvoiceTx, recordStockMovementTx } = require('./inventory.service');
const kotService = require('./kot.service');
const { assertCloudWriteAllowedTx } = require('./hybrid-gateway.service');
const { maybeEnqueueLocalOutboxTx } = require('./hybrid-sync.service');
const { recordReplicaDeltaTx } = require('./replica-delta.service');
const {
  archiveGenuineInvoiceTx,
  resolveFinancialInvoiceParent,
  getRetainedInvoiceByOriginalId
} = require('./financial-retention.service');

const ALLOWED_PAYMENT_METHODS = new Set(['CASH', 'UPI', 'CARD', 'OTHER']);

class BillingError extends Error {
  constructor(message, code, statusCode = 400, details = null) {
    super(message);
    this.name = 'BillingError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Calculates current financial year string (e.g. '2026-27').
 * In India, FY runs from April 1 to March 31.
 */
function getFinancialYear(date = new Date()) {
  const year = date.getFullYear();
  const month = date.getMonth() + 1; // 1-indexed
  if (month >= 4) {
    const nextYearShort = String((year + 1) % 100).padStart(2, '0');
    return `${year}-${nextYearShort}`;
  } else {
    const currentYearShort = String(year % 100).padStart(2, '0');
    return `${year - 1}-${currentYearShort}`;
  }
}

/**
 * Atomically generates sequence-safe daily invoice numbering per company
 * backed by persistent invoice_sequences (prevents reuse after hard deletion),
 * resetting at 12:00 AM (midnight) in the store timezone (default Asia/Kolkata).
 * Format: INV-YYYYMMDD-XXXXX (e.g. INV-20261220-00001).
 */
async function generateInvoiceNumber(client, companyId, date = new Date(), options = {}) {
  const timeZone = process.env.STORE_TIMEZONE || 'Asia/Kolkata';
  const yyyymmdd = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date).replace(/-/g, '');

  const rawPrefix = options.invoiceSeriesPrefix || process.env.HYBRID_INVOICE_PREFIX || '';
  const cleanPrefix = String(rawPrefix).trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  const periodPrefix = cleanPrefix ? `INV-${yyyymmdd}-${cleanPrefix}-` : `INV-${yyyymmdd}-`;

  // Lock company-level daily sequence via transaction advisory lock
  const lockKey = crypto.createHash('sha256').update(`invoice_seq:${companyId}:${yyyymmdd}`).digest().readInt32BE(0);
  await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

  const res = await client.query(
    `SELECT invoice_number
     FROM (
       SELECT invoice_number
       FROM invoices
       WHERE company_id = $1 AND invoice_number LIKE $2
       UNION ALL
       SELECT invoice_number
       FROM retained_financial_records
       WHERE company_id = $1 AND invoice_number LIKE $2
     ) combined_nums
     ORDER BY LENGTH(invoice_number) DESC, invoice_number DESC
     LIMIT 1`,
    [companyId, `${periodPrefix}%`]
  );

  let existingMax = 0;
  if (res.rows.length > 0) {
    const lastNum = res.rows[0].invoice_number;
    const parts = lastNum.split('-');
    const lastSeq = parseInt(parts[parts.length - 1], 10);
    if (!Number.isNaN(lastSeq)) {
      existingMax = lastSeq;
    }
  }

  const candidateNext = existingMax + 1;

  // Persist monotonic counter in invoice_sequences so hard-deleted numbers are never reused
  const seqRes = await client.query(
    `INSERT INTO invoice_sequences (id, company_id, financial_year, prefix, current_number)
     VALUES ($1, $2, $3, 'INV', $4)
     ON CONFLICT (company_id, financial_year, prefix)
     DO UPDATE SET
       current_number = GREATEST(invoice_sequences.current_number + 1, EXCLUDED.current_number),
       updated_at = clock_timestamp()
     RETURNING current_number`,
    [crypto.randomUUID(), companyId, yyyymmdd, candidateNext]
  );

  const nextSeq = seqRes.rows[0]?.current_number
    ? Number(seqRes.rows[0].current_number)
    : candidateNext;

  return `${periodPrefix}${String(nextSeq).padStart(5, '0')}`;
}

/**
 * Pure server-authoritative cart preview calculation.
 */
async function calculateCartPreview(companyId, payload, dbClient = null) {
  const client = dbClient || pool;
  const {
    items,
    supplyClassification = 'TAKEAWAY',
    destinationStateCode = null
  } = payload;

  if (!Array.isArray(items) || items.length === 0) {
    throw new BillingError('Cart must contain at least one item.', 'EMPTY_CART', 400);
  }

  // Fetch company state
  const compRes = await client.query(
    'SELECT state_code FROM companies WHERE id = $1 AND is_active = TRUE',
    [companyId]
  );
  if (compRes.rows.length === 0) {
    throw new BillingError('Tenant company not found or inactive.', 'COMPANY_NOT_FOUND', 404);
  }
  const companyStateCode = compRes.rows[0].state_code;

  // Resolve place of supply
  const posResolution = resolvePlaceOfSupply(companyStateCode, supplyClassification, destinationStateCode);
  const placeOfSupplyState = posResolution.placeOfSupplyStateCode;
  const isInterstate = posResolution.isInterstate;

  // Fetch products and active tax rates
  const productIds = items.map(i => i.productId || i.product_id);
  const prodRes = await client.query(
    `SELECT p.id, p.company_id, p.brand_id, p.name, p.sku, p.base_price AS price, p.is_tax_inclusive,
            p.hsn_sac_code, p.is_kitchen_item, p.is_active, p.tax_rate_id,
            b.name AS brand_name, b.code AS brand_code,
            t.rate_percentage, t.cess_rate, t.is_active AS tax_rate_active
     FROM products p
     JOIN brands b ON p.brand_id = b.id
     JOIN tax_rates t ON p.tax_rate_id = t.id
     WHERE p.id = ANY($1::uuid[]) AND p.company_id = $2`,
    [productIds, companyId]
  );

  const productMap = new Map();
  for (const r of prodRes.rows) {
    productMap.set(r.id, r);
  }

  let totalGrossPaise = 0n;
  let totalDiscountPaise = 0n;
  let totalTaxablePaise = 0n;
  let totalCgstPaise = 0n;
  let totalSgstPaise = 0n;
  let totalIgstPaise = 0n;
  let totalCessPaise = 0n;
  let totalResidualPaise = 0n;
  let grandTotalPaise = 0n;

  const calculatedItems = [];
  const brandBreakdown = {};

  for (const rawItem of items) {
    const pid = rawItem.productId || rawItem.product_id;
    const prod = productMap.get(pid);
    if (!prod) {
      throw new BillingError(`Product ${pid} not found under tenant company.`, 'PRODUCT_NOT_FOUND', 404);
    }
    if (!prod.is_active) {
      throw new BillingError(`Product "${prod.name}" is inactive.`, 'PRODUCT_INACTIVE', 400);
    }
    if (!prod.tax_rate_active) {
      throw new BillingError(`Tax rate for product "${prod.name}" is inactive.`, 'TAX_RATE_INACTIVE', 400);
    }

    const qty = parseInt(rawItem.quantity, 10);
    if (Number.isNaN(qty) || qty <= 0) {
      throw new BillingError(`Invalid quantity for product "${prod.name}". Must be > 0.`, 'INVALID_QUANTITY', 400);
    }

    const unitPricePaise = stringToPaise(prod.price);
    const taxRateHundredths = BigInt(Math.round(parseFloat(prod.rate_percentage) * 100));
    const cessRateHundredths = BigInt(Math.round(parseFloat(prod.cess_rate || '0.00') * 100));

    const lineCalc = calculateLineTax({
      unitPricePaise,
      quantity: BigInt(qty),
      isTaxInclusive: prod.is_tax_inclusive,
      taxRateHundredths,
      cessRateHundredths,
      isInterstate
    });

    totalGrossPaise += lineCalc.grossAmountPaise;
    totalTaxablePaise += lineCalc.taxableValuePaise;
    totalCgstPaise += lineCalc.cgstAmountPaise;
    totalSgstPaise += lineCalc.sgstAmountPaise;
    totalIgstPaise += lineCalc.igstAmountPaise;
    totalCessPaise += lineCalc.cessAmountPaise;
    totalResidualPaise += lineCalc.roundingResidualPaise;
    grandTotalPaise += lineCalc.lineTotalPaise;

    calculatedItems.push({
      productId: prod.id,
      brandId: prod.brand_id,
      brandName: prod.brand_name,
      brandCode: prod.brand_code,
      itemName: prod.name,
      sku: prod.sku,
      hsnSacCode: prod.hsn_sac_code || null,
      isKitchenItem: Boolean(prod.is_kitchen_item),
      quantity: qty,
      unitPrice: prod.price,
      grossAmount: paiseToString(lineCalc.grossAmountPaise),
      discountAmount: '0.00',
      taxableValue: paiseToString(lineCalc.taxableValuePaise),
      taxRatePercentage: prod.rate_percentage,
      cgstRate: isInterstate ? '0.00' : paiseToString(taxRateHundredths / 2n),
      cgstAmount: paiseToString(lineCalc.cgstAmountPaise),
      sgstRate: isInterstate ? '0.00' : paiseToString(taxRateHundredths / 2n),
      sgstAmount: paiseToString(lineCalc.sgstAmountPaise),
      igstRate: isInterstate ? prod.rate_percentage : '0.00',
      igstAmount: paiseToString(lineCalc.igstAmountPaise),
      cessRate: prod.cess_rate || '0.00',
      cessAmount: paiseToString(lineCalc.cessAmountPaise),
      roundingResidual: paiseToString(lineCalc.roundingResidualPaise),
      lineTotal: paiseToString(lineCalc.lineTotalPaise),
      notes: rawItem.notes || null
    });

    // Brand aggregation
    const bName = prod.brand_name;
    if (!brandBreakdown[bName]) {
      brandBreakdown[bName] = {
        brandId: prod.brand_id,
        brandName: bName,
        taxable: 0n,
        cgst: 0n,
        sgst: 0n,
        igst: 0n,
        cess: 0n,
        total: 0n
      };
    }
    brandBreakdown[bName].taxable += lineCalc.taxableValuePaise;
    brandBreakdown[bName].cgst += lineCalc.cgstAmountPaise;
    brandBreakdown[bName].sgst += lineCalc.sgstAmountPaise;
    brandBreakdown[bName].igst += lineCalc.igstAmountPaise;
    brandBreakdown[bName].cess += lineCalc.cessAmountPaise;
    brandBreakdown[bName].total += lineCalc.lineTotalPaise;
  }

  // Format brand breakdown
  const formattedBrandBreakdown = {};
  for (const [key, val] of Object.entries(brandBreakdown)) {
    formattedBrandBreakdown[key] = {
      brandId: val.brandId,
      taxable: paiseToString(val.taxable),
      cgst: paiseToString(val.cgst),
      sgst: paiseToString(val.sgst),
      igst: paiseToString(val.igst),
      cess: paiseToString(val.cess),
      total: paiseToString(val.total)
    };
  }

  return {
    companyStateCode,
    placeOfSupplyStateCode: placeOfSupplyState,
    isInterstate,
    subtotalGross: paiseToString(totalGrossPaise),
    totalDiscountAmount: paiseToString(totalDiscountPaise),
    totalTaxableAmount: paiseToString(totalTaxablePaise),
    totalCgstAmount: paiseToString(totalCgstPaise),
    totalSgstAmount: paiseToString(totalSgstPaise),
    totalIgstAmount: paiseToString(totalIgstPaise),
    totalCessAmount: paiseToString(totalCessPaise),
    roundingAdjustment: paiseToString(totalResidualPaise),
    grandTotal: paiseToString(grandTotalPaise),
    items: calculatedItems,
    brandBreakdown: formattedBrandBreakdown
  };
}

/**
 * Creates draft or immediate-checkout invoice with historical snapshots.
 */
async function createInvoice(companyId, userId, payload, idempotencyKey = null) {
  const client = await pool.connect();
  let clientReleased = false;
  const releaseClientOnce = () => {
    if (!clientReleased) {
      clientReleased = true;
      client.release();
    }
  };
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Fetch user and company snapshots
    const userRes = await client.query(
      `SELECT u.id, u.full_name, c.legal_name, c.trade_name, c.gstin,
              c.address_line1, c.city, c.state_code, c.pincode
       FROM users u
       JOIN companies c ON u.company_id = c.id
       WHERE u.id = $1 AND u.company_id = $2 AND u.is_active = TRUE AND c.is_active = TRUE`,
      [userId, companyId]
    );

    if (userRes.rows.length === 0) {
      throw new BillingError('Cashier or tenant company is inactive or not found.', 'FORBIDDEN', 403);
    }

    const {
      full_name: cashierName,
      legal_name: companyLegalName,
      trade_name: companyTradeName,
      gstin: companyGstin,
      address_line1: companyAddress,
      state_code: companyStateCode
    } = userRes.rows[0];

    // 2. Compute item snapshots and totals
    const calculation = await calculateCartPreview(companyId, payload, client);
    const fy = getFinancialYear();
    const invoiceNumber = await generateInvoiceNumber(client, companyId);
    const counterCode = payload.counterCode || payload.counter_code || 'COUNTER-01';
    const notes = payload.notes || null;
    const rawOrderType = (payload.orderType || payload.order_type || 'PARCEL').toString().toUpperCase();
    const orderType = rawOrderType === 'DINE_IN' ? 'DINE_IN' : 'PARCEL';
    const tableSessionId = payload.tableSessionId || payload.table_session_id || null;
    const tableNumberSnapshot = payload.tableNumberSnapshot || payload.table_number_snapshot || null;
    const parcelOrderNumber = payload.parcelOrderNumber || payload.parcel_order_number || null;
    const rawCustomerName = payload.customerName || payload.customer_name;
    const customerName = typeof rawCustomerName === 'string' && rawCustomerName.trim().length > 0
      ? rawCustomerName.trim().slice(0, 150)
      : null;

    // 3. Insert into invoices as PENDING
    const invRes = await client.query(
      `INSERT INTO invoices (
         company_id, cashier_id, invoice_number, financial_year, counter_code,
         company_legal_name_snapshot, company_trade_name_snapshot, company_gstin_snapshot,
         company_address_snapshot, company_state_code_snapshot, cashier_name_snapshot,
         subtotal_gross, total_discount_amount, total_taxable_amount,
         total_cgst_amount, total_sgst_amount, total_igst_amount, total_cess_amount,
         rounding_adjustment, grand_total, is_interstate, place_of_supply_state,
         payment_status, notes, order_type, table_session_id, table_number_snapshot, parcel_order_number,
         customer_name
       ) VALUES (
         $1, $2, $3, $4, $5,
         $6, $7, $8,
         $9, $10, $11,
         $12, $13, $14,
         $15, $16, $17, $18,
         $19, $20, $21, $22,
         'PENDING', $23, $24, $25, $26, $27, $28
       ) RETURNING id, invoice_number, financial_year, payment_status, grand_total, order_type, table_session_id, table_number_snapshot, parcel_order_number, customer_name, created_at`,
      [
        companyId, userId, invoiceNumber, fy, counterCode,
        companyLegalName, companyTradeName, companyGstin,
        companyAddress, companyStateCode, cashierName,
        calculation.subtotalGross, calculation.totalDiscountAmount, calculation.totalTaxableAmount,
        calculation.totalCgstAmount, calculation.totalSgstAmount, calculation.totalIgstAmount, calculation.totalCessAmount,
        calculation.roundingAdjustment, calculation.grandTotal, calculation.isInterstate, calculation.placeOfSupplyStateCode,
        notes, orderType, tableSessionId, tableNumberSnapshot, parcelOrderNumber, customerName
      ]
    );

    const invoice = invRes.rows[0];

    // 4. Insert invoice_items
    for (const item of calculation.items) {
      await client.query(
        `INSERT INTO invoice_items (
           company_id, invoice_id, product_id, brand_id,
           brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
           hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
           gross_amount, discount_amount, taxable_value, tax_rate_percentage,
           cgst_rate, cgst_amount, sgst_rate, sgst_amount,
           igst_rate, igst_amount, cess_rate, cess_amount,
           rounding_residual, line_total, notes
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14, $15, $16,
           $17, $18, $19, $20,
           $21, $22, $23, $24,
           $25, $26, $27
         )`,
        [
          companyId, invoice.id, item.productId, item.brandId,
          item.brandName, item.brandCode, item.itemName, item.sku,
          item.hsnSacCode, item.isKitchenItem, item.quantity, item.unitPrice,
          item.grossAmount, item.discountAmount, item.taxableValue, item.taxRatePercentage,
          item.cgstRate, item.cgstAmount, item.sgstRate, item.sgstAmount,
          item.igstRate, item.igstAmount, item.cessRate, item.cessAmount,
          item.roundingResidual, item.lineTotal, item.notes
        ]
      );
    }

    // 5. Audit event
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_CREATED',
      entityType: 'INVOICE',
      entityId: invoice.id,
      newValues: {
        invoice_number: invoice.invoice_number,
        grand_total: invoice.grand_total,
        item_count: calculation.items.length
      }
    });

    // 6. Immediate checkout if payment tenders are supplied
    const tenders = payload.tenders || (payload.payment ? [payload.payment] : null);
    if (tenders && Array.isArray(tenders) && tenders.length > 0) {
      // Revalidate KOT dispatch state immediately before parcel payment completion
      if (orderType === 'PARCEL' && parcelOrderNumber) {
        const dispatchCheck = await kotService.verifyParcelKotDispatched(
          companyId,
          {
            parcelOrderNumber,
            items: calculation.items
          },
          client
        );
        if (!dispatchCheck.allDispatched) {
          throw new BillingError(
            'Kitchen ticket has not been sent. Please send the KOT before completing payment.',
            'KOT_DISPATCH_REQUIRED',
            400,
            { unsentItems: dispatchCheck.unsentItems }
          );
        }
      }

      const checkoutResult = await checkoutInvoiceTx(client, {
        companyId,
        userId,
        invoiceId: invoice.id,
        idempotencyKey: idempotencyKey || `auto-${invoice.id}`,
        tenders,
        customerName,
        consumeTableSessionId: payload.consumeTableSessionId || null,
        consumeTableSessionIds: payload.consumeTableSessionIds || null
      });

      if (tableSessionId) {
        await client.query(
          `UPDATE table_sessions
           SET status = 'COMPLETED',
               invoice_id = $1,
               closed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $2 AND company_id = $3 AND closed_at IS NULL`,
          [invoice.id, tableSessionId, companyId]
        );
      }

      if (parcelOrderNumber) {
        await client.query(
          `UPDATE kots
           SET invoice_id = $1
           WHERE company_id = $2 AND parcel_order_number = $3 AND invoice_id IS NULL`,
          [invoice.id, companyId, parcelOrderNumber]
        );
        try {
          await client.query('SAVEPOINT sp_parcel_inv_paid');
          const { syncParcelOrderFromInvoice } = require('./parcel-order.service');
          await syncParcelOrderFromInvoice(client, {
            companyId,
            cashierId: userId,
            cashierName: invoice.cashier_name_snapshot,
            parcelOrderNumber,
            invoiceId: invoice.id,
            paymentStatus: 'PAID',
            customerName,
            grandTotal: invoice.grand_total,
            items: calculation.items
          });
          await client.query('RELEASE SAVEPOINT sp_parcel_inv_paid');
        } catch (syncErr) {
          await client.query('ROLLBACK TO SAVEPOINT sp_parcel_inv_paid').catch(() => { });
          if (syncErr.code !== '42P01') throw syncErr;
        }
      }

      if (!checkoutResult) {
        await publishEventTx(client, {
          companyId,
          eventType: 'invoice.created',
          aggregateId: invoice.id,
          tableSessionId: invoice.table_session_id || null,
          payload: {
            invoiceId: invoice.id,
            invoiceNumber: invoice.invoice_number,
            paymentStatus: invoice.payment_status
          }
        });
      }

      await client.query('COMMIT');
      releaseClientOnce();

      // POST-COMMIT: Durable receipt queue dispatch (Finding 9)
      if (checkoutResult && checkoutResult.outboxId) {
        try {
          const { processReceiptOutboxEntry } = require('./printer.service');
          await processReceiptOutboxEntry(checkoutResult.outboxId);
        } catch (printErr) {
          logger.warn(`Post-commit receipt dispatch deferred for outbox entry ${checkoutResult.outboxId}: ${printErr.message}`);
        }
      }

      return {
        ...invoice,
        payment_status: 'PAID',
        settled_at: new Date().toISOString(),
        items: calculation.items,
        payments: checkoutResult.body.payments
      };
    }

    if (parcelOrderNumber) {
      try {
        await client.query('SAVEPOINT sp_parcel_inv_draft');
        const { syncParcelOrderFromInvoice } = require('./parcel-order.service');
        await syncParcelOrderFromInvoice(client, {
          companyId,
          cashierId: userId,
          cashierName: invoice.cashier_name_snapshot,
          parcelOrderNumber,
          invoiceId: invoice.id,
          paymentStatus: 'PENDING',
          customerName,
          grandTotal: invoice.grand_total,
          items: calculation.items
        });
        await client.query('RELEASE SAVEPOINT sp_parcel_inv_draft');
      } catch (syncErr) {
        await client.query('ROLLBACK TO SAVEPOINT sp_parcel_inv_draft').catch(() => { });
        if (syncErr.code !== '42P01') throw syncErr;
      }
    }

    await client.query('COMMIT');
    return {
      ...invoice,
      items: calculation.items
    };
  } catch (err) {
    if (!clientReleased) {
      await client.query('ROLLBACK').catch(() => { });
    }
    throw err;
  } finally {
    releaseClientOnce();
  }
}

/**
 * Draft basket item editing (add, modify, delete) while invoice is PENDING.
 */
async function updateDraftInvoiceItems(companyId, userId, invoiceId, payload) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Lock invoice
    const invRes = await client.query(
      `SELECT id, company_id, invoice_number, payment_status, is_active,
              company_state_code_snapshot, place_of_supply_state
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      throw new BillingError('Invoice not found under tenant company.', 'INVOICE_NOT_FOUND', 404);
    }

    const invoice = invRes.rows[0];
    if (!invoice.is_active) {
      throw new BillingError('Cannot edit inactive invoice.', 'INVOICE_INACTIVE', 400);
    }
    if (invoice.payment_status !== 'PENDING') {
      throw new BillingError(`Cannot modify items of finalized invoice ${invoiceId} (status: ${invoice.payment_status})`, 'INVOICE_FINALIZED', 400);
    }

    // 2. Recalculate items
    const calculation = await calculateCartPreview(companyId, payload, client);

    // 3. Clear old items and insert updated items
    await client.query('DELETE FROM invoice_items WHERE invoice_id = $1', [invoiceId]);

    for (const item of calculation.items) {
      await client.query(
        `INSERT INTO invoice_items (
           company_id, invoice_id, product_id, brand_id,
           brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
           hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
           gross_amount, discount_amount, taxable_value, tax_rate_percentage,
           cgst_rate, cgst_amount, sgst_rate, sgst_amount,
           igst_rate, igst_amount, cess_rate, cess_amount,
           rounding_residual, line_total, notes
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10, $11, $12,
           $13, $14, $15, $16,
           $17, $18, $19, $20,
           $21, $22, $23, $24,
           $25, $26, $27
         )`,
        [
          companyId, invoiceId, item.productId, item.brandId,
          item.brandName, item.brandCode, item.itemName, item.sku,
          item.hsnSacCode, item.isKitchenItem, item.quantity, item.unitPrice,
          item.grossAmount, item.discountAmount, item.taxableValue, item.taxRatePercentage,
          item.cgstRate, item.cgstAmount, item.sgstRate, item.sgstAmount,
          item.igstRate, item.igstAmount, item.cessRate, item.cessAmount,
          item.roundingResidual, item.lineTotal, item.notes
        ]
      );
    }

    // 4. Update invoice header aggregates
    await client.query(
      `UPDATE invoices
       SET subtotal_gross = $1,
           total_discount_amount = $2,
           total_taxable_amount = $3,
           total_cgst_amount = $4,
           total_sgst_amount = $5,
           total_igst_amount = $6,
           total_cess_amount = $7,
           rounding_adjustment = $8,
           grand_total = $9,
           updated_at = clock_timestamp()
       WHERE id = $10`,
      [
        calculation.subtotalGross, calculation.totalDiscountAmount, calculation.totalTaxableAmount,
        calculation.totalCgstAmount, calculation.totalSgstAmount, calculation.totalIgstAmount, calculation.totalCessAmount,
        calculation.roundingAdjustment, calculation.grandTotal, invoiceId
      ]
    );

    // 5. Audit log
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_ITEMS_UPDATED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      newValues: {
        previous_grand_total: invoice.grand_total,
        new_grand_total: calculation.grandTotal,
        new_item_count: calculation.items.length
      }
    });

    await client.query('COMMIT');
    return {
      invoiceId,
      invoiceNumber: invoice.invoice_number,
      paymentStatus: 'PENDING',
      grandTotal: calculation.grandTotal,
      items: calculation.items
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Transactional POS Checkout implementation with advisory locks, idempotency,
 * row locks, tender validation, atomic settlement, and DB trigger reconciliation.
 */
async function checkoutInvoiceTx(client, { companyId, userId, invoiceId, idempotencyKey, tenders, customerName, consumeTableSessionId = null, consumeTableSessionIds = null }) {
  const payloadCanonical = JSON.stringify({ invoiceId, tenders });
  const payloadHash = crypto.createHash('sha256').update(payloadCanonical).digest('hex');

  // Transaction advisory lock on idempotency key
  const keyLockHash = crypto.createHash('sha256').update(`${companyId}:${idempotencyKey}`).digest().readInt32BE(0);
  await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);

  // Idempotency check
  const existingIdemp = await client.query(
    `SELECT request_params_hash, response_status_code, response_body
     FROM idempotency_keys
     WHERE company_id = $1 AND key = $2`,
    [companyId, idempotencyKey]
  );

  if (existingIdemp.rows.length > 0) {
    const row = existingIdemp.rows[0];
    if (row.request_params_hash !== payloadHash) {
      throw new BillingError('IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 409);
    }
    return {
      statusCode: row.response_status_code,
      body: row.response_body,
      cached: true
    };
  }

  const rawCustomerName = customerName;
  const cleanCustomerName = typeof rawCustomerName === 'string' && rawCustomerName.trim().length > 0
    ? rawCustomerName.trim().slice(0, 150)
    : null;

  // Row lock on invoice
  const invRes = await client.query(
    `SELECT id, company_id, invoice_number, payment_status, is_active, grand_total, table_session_id, order_type, parcel_order_number, customer_name
     FROM invoices
     WHERE id = $1 AND company_id = $2
     FOR UPDATE`,
    [invoiceId, companyId]
  );

  if (invRes.rows.length === 0) {
    throw new BillingError('Invoice not found under tenant company.', 'INVOICE_NOT_FOUND', 404);
  }

  const invoice = invRes.rows[0];
  if (!invoice.is_active) {
    throw new BillingError('Cannot checkout inactive invoice.', 'INVOICE_INACTIVE', 400);
  }
  if (invoice.payment_status !== 'PENDING') {
    throw new BillingError(`INVOICE_NOT_PENDING (Current: ${invoice.payment_status})`, 'INVOICE_NOT_PENDING', 400);
  }

  // Mandatory KOT dispatch safeguard for parcel checkout (Finding: Prevent Parcel Payment Without KOT Dispatch)
  if (invoice.order_type === 'PARCEL' && invoice.parcel_order_number) {
    const invItemsRes = await client.query(
      `SELECT item_name_snapshot, quantity, is_kitchen_item_snapshot
       FROM invoice_items
       WHERE invoice_id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );
    const dispatchCheck = await kotService.verifyParcelKotDispatched(
      companyId,
      {
        parcelOrderNumber: invoice.parcel_order_number,
        invoiceId,
        items: invItemsRes.rows
      },
      client
    );
    if (!dispatchCheck.allDispatched) {
      throw new BillingError(
        'Kitchen ticket has not been sent. Please send the KOT before completing payment.',
        'KOT_DISPATCH_REQUIRED',
        400,
        { unsentItems: dispatchCheck.unsentItems }
      );
    }
  }

  if (!Array.isArray(tenders) || tenders.length === 0) {
    throw new BillingError('Payment tenders required for checkout.', 'PAYMENT_TENDERS_REQUIRED', 400);
  }

  let totalTenderPaise = 0n;
  const validatedTenders = [];

  for (const t of tenders) {
    const method = String(t.payment_method || t.paymentMethod || t.method || '').toUpperCase();
    if (!ALLOWED_PAYMENT_METHODS.has(method)) {
      throw new BillingError(`Invalid payment method "${method}". Allowed: ${Array.from(ALLOWED_PAYMENT_METHODS).join(', ')}`, 'INVALID_PAYMENT_METHOD', 400);
    }

    const amountPaise = stringToPaise(t.amount);
    if (amountPaise <= 0n) {
      throw new BillingError('Tender amount must be greater than zero.', 'INVALID_TENDER_AMOUNT', 400);
    }

    let tenderedPaise = amountPaise;
    let changePaise = 0n;

    if (method === 'CASH') {
      if (!t.tendered_amount && !t.tenderedAmount) {
        throw new BillingError('Cash payment requires tendered_amount.', 'CASH_TENDERED_AMOUNT_REQUIRED', 400);
      }
      tenderedPaise = stringToPaise(t.tendered_amount || t.tenderedAmount);
      if (tenderedPaise < amountPaise) {
        throw new BillingError(`Cash tendered (${paiseToString(tenderedPaise)}) is less than payment amount (${paiseToString(amountPaise)}).`, 'CASH_TENDERED_LESS_THAN_AMOUNT', 400);
      }
      changePaise = tenderedPaise - amountPaise;
    } else {
      if ((t.tendered_amount || t.tenderedAmount) && stringToPaise(t.tendered_amount || t.tenderedAmount) !== amountPaise) {
        throw new BillingError('Non-cash payment tender must match exact payment amount.', 'NON_CASH_TENDER_MISMATCH', 400);
      }
    }

    totalTenderPaise += amountPaise;
    const verificationStatus = (t.verification_status || t.verificationStatus || 'RECORDED').toUpperCase();
    if (!['RECORDED', 'MANUALLY_RECORDED', 'VERIFIED', 'UNVERIFIED', 'PENDING_RECONCILIATION'].includes(verificationStatus)) {
      throw new BillingError(`Invalid verification_status "${verificationStatus}". Allowed: RECORDED, MANUALLY_RECORDED, VERIFIED, UNVERIFIED, PENDING_RECONCILIATION`, 'INVALID_VERIFICATION_STATUS', 400);
    }

    validatedTenders.push({
      payment_method: method,
      amount: paiseToString(amountPaise),
      tendered_amount: paiseToString(tenderedPaise),
      change_returned: paiseToString(changePaise),
      transaction_reference: t.transaction_reference || t.transactionRef || null,
      verification_status: verificationStatus,
      auth_code: t.auth_code || t.authCode || null,
      card_network: t.card_network || t.cardNetwork || null,
      card_last4: t.card_last4 || t.cardLast4 || null,
      notes: t.notes || null
    });
  }

  // Exact grand_total reconciliation
  const grandTotalPaise = stringToPaise(invoice.grand_total);
  if (totalTenderPaise !== grandTotalPaise) {
    throw new BillingError(`TOTAL_TENDER_MISMATCH (Tendered: ${paiseToString(totalTenderPaise)}, GrandTotal: ${invoice.grand_total})`, 'TOTAL_TENDER_MISMATCH', 400);
  }

  // Insert payment records
  const paymentRows = [];
  for (const vt of validatedTenders) {
    const pRes = await client.query(
      `INSERT INTO payments (
         company_id, invoice_id, payment_method, amount,
         tendered_amount, change_returned, transaction_reference,
         verification_status, auth_code, card_network, card_last4, notes,
         status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'SUCCESS', $13)
       RETURNING id, payment_method, amount, tendered_amount, change_returned, status, transaction_reference, verification_status, auth_code, card_network, card_last4, notes`,
      [
        companyId, invoiceId, vt.payment_method, vt.amount,
        vt.tendered_amount, vt.change_returned, vt.transaction_reference,
        vt.verification_status, vt.auth_code, vt.card_network, vt.card_last4, vt.notes,
        userId
      ]
    );
    paymentRows.push(pRes.rows[0]);
  }

  // Settle invoice to PAID (fires fn_invoices_validate_status_transition)
  // Preserves existing customer_name if already set, or saves cleanCustomerName if provided
  await client.query(
    `UPDATE invoices
     SET payment_status = 'PAID',
         customer_name = COALESCE(invoices.customer_name, $3),
         settled_at = clock_timestamp(),
         updated_at = clock_timestamp()
     WHERE id = $1 AND company_id = $2`,
    [invoiceId, companyId, cleanCustomerName]
  );

  // If this invoice is associated with an active dining table session, safely close the table session!
  if (invoice.table_session_id) {
    await client.query(
      `UPDATE table_sessions
       SET status = 'COMPLETED',
           invoice_id = $1,
           closed_at = clock_timestamp(),
           updated_at = clock_timestamp()
       WHERE id = $2 AND company_id = $3 AND closed_at IS NULL`,
      [invoiceId, invoice.table_session_id, companyId]
    );
  }

  // Link any parcel KOTs to settled invoice
  if (invoice.parcel_order_number) {
    await client.query(
      `UPDATE kots
       SET invoice_id = $1
       WHERE company_id = $2 AND parcel_order_number = $3 AND invoice_id IS NULL`,
      [invoiceId, companyId, invoice.parcel_order_number]
    );
    try {
      await client.query('SAVEPOINT sp_parcel_inv_checkout');
      const { syncParcelOrderFromInvoice } = require('./parcel-order.service');
      await syncParcelOrderFromInvoice(client, {
        companyId,
        cashierId: userId,
        cashierName: invoice.cashier_name_snapshot,
        parcelOrderNumber: invoice.parcel_order_number,
        invoiceId,
        paymentStatus: 'PAID',
        customerName: invoice.customer_name || cleanCustomerName,
        grandTotal: invoice.grand_total
      });
      await client.query('RELEASE SAVEPOINT sp_parcel_inv_checkout');
    } catch (syncErr) {
      await client.query('ROLLBACK TO SAVEPOINT sp_parcel_inv_checkout').catch(() => { });
      if (syncErr.code !== '42P01') throw syncErr;
    }
  }

  // Atomically consume inventory for settled invoice items (packaged mapping or recipe BOM)
  await consumeStockForInvoiceTx(client, { companyId, invoiceId, userId, tableSessionId: consumeTableSessionId || invoice.table_session_id || null, tableSessionIds: consumeTableSessionIds || null });

  // Audit event
  await recordAuditEventTx(client, {
    companyId,
    userId,
    action: 'AUTH_CHECKOUT_COMPLETED',
    entityType: 'INVOICE',
    entityId: invoiceId,
    newValues: {
      invoice_number: invoice.invoice_number,
      grand_total: invoice.grand_total,
      payments: paymentRows.map(p => ({ id: p.id, method: p.payment_method, amount: p.amount }))
    }
  });

  // Transactional Outbox (Finding 9):
  // Record intent to print receipt within the financial transaction.
  // The actual print job enqueue happens post-commit so printer queue unavailability,
  // offline printer, or print-job table issues NEVER rollback payment, invoice, or stock settlement.
  const outboxRes = await client.query(
    `INSERT INTO receipt_outbox (
       company_id, invoice_id, user_id, status
     ) VALUES ($1, $2, $3, 'PENDING')
     RETURNING id`,
    [companyId, invoiceId, userId]
  );
  const outboxId = outboxRes.rows[0].id;

  const responsePayload = {
    success: true,
    invoice_id: invoiceId,
    invoice_number: invoice.invoice_number,
    payment_status: 'PAID',
    grand_total: invoice.grand_total,
    customer_name: invoice.customer_name || cleanCustomerName || null,
    payments: paymentRows,
    receipt_outbox_id: outboxId
  };

  await client.query(
    `INSERT INTO idempotency_keys (
       company_id, user_id, key, request_path, request_params_hash,
       response_status_code, response_body, status, expires_at
     ) VALUES (
       $1, $2, $3, '/api/v1/billing/checkout', $4,
       200, $5, 'COMPLETED', clock_timestamp() + INTERVAL '24 hours'
     )`,
    [companyId, userId, idempotencyKey, payloadHash, JSON.stringify(responsePayload)]
  );

  await publishEventTx(client, {
    companyId,
    eventType: 'sale.completed',
    aggregateId: invoiceId,
    tableSessionId: invoice.table_session_id || null,
    payload: {
      invoiceId,
      invoiceNumber: invoice.invoice_number,
      paymentStatus: 'PAID'
    }
  });
  await publishEventTx(client, {
    companyId,
    eventType: 'payment.updated',
    aggregateId: invoiceId,
    payload: { invoiceId, paymentStatus: 'PAID' }
  });
  await publishEventTx(client, {
    companyId,
    eventType: 'reports.invalidate',
    payload: { reason: 'sale.completed', invoiceId }
  });

  // Enqueue atomic INVOICE_BUNDLE_SYNC when running on a local gateway
  const invBundleRes = await client.query(`SELECT * FROM invoices WHERE id = $1`, [invoiceId]);
  const itemsBundleRes = await client.query(`SELECT * FROM invoice_items WHERE invoice_id = $1`, [invoiceId]);
  const paymentsBundleRes = await client.query(`SELECT * FROM payments WHERE invoice_id = $1`, [invoiceId]);
  const cogsBundleRes = await client.query(`SELECT * FROM invoice_item_cogs_snapshots WHERE invoice_id = $1`, [invoiceId]);
  const stockMovBundleRes = await client.query(
    `SELECT * FROM stock_movement_ledger WHERE source_id = $1 AND company_id = $2`,
    [invoiceId, companyId]
  );
  const closedIds = Array.isArray(consumeTableSessionIds) && consumeTableSessionIds.length > 0
    ? consumeTableSessionIds
    : (consumeTableSessionId ? [consumeTableSessionId] : (invoice.table_session_id ? [invoice.table_session_id] : []));
  await maybeEnqueueLocalOutboxTx(client, {
    companyId,
    transactionGroupId: invoiceId,
    aggregateType: 'INVOICE',
    aggregateId: invoiceId,
    operationType: 'INVOICE_BUNDLE_SYNC',
    payload: {
      invoice: invBundleRes.rows[0],
      items: itemsBundleRes.rows,
      payments: paymentsBundleRes.rows,
      cogsSnapshots: cogsBundleRes.rows,
      stockMovements: stockMovBundleRes.rows,
      closedSessionIds: closedIds
    }
  });
  await recordReplicaDeltaTx(client, {
    companyId,
    entityType: 'INVOICE_BUNDLE',
    entityId: invoiceId,
    payload: {
      invoice: invBundleRes.rows[0],
      items: itemsBundleRes.rows,
      payments: paymentsBundleRes.rows,
      cogsSnapshots: cogsBundleRes.rows,
      stockMovements: stockMovBundleRes.rows,
      closedSessionIds: closedIds,
      sequenceHwm: {
        invoiceNumber: invBundleRes.rows[0]?.invoice_number || null,
        parcelReference: invBundleRes.rows[0]?.parcel_reference || null
      }
    }
  });

  return {
    statusCode: 200,
    body: responsePayload,
    cached: false,
    outboxId
  };
}

/**
 * Top-level checkout invoice function managing connection pool and transaction.
 * Commits the financial transaction first, then triggers post-commit receipt dispatch. (Finding 9)
 */
async function checkoutInvoice(companyId, userId, invoiceId, payload, idempotencyKey) {
  if (!idempotencyKey) {
    throw new BillingError('X-Idempotency-Key header is required for checkout.', 'MISSING_IDEMPOTENCY_KEY', 400);
  }

  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);
    result = await checkoutInvoiceTx(client, {
      companyId,
      userId,
      invoiceId,
      idempotencyKey,
      tenders: payload.tenders || (Array.isArray(payload) ? payload : [payload]),
      customerName: payload.customerName || payload.customer_name
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  // Idempotent duplicate requests return committed response immediately
  if (result.cached) {
    return result.body;
  }

  // POST-COMMIT: Durable receipt queue dispatch (Finding 9)
  // The financial transaction is ALREADY 100% committed to disk.
  // Receipt printer failure or print-job table issues CANNOT rollback payment or invoice.
  if (result.outboxId) {
    try {
      const { processReceiptOutboxEntry } = require('./printer.service');
      const dispatchResult = await processReceiptOutboxEntry(result.outboxId, pool);
      if (dispatchResult && dispatchResult.printJobId) {
        result.body.receipt_print_job_id = dispatchResult.printJobId;
        result.body.receipt_printer = dispatchResult.printerName;
      }
    } catch (dispatchErr) {
      logger.warn('Post-commit receipt dispatch failure (recoverable via outbox)', {
        invoiceId,
        outboxId: result.outboxId,
        error: dispatchErr.message
      });
    }
  }

  return result.body;
}

/**
 * Voids an invoice with mandatory reason and audit record.
 */
async function voidInvoice(companyId, userId, invoiceId, payload) {
  const { reason } = payload;
  if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
    throw new BillingError('Void reason is mandatory.', 'VOID_REASON_REQUIRED', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    const invRes = await client.query(
      `SELECT id, invoice_number, payment_status, is_active
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      const permCheck = await client.query(
        `SELECT id FROM retained_financial_records WHERE original_invoice_id = $1 AND company_id = $2
         UNION ALL
         SELECT id FROM audit_logs WHERE entity_id = $1::text AND company_id = $2 AND action = 'INVOICE_PERMANENTLY_DELETED'
         LIMIT 1`,
        [invoiceId, companyId]
      );
      if (permCheck.rows.length > 0) {
        throw new BillingError(
          'Permanently deleted invoices cannot be restored.',
          'PERMANENTLY_DELETED_CANNOT_RESTORE',
          400
        );
      }
      throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
    }

    const inv = invRes.rows[0];
    if (inv.payment_status === 'VOIDED') {
      throw new BillingError('Invoice is already voided.', 'INVOICE_ALREADY_VOIDED', 400);
    }
    if (inv.payment_status === 'REFUNDED') {
      throw new BillingError('Cannot void a refunded invoice.', 'CANNOT_VOID_REFUNDED_INVOICE', 400);
    }
    if (inv.payment_status === 'PAID') {
      throw new BillingError('Cannot void a settled PAID invoice directly; issue a refund instead.', 'CANNOT_VOID_PAID_INVOICE', 400);
    }

    await client.query(
      `UPDATE invoices
       SET payment_status = 'VOIDED',
           void_reason = $1,
           voided_by_user_id = $2,
           voided_at = clock_timestamp(),
           updated_at = clock_timestamp()
       WHERE id = $3`,
      [reason.trim(), userId, invoiceId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_VOIDED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      newValues: {
        invoice_number: inv.invoice_number,
        reason: reason.trim()
      }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'reports.invalidate',
      payload: { reason: 'invoice.voided', invoiceId }
    });

    await client.query('COMMIT');
    return {
      success: true,
      invoiceId,
      invoiceNumber: inv.invoice_number,
      paymentStatus: 'VOIDED',
      voidReason: reason.trim()
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Soft-deletes an invoice with mandatory reason and immutable audit log.
 * Strictly preserves historical invoice snapshots, payment records, line items, and financial ledger data.
 * Does NOT delete associated payment records, does NOT cancel KOTs, does NOT reverse payments automatically.
 */
const ALLOWED_DELETE_CLASSIFICATIONS = new Set(['ACCIDENTAL_ENTRY', 'GENUINE_COMPLETED']);

function isPermanentInvoiceDeleteEnabled() {
  return process.env.NODE_ENV === 'test' || process.env.ALLOW_PERMANENT_INVOICE_DELETE === 'true';
}

async function deleteInvoice(companyId, userId, invoiceId, payload = {}) {
  if (!isPermanentInvoiceDeleteEnabled()) {
    throw new BillingError(
      'Permanent invoice deletion is disabled pending owner production enablement approval.',
      'HARD_DELETE_DISABLED_PENDING_APPROVAL',
      503
    );
  }

  const {
    reason,
    classification: rawClassification,
    confirmPermanent,
    confirm,
    reverseInventory,
    __testFailAfterStage
  } = payload || {};

  const classification = rawClassification;

  if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
    throw new BillingError('Deletion reason is mandatory.', 'DELETE_REASON_REQUIRED', 400);
  }

  if (!ALLOWED_DELETE_CLASSIFICATIONS.has(classification)) {
    throw new BillingError(
      'Explicit deletion classification (ACCIDENTAL_ENTRY or GENUINE_COMPLETED) is required.',
      'INVALID_DELETE_CLASSIFICATION',
      400
    );
  }

  if (confirmPermanent !== true && confirm !== true) {
    throw new BillingError(
      'Explicit irreversible-action confirmation (confirmPermanent: true) is required.',
      'DELETE_CONFIRMATION_REQUIRED',
      400
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Lock operational invoice FIRST (canonical lock order)
    const invRes = await client.query(
      `SELECT *
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      const alreadyRetained = await client.query(
        `SELECT id FROM retained_financial_records WHERE original_invoice_id = $1 AND company_id = $2`,
        [invoiceId, companyId]
      );
      if (alreadyRetained.rows.length > 0) {
        throw new BillingError(
          'Invoice has already been permanently deleted and retained.',
          'INVOICE_ALREADY_PERMANENTLY_DELETED',
          409
        );
      }
      throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
    }

    const inv = invRes.rows[0];

    // 2. Lock operational invoice items and payments in deterministic order
    const itemsRes = await client.query(
      `SELECT id, product_id, brand_id, item_name_snapshot, quantity, unit_price,
              taxable_value, cgst_amount, sgst_amount, igst_amount, line_total
       FROM invoice_items
       WHERE invoice_id = $1 AND company_id = $2
       ORDER BY id ASC
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    const payRes = await client.query(
      `SELECT id, payment_method, amount, status, verification_status,
              transaction_reference, gateway_payment_id, gateway_transaction_ref
       FROM payments
       WHERE invoice_id = $1 AND company_id = $2
       ORDER BY created_at ASC, id ASC
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    const kotsRes = await client.query(
      `SELECT id, kot_number, status
       FROM kots
       WHERE company_id = $1
         AND (invoice_id = $2 OR ($3::uuid IS NOT NULL AND table_session_id = $3))
       ORDER BY id ASC
       FOR UPDATE`,
      [companyId, invoiceId, inv.table_session_id || null]
    );

    const parcelPrepRes = await client.query(
      `SELECT id, status, kot_status
       FROM parcel_orders
       WHERE invoice_id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );

    const refundsRes = await client.query(
      `SELECT id, amount, status
       FROM refund_vouchers
       WHERE invoice_id = $1 AND company_id = $2 AND status = 'COMPLETED'`,
      [invoiceId, companyId]
    );

    const cnRes = await client.query(
      `SELECT id, credit_note_number, status
       FROM gst_credit_notes
       WHERE invoice_id = $1 AND company_id = $2 AND status = 'ISSUED'`,
      [invoiceId, companyId]
    );

    // 3. Server-side eligibility validation (do not trust client classification blindly)
    let retainedRecordId = null;
    let inventoryTreatment = 'PRESERVED_NO_REVERSAL';
    const reversedMovementIds = [];

    if (classification === 'ACCIDENTAL_ENTRY') {
      const hasCapturedGatewayPayment = payRes.rows.some(
        (p) =>
          p.status === 'SUCCESS' &&
          (Boolean(p.gateway_payment_id) || Boolean(p.gateway_transaction_ref))
      );
      if (hasCapturedGatewayPayment) {
        throw new BillingError(
          'Invoices with captured gateway payments cannot be classified as ACCIDENTAL_ENTRY; use GENUINE_COMPLETED.',
          'ACCIDENTAL_CLASSIFICATION_FORBIDDEN_GATEWAY_PAYMENT',
          409
        );
      }
      if (cnRes.rows.length > 0) {
        throw new BillingError(
          'Invoices with issued GST credit notes cannot be classified as ACCIDENTAL_ENTRY; use GENUINE_COMPLETED.',
          'ACCIDENTAL_CLASSIFICATION_FORBIDDEN_CREDIT_NOTE',
          409
        );
      }
      if (refundsRes.rows.length > 0 || inv.payment_status === 'REFUNDED') {
        throw new BillingError(
          'Invoices with completed refunds cannot be classified as ACCIDENTAL_ENTRY; use GENUINE_COMPLETED.',
          'ACCIDENTAL_CLASSIFICATION_FORBIDDEN_REFUND',
          409
        );
      }

      // Check stock deductions for this invoice
      const stockRes = await client.query(
        `SELECT id, inventory_item_id, location_id, quantity, unit_cost
         FROM stock_movement_ledger
         WHERE company_id = $1
           AND source_type = 'INVOICE'
           AND source_id = $2
           AND movement_type = 'SALE'
         ORDER BY id ASC`,
        [companyId, invoiceId]
      );

      const hasPreparedKot =
        kotsRes.rows.some((k) =>
          ['ACTIVE', 'PARTIALLY_CANCELLED'].includes(String(k.status || '').toUpperCase())
        ) ||
        parcelPrepRes.rows.some(
          (po) =>
            ['KOT_SENT', 'ADDITIONAL_KOT_SENT'].includes(String(po.kot_status || '').toUpperCase()) ||
            ['KOT_SENT', 'PREPARING', 'READY', 'COMPLETED'].includes(String(po.status || '').toUpperCase())
        );

      if (stockRes.rows.length > 0) {
        if (reverseInventory === true && !hasPreparedKot) {
          // Idempotent compensating restock entries (only on explicit documented correction)
          const existingReversal = await client.query(
            `SELECT id FROM stock_movement_ledger
             WHERE company_id = $1 AND source_type = 'INVOICE_DELETE_REVERSAL' AND source_id = $2
             LIMIT 1`,
            [companyId, invoiceId]
          );
          if (existingReversal.rows.length === 0) {
            for (const mov of stockRes.rows) {
              const restoreQty = Math.abs(Number(mov.quantity));
              if (restoreQty > 0) {
                const revMov = await recordStockMovementTx(client, {
                  companyId,
                  inventoryItemId: mov.inventory_item_id,
                  locationId: mov.location_id,
                  movementType: 'RETURN_RESTOCK',
                  quantity: restoreQty,
                  unitCost: Number(mov.unit_cost) || 0,
                  sourceType: 'INVOICE_DELETE_REVERSAL',
                  sourceId: invoiceId,
                  sourceReference: inv.invoice_number,
                  userId,
                  reason: `Accidental invoice deleted: ${reason.trim()}`
                });
                if (revMov?.id) reversedMovementIds.push(revMov.id);
              }
            }
            inventoryTreatment = 'REVERSED_COMPENSATING_RESTOCK';
          } else {
            inventoryTreatment = 'ALREADY_REVERSED';
          }
        } else {
          inventoryTreatment = hasPreparedKot
            ? 'PRESERVED_PREPARED_KOT_EXISTS'
            : 'PRESERVED_REQUIRES_EXPLICIT_CORRECTION';
        }
      }

      if (process.env.NODE_ENV === 'test' && __testFailAfterStage === 'AFTER_INVENTORY_REVERSAL') {
        throw new Error('FORCED_TEST_FAILURE_AFTER_INVENTORY_REVERSAL');
      }

      // Remove erroneous non-gateway payment rows (documented in audit snapshot)
      await client.query(
        `UPDATE gateway_orphan_captures
         SET invoice_id = NULL,
             payment_id = NULL,
             reconciliation_metadata = COALESCE(reconciliation_metadata, '{}'::jsonb) || $2::jsonb
         WHERE (invoice_id = $1 OR payment_id IN (SELECT id FROM payments WHERE invoice_id = $1))
           AND company_id = $3`,
        [
          invoiceId,
          JSON.stringify({
            original_invoice_id: invoiceId,
            invoice_number: inv.invoice_number,
            deletion_classification: classification
          }),
          companyId
        ]
      );

      await client.query(
        `DELETE FROM payments WHERE invoice_id = $1 AND company_id = $2`,
        [invoiceId, companyId]
      );
    } else {
      // Scenario B: GENUINE_COMPLETED
      if (inv.payment_status === 'PENDING') {
        throw new BillingError(
          'Unsettled PENDING draft invoices cannot be classified as GENUINE_COMPLETED; use ACCIDENTAL_ENTRY.',
          'GENUINE_CLASSIFICATION_REQUIRES_SETTLED_INVOICE',
          400
        );
      }

      const archiveRes = await archiveGenuineInvoiceTx(client, {
        invoiceId,
        companyId,
        archivedByUserId: userId,
        reason: reason.trim(),
        retentionReason: 'GENUINE_OPERATIONAL_REMOVAL'
      });
      retainedRecordId = archiveRes.retainedRecordId;
      inventoryTreatment = 'PRESERVED_GENUINE_CONSUMPTION';

      if (process.env.NODE_ENV === 'test' && __testFailAfterStage === 'AFTER_ARCHIVE') {
        throw new Error('FORCED_TEST_FAILURE_AFTER_ARCHIVE');
      }

      await client.query(
        `UPDATE gateway_orphan_captures
         SET invoice_id = NULL,
             reconciliation_metadata = COALESCE(reconciliation_metadata, '{}'::jsonb) || $2::jsonb
         WHERE invoice_id = $1 AND company_id = $3`,
        [
          invoiceId,
          JSON.stringify({
            original_invoice_id: invoiceId,
            retained_record_id: retainedRecordId,
            invoice_number: inv.invoice_number
          }),
          companyId
        ]
      );
    }

    // 4. Resolve operational dependencies safely (preserve KOTs, completed parcels, closed table sessions)
    await client.query(
      `UPDATE kot_items
       SET invoice_item_id = NULL
       WHERE invoice_item_id IN (
         SELECT id FROM invoice_items WHERE invoice_id = $1 AND company_id = $2
       )`,
      [invoiceId, companyId]
    );

    await client.query(
      `UPDATE kots
       SET invoice_id = NULL
       WHERE invoice_id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );

    // Stop pending/claimed print workers & clear receipt outbox before operational invoice removal
    await client.query(
      `UPDATE print_jobs
       SET status = 'FAILED',
           last_error = 'INVOICE_PERMANENTLY_DELETED'
       WHERE invoice_id = $1 AND status IN ('PENDING', 'CLAIMED')`,
      [invoiceId]
    );

    await client.query(
      `DELETE FROM receipt_outbox WHERE invoice_id = $1`,
      [invoiceId]
    );

    if (process.env.NODE_ENV === 'test' && __testFailAfterStage === 'BEFORE_OPERATIONAL_DELETE') {
      throw new Error('FORCED_TEST_FAILURE_BEFORE_OPERATIONAL_DELETE');
    }

    // 5. Physically delete operational invoice_items and invoices row
    // Transaction-local GUC authorizes fn_invoice_items_guard() ONLY inside this validated transaction.
    await client.query(`SET LOCAL cafe.allow_permanent_invoice_delete = 'on'`);
    await client.query(
      `DELETE FROM invoice_items WHERE invoice_id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );

    await client.query(
      `DELETE FROM invoices WHERE id = $1 AND company_id = $2`,
      [invoiceId, companyId]
    );

    // 6. Immutable deletion audit event
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_PERMANENTLY_DELETED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      oldValues: {
        invoice_id: inv.id,
        invoice_number: inv.invoice_number,
        payment_status: inv.payment_status,
        subtotal_gross: inv.subtotal_gross,
        total_discount_amount: inv.total_discount_amount,
        total_taxable_amount: inv.total_taxable_amount,
        total_cgst_amount: inv.total_cgst_amount,
        total_sgst_amount: inv.total_sgst_amount,
        total_igst_amount: inv.total_igst_amount,
        grand_total: inv.grand_total,
        order_type: inv.order_type,
        table_session_id: inv.table_session_id,
        parcel_order_number: inv.parcel_order_number,
        items: itemsRes.rows,
        payment_refs: payRes.rows.map((p) => ({
          id: p.id,
          method: p.payment_method,
          amount: p.amount,
          status: p.status,
          gateway_payment_id: p.gateway_payment_id || null,
          gateway_transaction_ref: p.gateway_transaction_ref || null
        }))
      },
      newValues: {
        hard_deleted: true,
        classification,
        retained_record_id: retainedRecordId,
        inventory_treatment: inventoryTreatment,
        reversed_movement_ids: reversedMovementIds,
        delete_reason: reason.trim(),
        deleted_by_user_id: userId,
        deleted_at: new Date().toISOString()
      }
    });

    await publishEventTx(client, {
      companyId,
      eventType: 'invoice.deleted',
      aggregateId: invoiceId,
      tableSessionId: inv.table_session_id || null,
      payload: {
        invoiceId,
        invoiceNumber: inv.invoice_number,
        classification
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'reports.invalidate',
      payload: { reason: 'invoice.deleted', invoiceId }
    });

    await client.query('COMMIT');
    return {
      success: true,
      invoiceId,
      invoiceNumber: inv.invoice_number,
      grandTotal: inv.grand_total,
      classification,
      retainedRecordId,
      inventoryTreatment,
      reversedMovementIds,
      hardDeleted: true,
      deleteReason: reason.trim(),
      deletedAt: new Date().toISOString()
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Restores a previously soft-deleted invoice (Authorized Admin recovery path).
 */
async function restoreInvoice(companyId, userId, invoiceId, payload = {}) {
  const { reason } = payload;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    const invRes = await client.query(
      `SELECT id, invoice_number, payment_status, grand_total, is_active, is_deleted, created_at
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      const permCheck = await client.query(
        `SELECT id FROM retained_financial_records WHERE original_invoice_id = $1 AND company_id = $2
         UNION ALL
         SELECT id FROM audit_logs WHERE entity_id = $1::text AND company_id = $2 AND action = 'INVOICE_PERMANENTLY_DELETED'
         LIMIT 1`,
        [invoiceId, companyId]
      );
      if (permCheck.rows.length > 0) {
        throw new BillingError(
          'Permanently deleted invoices cannot be restored.',
          'PERMANENTLY_DELETED_CANNOT_RESTORE',
          400
        );
      }
      throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
    }

    const inv = invRes.rows[0];
    if (!inv.is_deleted) {
      throw new BillingError('Invoice is not deleted.', 'INVOICE_NOT_DELETED', 400);
    }

    await client.query(
      `UPDATE invoices
       SET is_deleted = FALSE,
           deleted_at = NULL,
           deleted_by_user_id = NULL,
           delete_reason = NULL,
           is_active = TRUE,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [invoiceId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_RESTORED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      oldValues: {
        invoice_number: inv.invoice_number,
        is_deleted: true
      },
      newValues: {
        invoice_number: inv.invoice_number,
        is_deleted: false,
        restoration_reason: (reason || '').trim() || 'Admin manual restoration'
      }
    });

    await client.query('COMMIT');
    return {
      success: true,
      invoiceId,
      invoiceNumber: inv.invoice_number,
      isDeleted: false
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Admin-Only Invoice Editing
 * Strictly restricted to global ADMIN users with tenant isolation, concurrency protection,
 * immutable audit logging, and statutory financial integrity guards.
 *
 * For PAID invoices: Non-financial fields (customer_name, notes, order_type, table_number_snapshot,
 * parcel_order_number) can be corrected. Direct modifications to paid line items or totals are
 * strictly blocked to protect financial reconciliation and GST statutory integrity.
 *
 * For PENDING invoices: Items, quantities, prices, and header references can be edited with
 * authoritative server calculation.
 */
async function adminUpdateInvoice(companyId, userId, invoiceId, payload = {}) {
  if (!invoiceId || typeof invoiceId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invoiceId)) {
    throw new BillingError('Valid invoice UUID is required.', 'INVALID_INVOICE_ID', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Fetch & lock invoice for tenant
    const invRes = await client.query(
      `SELECT id, company_id, cashier_id, invoice_number, payment_status, is_active, is_deleted,
              order_type, table_number_snapshot, parcel_order_number, customer_name, notes,
              subtotal_gross, total_discount_amount, total_taxable_amount, total_cgst_amount,
              total_sgst_amount, total_igst_amount, total_cess_amount, rounding_adjustment, grand_total,
              place_of_supply_state, updated_at, created_at
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      throw new BillingError('Invoice not found under tenant company.', 'INVOICE_NOT_FOUND', 404);
    }

    const inv = invRes.rows[0];

    // 2. Terminal state & deletion guards
    if (inv.is_deleted) {
      throw new BillingError('Cannot edit a deleted invoice. Please restore it first if needed.', 'INVOICE_DELETED', 400);
    }
    if (inv.payment_status === 'VOIDED') {
      throw new BillingError('Cannot edit a voided invoice.', 'INVOICE_VOIDED', 400);
    }
    if (inv.payment_status === 'REFUNDED') {
      throw new BillingError('Cannot edit a fully refunded invoice.', 'INVOICE_REFUNDED', 400);
    }

    // 3. Concurrency check (optimistic lock against unexpected overwrites)
    if (payload.expectedUpdatedAt || payload.updatedAt) {
      const clientTime = new Date(payload.expectedUpdatedAt || payload.updatedAt).getTime();
      const serverTime = new Date(inv.updated_at).getTime();
      if (!isNaN(clientTime) && !isNaN(serverTime) && Math.abs(clientTime - serverTime) > 1000) {
        throw new BillingError(
          'Invoice was modified concurrently by another process. Please refresh and review latest invoice data.',
          'CONCURRENT_MODIFICATION',
          409
        );
      }
    }

    const oldValues = {};
    const newValues = {};
    const updateClauses = [];
    const updateParams = [];
    let pIdx = 1;

    // 4. Financial modifications safeguard
    const isPaid = inv.payment_status === 'PAID';
    if (isPaid) {
      if (payload.items !== undefined && Array.isArray(payload.items)) {
        throw new BillingError(
          'Financial modifications to paid invoices are not permitted directly. Paid invoices are finalized fiscal documents with reconciled payments. To adjust items or amounts on a paid invoice, please use the Credit Note / Refund workflow or delete and re-issue the invoice.',
          'FINANCIAL_EDIT_NOT_PERMITTED',
          400
        );
      }
    } else if (inv.payment_status === 'PENDING' && payload.items !== undefined && Array.isArray(payload.items)) {
      // Recalculate items for pending draft invoice
      if (payload.items.length === 0) {
        throw new BillingError('Invoice must contain at least one item.', 'EMPTY_ITEMS', 400);
      }

      const calculation = await calculateCartPreview(
        companyId,
        {
          items: payload.items,
          placeOfSupplyState: payload.placeOfSupplyState || inv.place_of_supply_state
        },
        client
      );

      // Delete old items and insert updated items
      await client.query('DELETE FROM invoice_items WHERE invoice_id = $1', [invoiceId]);

      for (const item of calculation.items) {
        await client.query(
          `INSERT INTO invoice_items (
             company_id, invoice_id, product_id, brand_id,
             brand_name_snapshot, brand_code_snapshot, item_name_snapshot, sku_snapshot,
             hsn_sac_code_snapshot, is_kitchen_item_snapshot, quantity, unit_price,
             gross_amount, discount_amount, taxable_value, tax_rate_percentage,
             cgst_rate, cgst_amount, sgst_rate, sgst_amount,
             igst_rate, igst_amount, cess_rate, cess_amount,
             rounding_residual, line_total, notes
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6, $7, $8,
             $9, $10, $11, $12,
             $13, $14, $15, $16,
             $17, $18, $19, $20,
             $21, $22, $23, $24,
             $25, $26, $27
           )`,
          [
            companyId, invoiceId, item.productId, item.brandId,
            item.brandName, item.brandCode, item.itemName, item.sku,
            item.hsnSacCode, item.isKitchenItem, item.quantity, item.unitPrice,
            item.grossAmount, item.discountAmount, item.taxableValue, item.taxRatePercentage,
            item.cgstRate, item.cgstAmount, item.sgstRate, item.sgstAmount,
            item.igstRate, item.igstAmount, item.cessRate, item.cessAmount,
            item.roundingResidual, item.lineTotal, item.notes
          ]
        );
      }

      // Record financial changes
      oldValues.grand_total = inv.grand_total;
      oldValues.subtotal_gross = inv.subtotal_gross;
      newValues.grand_total = calculation.grandTotal;
      newValues.subtotal_gross = calculation.subtotalGross;

      updateClauses.push(`subtotal_gross = $${pIdx++}`);
      updateParams.push(calculation.subtotalGross);
      updateClauses.push(`total_discount_amount = $${pIdx++}`);
      updateParams.push(calculation.totalDiscountAmount);
      updateClauses.push(`total_taxable_amount = $${pIdx++}`);
      updateParams.push(calculation.totalTaxableAmount);
      updateClauses.push(`total_cgst_amount = $${pIdx++}`);
      updateParams.push(calculation.totalCgstAmount);
      updateClauses.push(`total_sgst_amount = $${pIdx++}`);
      updateParams.push(calculation.totalSgstAmount);
      updateClauses.push(`total_igst_amount = $${pIdx++}`);
      updateParams.push(calculation.totalIgstAmount);
      updateClauses.push(`total_cess_amount = $${pIdx++}`);
      updateParams.push(calculation.totalCessAmount);
      updateClauses.push(`rounding_adjustment = $${pIdx++}`);
      updateParams.push(calculation.roundingAdjustment);
      updateClauses.push(`grand_total = $${pIdx++}`);
      updateParams.push(calculation.grandTotal);
    }

    // 5. Customer name
    if (payload.customer_name !== undefined || payload.customerName !== undefined) {
      const rawCustomer = payload.customer_name !== undefined ? payload.customer_name : payload.customerName;
      const cleanCustomer = rawCustomer ? String(rawCustomer).trim().slice(0, 150) : null;
      if (cleanCustomer !== (inv.customer_name || null)) {
        oldValues.customer_name = inv.customer_name;
        newValues.customer_name = cleanCustomer;
        updateClauses.push(`customer_name = $${pIdx++}`);
        updateParams.push(cleanCustomer);
      }
    }

    // 6. Notes
    if (payload.notes !== undefined) {
      const cleanNotes = payload.notes ? String(payload.notes).trim() : null;
      if (cleanNotes !== (inv.notes || null)) {
        oldValues.notes = inv.notes;
        newValues.notes = cleanNotes;
        updateClauses.push(`notes = $${pIdx++}`);
        updateParams.push(cleanNotes);
      }
    }

    // 7. Order type
    if (payload.order_type !== undefined || payload.orderType !== undefined) {
      const rawOrderType = payload.order_type !== undefined ? payload.order_type : payload.orderType;
      if (rawOrderType && !['DINE_IN', 'PARCEL'].includes(rawOrderType)) {
        throw new BillingError("order_type must be either 'DINE_IN' or 'PARCEL'.", 'INVALID_ORDER_TYPE', 400);
      }
      if (rawOrderType && rawOrderType !== inv.order_type) {
        oldValues.order_type = inv.order_type;
        newValues.order_type = rawOrderType;
        updateClauses.push(`order_type = $${pIdx++}`);
        updateParams.push(rawOrderType);
      }
    }

    // 8. Table number snapshot (for Dine-in)
    if (payload.table_number_snapshot !== undefined || payload.tableNumber !== undefined) {
      const rawTable = payload.table_number_snapshot !== undefined ? payload.table_number_snapshot : payload.tableNumber;
      const cleanTable = rawTable ? String(rawTable).trim().slice(0, 50) : null;
      if (cleanTable !== (inv.table_number_snapshot || null)) {
        oldValues.table_number_snapshot = inv.table_number_snapshot;
        newValues.table_number_snapshot = cleanTable;
        updateClauses.push(`table_number_snapshot = $${pIdx++}`);
        updateParams.push(cleanTable);
      }
    }

    // 9. Parcel order number (for Parcel)
    if (payload.parcel_order_number !== undefined || payload.parcelOrderNumber !== undefined) {
      const rawParcel = payload.parcel_order_number !== undefined ? payload.parcel_order_number : payload.parcelOrderNumber;
      const cleanParcel = rawParcel ? String(rawParcel).trim().slice(0, 50) : null;
      if (cleanParcel !== (inv.parcel_order_number || null)) {
        oldValues.parcel_order_number = inv.parcel_order_number;
        newValues.parcel_order_number = cleanParcel;
        updateClauses.push(`parcel_order_number = $${pIdx++}`);
        updateParams.push(cleanParcel);
      }
    }

    // Always update updated_at timestamp
    updateClauses.push(`updated_at = clock_timestamp()`);

    updateParams.push(invoiceId, companyId);
    const updateSql = `
      UPDATE invoices
      SET ${updateClauses.join(', ')}
      WHERE id = $${pIdx++} AND company_id = $${pIdx++}
      RETURNING *
    `;
    await client.query(updateSql, updateParams);

    // 10. Audit event
    const editReason = payload.reason ? String(payload.reason).trim() : (payload.editReason ? String(payload.editReason).trim() : 'Admin invoice edit');
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_UPDATED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      oldValues: {
        invoice_number: inv.invoice_number,
        payment_status: inv.payment_status,
        ...oldValues
      },
      newValues: {
        invoice_number: inv.invoice_number,
        payment_status: inv.payment_status,
        edit_reason: editReason,
        ...newValues
      }
    });

    await client.query('COMMIT');

    // Fetch and return complete updated invoice with items, payments, and refunds
    return await getInvoiceById(companyId, invoiceId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Creates and finalizes refund voucher + payment allocations for a PAID invoice.
 * Supports partial refunds, atomic concurrency locking, and idempotency key caching.
 */
async function refundInvoice(companyId, userId, invoiceId, payload, idempotencyKey = null) {
  const { reason, amount } = payload || {};
  if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
    throw new BillingError('Refund reason is required.', 'REFUND_REASON_REQUIRED', 400);
  }

  // Canonicalize payload for idempotency if key provided
  const payloadCanonical = JSON.stringify({
    invoiceId,
    amount: amount !== undefined ? amount : null,
    reason: reason.trim()
  });
  const payloadHash = crypto.createHash('sha256').update(payloadCanonical).digest('hex');

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // Advisory lock & check on idempotency key if provided
    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:refund:${idempotencyKey}`).digest().readInt32BE(0);
      await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);

      const existingIdemp = await client.query(
        `SELECT request_params_hash, response_status_code, response_body
         FROM idempotency_keys
         WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );

      if (existingIdemp.rows.length > 0) {
        const row = existingIdemp.rows[0];
        if (row.request_params_hash !== payloadHash) {
          throw new BillingError('IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 409);
        }
        await client.query('COMMIT');
        return typeof row.response_body === 'string' ? JSON.parse(row.response_body) : row.response_body;
      }
    }

    // Serialize lifecycle operations (retention vs refund) on the same invoiceId
    const lifecycleLockHash = crypto.createHash('sha256').update(`invoice_lifecycle:${companyId}:${invoiceId}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lifecycleLockHash]);

    // Row lock invoice (operational or retained financial record)
    const parent = await resolveFinancialInvoiceParent(client, invoiceId, companyId, { lock: true });
    if (!parent) {
      throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
    }

    const isRetainedParent = parent.source === 'RETAINED';
    const effectiveInvoiceId = isRetainedParent ? null : parent.operationalInvoiceId;
    const effectiveRetainedRecordId = isRetainedParent ? parent.retainedRecordId : null;
    const parentFilterCol = isRetainedParent ? 'retained_record_id' : 'invoice_id';
    const parentFilterVal = isRetainedParent ? effectiveRetainedRecordId : effectiveInvoiceId;

    const inv = parent.record;
    if (inv.payment_status === 'REFUNDED') {
      throw new BillingError('Invoice is already fully refunded.', 'INVOICE_NOT_PAID', 400);
    }
    if (inv.payment_status !== 'PAID') {
      throw new BillingError(`Cannot refund invoice in status "${inv.payment_status}". Must be PAID.`, 'INVOICE_NOT_PAID', 400);
    }

    // Lock payments
    const payRes = await client.query(
      `SELECT p.id, p.payment_method, p.amount
       FROM payments p
       WHERE p.${parentFilterCol} = $1 AND p.company_id = $2 AND p.status = 'SUCCESS'
       ORDER BY p.created_at ASC
       FOR UPDATE`,
      [parentFilterVal, companyId]
    );

    if (payRes.rows.length === 0) {
      throw new BillingError('No successful payments found to refund.', 'NO_PAYMENTS_TO_REFUND', 400);
    }

    // Fetch existing refund allocations per payment
    const allocRes = await client.query(
      `SELECT payment_id, COALESCE(SUM(amount), 0.00) AS refunded_amount
       FROM refund_allocations
       WHERE ${parentFilterCol} = $1 AND company_id = $2
       GROUP BY payment_id`,
      [parentFilterVal, companyId]
    );
    const refundMap = new Map();
    for (const row of allocRes.rows) {
      refundMap.set(row.payment_id, row.refunded_amount);
    }

    // Determine target refund amount
    const grandTotalPaise = stringToPaise(inv.grand_total);

    // Calculate available balance across payments
    let availableTotalPaise = 0n;
    const paymentBalances = [];
    for (const p of payRes.rows) {
      const pAmtPaise = stringToPaise(p.amount);
      const refundedStr = refundMap.get(p.id) || '0.00';
      const pRefPaise = stringToPaise(refundedStr);
      const remPaise = pAmtPaise - pRefPaise;
      if (remPaise > 0n) {
        paymentBalances.push({ id: p.id, remainingPaise: remPaise });
        availableTotalPaise += remPaise;
      }
    }

    if (availableTotalPaise <= 0n) {
      throw new BillingError('Invoice has no remaining refundable balance.', 'INVOICE_NOT_PAID', 400);
    }

    const refundTargetPaise = (amount !== undefined && amount !== null) ? stringToPaise(amount) : availableTotalPaise;

    if (refundTargetPaise <= 0n) {
      throw new BillingError('Refund amount must be greater than zero.', 'INVALID_REFUND_AMOUNT', 400);
    }

    if (refundTargetPaise > availableTotalPaise) {
      throw new BillingError(
        `Requested refund (${paiseToString(refundTargetPaise)}) exceeds available unrefunded balance (${paiseToString(availableTotalPaise)}).`,
        'REFUND_EXCEEDS_BALANCE',
        400
      );
    }

    // 1. Insert refund voucher as PENDING
    const vRes = await client.query(
      `INSERT INTO refund_vouchers (company_id, invoice_id, retained_record_id, amount, status, reason, created_by)
       VALUES ($1, $2, $3, $4, 'PENDING', $5, $6)
       RETURNING id, amount, status, reason, created_at`,
      [companyId, effectiveInvoiceId, effectiveRetainedRecordId, paiseToString(refundTargetPaise), reason.trim(), userId]
    );
    const voucher = vRes.rows[0];

    // 2. Insert refund allocations across available payments
    let remainingToAllocate = refundTargetPaise;
    const allocations = [];

    for (const pb of paymentBalances) {
      if (remainingToAllocate <= 0n) break;
      const allocPaise = remainingToAllocate < pb.remainingPaise ? remainingToAllocate : pb.remainingPaise;

      const aRes = await client.query(
        `INSERT INTO refund_allocations (company_id, refund_voucher_id, payment_id, invoice_id, retained_record_id, amount)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, payment_id, amount`,
        [companyId, voucher.id, pb.id, effectiveInvoiceId, effectiveRetainedRecordId, paiseToString(allocPaise)]
      );
      allocations.push(aRes.rows[0]);
      remainingToAllocate -= allocPaise;
    }

    // 3. Mark voucher COMPLETED
    await client.query(
      `UPDATE refund_vouchers
       SET status = 'COMPLETED', updated_at = clock_timestamp()
       WHERE id = $1`,
      [voucher.id]
    );

    // 4. Update invoice status: REFUNDED only if remaining balance is zero, otherwise remain PAID
    const newRemainingPaise = availableTotalPaise - refundTargetPaise;
    const isFullyRefunded = (newRemainingPaise === 0n);
    const finalPaymentStatus = isFullyRefunded ? 'REFUNDED' : 'PAID';

    if (!isRetainedParent) {
      if (isFullyRefunded) {
        await client.query(
          `UPDATE invoices
           SET payment_status = 'REFUNDED', updated_at = clock_timestamp()
           WHERE id = $1`,
          [invoiceId]
        );
      } else {
        await client.query(
          `UPDATE invoices
           SET updated_at = clock_timestamp()
           WHERE id = $1`,
          [invoiceId]
        );
      }
    }

    // 5. Audit log
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_REFUNDED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      newValues: {
        invoice_number: inv.invoice_number,
        voucher_id: voucher.id,
        refund_amount: paiseToString(refundTargetPaise),
        payment_status: finalPaymentStatus,
        remaining_balance: paiseToString(newRemainingPaise),
        allocations: allocations.map(a => ({ payment_id: a.payment_id, amount: a.amount }))
      }
    });

    const totalRefundedPaise = grandTotalPaise - newRemainingPaise;
    const responseData = {
      success: true,
      invoiceId,
      invoiceNumber: inv.invoice_number,
      paymentStatus: finalPaymentStatus,
      isFullyRefunded,
      refundAmount: paiseToString(refundTargetPaise),
      totalRefunded: paiseToString(totalRefundedPaise),
      remainingBalance: paiseToString(newRemainingPaise),
      voucher: {
        id: voucher.id,
        amount: voucher.amount,
        status: 'COMPLETED',
        reason: voucher.reason,
        allocations
      },
      allocations
    };

    // Store in idempotency_keys if key provided
    if (idempotencyKey) {
      await client.query(
        `INSERT INTO idempotency_keys (
           company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES (
           $1, $2, $3, '/api/v1/billing/invoices/refund', $4,
           200, $5, 'COMPLETED', clock_timestamp() + INTERVAL '24 hours'
         )`,
        [companyId, userId, idempotencyKey, payloadHash, JSON.stringify(responseData)]
      );
    }

    await publishEventTx(client, {
      companyId,
      eventType: 'invoice.refunded',
      aggregateId: invoiceId,
      payload: {
        invoiceId,
        voucherId: voucher.id,
        status: 'COMPLETED'
      }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'payment.updated',
      aggregateId: invoiceId,
      payload: { invoiceId, status: 'REFUNDED' }
    });
    await publishEventTx(client, {
      companyId,
      eventType: 'reports.invalidate',
      payload: { reason: 'invoice.refunded', invoiceId }
    });

    await maybeEnqueueLocalOutboxTx(client, {
      companyId,
      aggregateType: 'REFUND',
      aggregateId: voucher.id,
      operationType: 'REFUND_SYNC',
      payload: {
        refundVoucher: voucher,
        allocations,
        creditNote: typeof creditNote !== 'undefined' ? creditNote : null
      }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'REFUND',
      entityId: voucher.id,
      payload: {
        refundVoucher: voucher,
        allocations,
        creditNote: typeof creditNote !== 'undefined' ? creditNote : null
      }
    });

    await client.query('COMMIT');
    return responseData;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Fetches invoice by ID with items, payments, and refunds.
 */
async function getInvoiceById(companyId, invoiceId) {
  const invRes = await pool.query(
    `SELECT i.*, u.username AS cashier_username
     FROM invoices i
     JOIN users u ON i.cashier_id = u.id
     WHERE i.id = $1 AND i.company_id = $2`,
    [invoiceId, companyId]
  );

  if (invRes.rows.length === 0) {
    const retained = await getRetainedInvoiceByOriginalId(pool, invoiceId, companyId);
    if (retained) {
      return {
        ...retained,
        id: retained.original_invoice_id,
        refundVouchers: retained.refund_vouchers || []
      };
    }
    throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
  }

  const invoice = invRes.rows[0];

  const itemsRes = await pool.query(
    `SELECT id, company_id, invoice_id, product_id, brand_id, brand_name_snapshot, brand_code_snapshot,
            item_name_snapshot, sku_snapshot, hsn_sac_code_snapshot, is_kitchen_item_snapshot,
            quantity, unit_price, gross_amount, discount_amount, taxable_value, tax_rate_percentage,
            cgst_rate, cgst_amount, sgst_rate, sgst_amount, igst_rate, igst_amount,
            cess_rate, cess_amount, rounding_residual, line_total, notes
     FROM invoice_items
     WHERE invoice_id = $1
     ORDER BY id ASC`,
    [invoiceId]
  );

  const paymentsRes = await pool.query(
    `SELECT *
     FROM payments
     WHERE invoice_id = $1
     ORDER BY created_at ASC`,
    [invoiceId]
  );

  const vouchersRes = await pool.query(
    `SELECT rv.*, json_agg(ra.*) FILTER (WHERE ra.id IS NOT NULL) AS allocations
     FROM refund_vouchers rv
     LEFT JOIN refund_allocations ra ON ra.refund_voucher_id = rv.id
     WHERE rv.invoice_id = $1
     GROUP BY rv.id
     ORDER BY rv.created_at ASC`,
    [invoiceId]
  );

  return {
    ...invoice,
    items: itemsRes.rows,
    payments: paymentsRes.rows,
    refundVouchers: vouchersRes.rows
  };
}

/**
 * Lists invoices with filters and pagination.
 */
async function listInvoices(companyId, query = {}) {
  const {
    paymentStatus,
    status,
    search,
    startDate,
    endDate,
    cashierId,
    includeItems,
    limit = 20,
    offset = 0
  } = query;

  const conditions = ['i.company_id = $1'];
  const values = [companyId];
  let idx = 2;

  const targetStatus = paymentStatus || status;
  if (targetStatus === 'DELETED') {
    conditions.push('i.is_deleted = TRUE');
  } else if (query.isDeleted === 'true' || query.isDeleted === true) {
    conditions.push('i.is_deleted = TRUE');
  } else {
    if (query.includeDeleted !== 'true' && query.includeDeleted !== true) {
      conditions.push('(i.is_deleted IS FALSE OR i.is_deleted IS NULL)');
    }
    if (targetStatus) {
      conditions.push(`i.payment_status = $${idx++}`);
      values.push(targetStatus);
    }
  }
  if (cashierId) {
    conditions.push(`i.cashier_id = $${idx++}`);
    values.push(cashierId);
  }
  if (startDate) {
    conditions.push(`i.created_at >= $${idx++}`);
    values.push(startDate);
  }
  if (endDate) {
    conditions.push(`i.created_at <= $${idx++}`);
    values.push(endDate);
  }
  if (search && search.trim()) {
    conditions.push(`(i.invoice_number ILIKE $${idx} OR i.cashier_name_snapshot ILIKE $${idx} OR i.parcel_order_number ILIKE $${idx} OR i.customer_name ILIKE $${idx})`);
    values.push(`%${search.trim()}%`);
    idx++;
  }

  const whereClause = conditions.join(' AND ');

  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total FROM invoices i WHERE ${whereClause}`,
    values
  );

  const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const parsedOffset = Math.max(parseInt(offset, 10) || 0, 0);

  const invRes = await pool.query(
    `SELECT i.id, i.invoice_number, i.financial_year, i.counter_code,
            i.company_legal_name_snapshot, i.company_trade_name_snapshot,
            i.cashier_name_snapshot, i.grand_total, i.payment_status,
            i.order_type, i.table_number_snapshot, i.parcel_order_number,
            i.customer_name,
            i.settled_at, i.voided_at, i.void_reason, i.created_at,
            i.is_deleted, i.deleted_at, i.deleted_by_user_id, i.delete_reason,
            COALESCE(
              (
                SELECT string_agg(DISTINCT p.payment_method, ', ')
                FROM payments p
                WHERE p.invoice_id = i.id AND p.status = 'SUCCESS'
              ),
              CASE WHEN i.payment_status = 'PENDING' THEN 'DRAFT' ELSE 'N/A' END
            ) AS payment_method
     FROM invoices i
     WHERE ${whereClause}
     ORDER BY i.created_at DESC
     LIMIT $${idx++} OFFSET $${idx++}`,
    [...values, parsedLimit, parsedOffset]
  );

  // Optional line items (one extra query for the whole page, not one per invoice)
  if ((includeItems === true || includeItems === 'true') && invRes.rows.length > 0) {
    const ids = invRes.rows.map((r) => r.id);
    const itemsRes = await pool.query(
      `SELECT invoice_id, item_name_snapshot, quantity, unit_price, line_total, is_kitchen_item_snapshot
       FROM invoice_items
       WHERE company_id = $1 AND invoice_id = ANY($2::uuid[])
       ORDER BY invoice_id, id`,
      [companyId, ids]
    );
    const byInvoice = new Map();
    for (const it of itemsRes.rows) {
      if (!byInvoice.has(it.invoice_id)) byInvoice.set(it.invoice_id, []);
      byInvoice.get(it.invoice_id).push({
        item_name_snapshot: it.item_name_snapshot,
        quantity: it.quantity,
        unit_price: it.unit_price,
        line_total: it.line_total,
        is_kitchen_item_snapshot: it.is_kitchen_item_snapshot
      });
    }
    for (const r of invRes.rows) r.items = byInvoice.get(r.id) || [];
  }

  return {
    invoices: invRes.rows,
    total: countRes.rows[0].total,
    limit: parsedLimit,
    offset: parsedOffset
  };
}

/**
 * Lists unmatched gateway orphan captures.
 */
async function listOrphanCaptures(companyId = null, query = {}) {
  const { status = 'PENDING_REFUND', limit = 50, offset = 0 } = query;

  const rawLimit = String(limit).trim();
  const rawOffset = String(offset).trim();
  if (!/^\d+$/.test(rawLimit) || !/^\d+$/.test(rawOffset)) {
    throw new BillingError('Invalid pagination parameters. limit and offset must be integers.', 'INVALID_PAGINATION', 400);
  }
  const parsedLimit = parseInt(rawLimit, 10);
  const parsedOffset = parseInt(rawOffset, 10);
  if (parsedLimit < 1 || parsedOffset < 0) {
    throw new BillingError('Invalid pagination parameters. limit must be >= 1 and offset >= 0.', 'INVALID_PAGINATION', 400);
  }
  const safeLimit = Math.min(parsedLimit, 100);
  const safeOffset = parsedOffset;

  const conditions = [];
  const values = [];
  let idx = 1;

  if (companyId) {
    conditions.push(`(company_id = $${idx++} OR company_id IS NULL)`);
    values.push(companyId);
  }
  if (status) {
    conditions.push(`status = $${idx++}`);
    values.push(status);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const res = await pool.query(
    `SELECT * FROM gateway_orphan_captures
     ${whereClause}
     ORDER BY created_at DESC
     LIMIT $${idx++} OFFSET $${idx++}`,
    [...values, safeLimit, safeOffset]
  );

  return res.rows;
}

/**
 * Records an interim partial payment against a PENDING or PARTIALLY_PAID invoice.
 * If the payment completes the full grand_total balance, it finalizes the invoice to PAID,
 * completes table session (if any), consumes inventory stock, and enqueues receipt outbox.
 * If balance remains, transitions invoice to PARTIALLY_PAID.
 */
async function recordPartialPayment({ companyId, userId, invoiceId, payment, idempotencyKey }) {
  if (!payment || typeof payment !== 'object') {
    throw new BillingError('Payment payload is required.', 'PAYMENT_REQUIRED', 400);
  }

  const payloadCanonical = JSON.stringify({ invoiceId, payment });
  const payloadHash = crypto.createHash('sha256').update(payloadCanonical).digest('hex');

  const client = await pool.connect();
  let clientReleased = false;
  const releaseClientOnce = () => {
    if (!clientReleased) {
      clientReleased = true;
      client.release();
    }
  };
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // Advisory lock if idempotencyKey provided
    if (idempotencyKey) {
      const keyLockHash = crypto.createHash('sha256').update(`${companyId}:${idempotencyKey}`).digest().readInt32BE(0);
      await client.query('SELECT pg_advisory_xact_lock($1)', [keyLockHash]);

      const existingIdemp = await client.query(
        `SELECT request_params_hash, response_status_code, response_body
         FROM idempotency_keys
         WHERE company_id = $1 AND key = $2`,
        [companyId, idempotencyKey]
      );

      if (existingIdemp.rows.length > 0) {
        const row = existingIdemp.rows[0];
        if (row.request_params_hash !== payloadHash) {
          throw new BillingError('IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 'IDEMPOTENCY_KEY_PAYLOAD_MISMATCH', 409);
        }
        await client.query('COMMIT');
        return row.response_body;
      }
    }

    // Row lock on invoice
    const invRes = await client.query(
      `SELECT id, company_id, invoice_number, payment_status, is_active, grand_total, table_session_id
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      throw new BillingError('Invoice not found under tenant company.', 'INVOICE_NOT_FOUND', 404);
    }

    const invoice = invRes.rows[0];
    if (!invoice.is_active) {
      throw new BillingError('Cannot record payment for inactive invoice.', 'INVOICE_INACTIVE', 400);
    }
    if (invoice.payment_status === 'PAID') {
      throw new BillingError('Invoice is already fully PAID.', 'INVOICE_ALREADY_PAID', 400);
    }
    if (invoice.payment_status === 'VOIDED' || invoice.payment_status === 'REFUNDED') {
      throw new BillingError(`Cannot record payment for invoice in status "${invoice.payment_status}".`, 'INVALID_INVOICE_STATUS', 400);
    }

    // Sum existing successful payments
    const payRes = await client.query(
      `SELECT id, amount FROM payments
       WHERE invoice_id = $1 AND company_id = $2 AND status = 'SUCCESS'
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    let existingPaidPaise = 0n;
    for (const p of payRes.rows) {
      existingPaidPaise += stringToPaise(p.amount);
    }

    const grandTotalPaise = stringToPaise(invoice.grand_total);
    const remainingBalancePaise = grandTotalPaise - existingPaidPaise;

    if (remainingBalancePaise <= 0n) {
      throw new BillingError('Invoice is already fully paid.', 'INVOICE_ALREADY_PAID', 400);
    }

    // Validate payment method
    const method = String(payment.payment_method || payment.paymentMethod || payment.method || '').toUpperCase();
    if (!ALLOWED_PAYMENT_METHODS.has(method)) {
      throw new BillingError(`Invalid payment method "${method}". Allowed: ${Array.from(ALLOWED_PAYMENT_METHODS).join(', ')}`, 'INVALID_PAYMENT_METHOD', 400);
    }

    const amountPaise = stringToPaise(payment.amount);
    if (amountPaise <= 0n) {
      throw new BillingError('Payment amount must be greater than zero.', 'INVALID_PAYMENT_AMOUNT', 400);
    }

    if (amountPaise > remainingBalancePaise) {
      throw new BillingError(
        `Payment amount (${paiseToString(amountPaise)}) exceeds outstanding balance (${paiseToString(remainingBalancePaise)}).`,
        'PAYMENT_EXCEEDS_BALANCE',
        400
      );
    }

    let tenderedPaise = amountPaise;
    let changePaise = 0n;

    if (method === 'CASH') {
      if (!payment.tendered_amount && !payment.tenderedAmount) {
        throw new BillingError('Cash payment requires tendered_amount.', 'CASH_TENDERED_AMOUNT_REQUIRED', 400);
      }
      tenderedPaise = stringToPaise(payment.tendered_amount || payment.tenderedAmount);
      if (tenderedPaise < amountPaise) {
        throw new BillingError(`Cash tendered (${paiseToString(tenderedPaise)}) is less than payment amount (${paiseToString(amountPaise)}).`, 'CASH_TENDERED_LESS_THAN_AMOUNT', 400);
      }
      changePaise = tenderedPaise - amountPaise;
    } else {
      if ((payment.tendered_amount || payment.tenderedAmount) && stringToPaise(payment.tendered_amount || payment.tenderedAmount) !== amountPaise) {
        throw new BillingError('Non-cash payment tender must match exact payment amount.', 'NON_CASH_TENDER_MISMATCH', 400);
      }
    }

    const verificationStatus = (payment.verification_status || payment.verificationStatus || 'RECORDED').toUpperCase();
    if (!['RECORDED', 'MANUALLY_RECORDED', 'VERIFIED', 'UNVERIFIED', 'PENDING_RECONCILIATION'].includes(verificationStatus)) {
      throw new BillingError(`Invalid verification_status "${verificationStatus}". Allowed: RECORDED, MANUALLY_RECORDED, VERIFIED, UNVERIFIED, PENDING_RECONCILIATION`, 'INVALID_VERIFICATION_STATUS', 400);
    }

    // Insert payment record
    const pInsert = await client.query(
      `INSERT INTO payments (
         company_id, invoice_id, payment_method, amount,
         tendered_amount, change_returned, transaction_reference,
         verification_status, auth_code, card_network, card_last4, notes,
         status, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'SUCCESS', $13)
       RETURNING id, payment_method, amount, tendered_amount, change_returned, status, transaction_reference, verification_status, auth_code, card_network, card_last4, notes, created_at`,
      [
        companyId, invoiceId, method, paiseToString(amountPaise),
        paiseToString(tenderedPaise), paiseToString(changePaise), payment.transaction_reference || payment.transactionRef || null,
        verificationStatus, payment.auth_code || payment.authCode || null, payment.card_network || payment.cardNetwork || null,
        payment.card_last4 || payment.cardLast4 || null, payment.notes || null,
        userId
      ]
    );
    const paymentRow = pInsert.rows[0];

    const newPaidPaise = existingPaidPaise + amountPaise;
    const newRemainingPaise = grandTotalPaise - newPaidPaise;
    const isFullyPaid = (newRemainingPaise === 0n);
    const newPaymentStatus = isFullyPaid ? 'PAID' : 'PARTIALLY_PAID';

    let outboxId = null;

    if (isFullyPaid) {
      await client.query(
        `UPDATE invoices
         SET payment_status = 'PAID',
             settled_at = clock_timestamp(),
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [invoiceId, companyId]
      );

      if (invoice.table_session_id) {
        await client.query(
          `UPDATE table_sessions
           SET status = 'COMPLETED',
               invoice_id = $1,
               closed_at = clock_timestamp(),
               updated_at = clock_timestamp()
           WHERE id = $2 AND company_id = $3 AND closed_at IS NULL`,
          [invoiceId, invoice.table_session_id, companyId]
        );
      }

      await consumeStockForInvoiceTx(client, { companyId, invoiceId, userId, tableSessionId: invoice.table_session_id || null });

      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'AUTH_CHECKOUT_COMPLETED',
        entityType: 'INVOICE',
        entityId: invoiceId,
        newValues: {
          invoice_number: invoice.invoice_number,
          grand_total: invoice.grand_total,
          total_paid: paiseToString(newPaidPaise),
          final_payment_id: paymentRow.id
        }
      });

      const outboxRes = await client.query(
        `INSERT INTO receipt_outbox (
           company_id, invoice_id, user_id, status
         ) VALUES ($1, $2, $3, 'PENDING')
         RETURNING id`,
        [companyId, invoiceId, userId]
      );
      outboxId = outboxRes.rows[0].id;
    } else {
      await client.query(
        `UPDATE invoices
         SET payment_status = 'PARTIALLY_PAID',
             updated_at = clock_timestamp()
         WHERE id = $1 AND company_id = $2`,
        [invoiceId, companyId]
      );

      await recordAuditEventTx(client, {
        companyId,
        userId,
        action: 'INVOICE_PARTIAL_PAYMENT_RECORDED',
        entityType: 'INVOICE',
        entityId: invoiceId,
        newValues: {
          invoice_number: invoice.invoice_number,
          grand_total: invoice.grand_total,
          amount_paid: paiseToString(amountPaise),
          total_paid: paiseToString(newPaidPaise),
          outstanding_balance: paiseToString(newRemainingPaise),
          payment_id: paymentRow.id
        }
      });
    }

    const responsePayload = {
      success: true,
      invoice_id: invoiceId,
      invoice_number: invoice.invoice_number,
      payment_status: newPaymentStatus,
      grand_total: invoice.grand_total,
      total_paid: paiseToString(newPaidPaise),
      outstanding_balance: paiseToString(newRemainingPaise),
      fully_paid: isFullyPaid,
      payment: paymentRow,
      receipt_outbox_id: outboxId
    };

    if (idempotencyKey) {
      await client.query(
        `INSERT INTO idempotency_keys (
           company_id, user_id, key, request_path, request_params_hash,
           response_status_code, response_body, status, expires_at
         ) VALUES (
           $1, $2, $3, '/api/v1/billing/invoices/payments', $4,
           200, $5, 'COMPLETED', clock_timestamp() + INTERVAL '24 hours'
         )`,
        [companyId, userId, idempotencyKey, payloadHash, JSON.stringify(responsePayload)]
      );
    }

    await publishEventTx(client, {
      companyId,
      eventType: 'payment.updated',
      aggregateId: invoiceId,
      payload: {
        invoiceId,
        paymentStatus: isFullyPaid ? 'PAID' : 'PARTIAL'
      }
    });
    if (isFullyPaid) {
      await publishEventTx(client, {
        companyId,
        eventType: 'sale.completed',
        aggregateId: invoiceId,
        payload: { invoiceId, paymentStatus: 'PAID' }
      });
      await publishEventTx(client, {
        companyId,
        eventType: 'reports.invalidate',
        payload: { reason: 'sale.completed', invoiceId }
      });
    }

    await client.query('COMMIT');
    releaseClientOnce();

    // Post-commit receipt dispatch if fully paid
    if (outboxId) {
      try {
        const { processReceiptOutboxEntry } = require('./printer.service');
        await processReceiptOutboxEntry(outboxId, pool);
      } catch (dispatchErr) {
        logger.warn('Post-commit receipt dispatch failure on partial payment finalization', {
          invoiceId,
          outboxId,
          error: dispatchErr.message
        });
      }
    }

    return responsePayload;
  } catch (err) {
    if (!clientReleased) {
      await client.query('ROLLBACK').catch(() => { });
    }
    throw err;
  } finally {
    releaseClientOnce();
  }
}

/**
 * Retrieves daily cashier register summary, cash in drawer, and reconciliation metrics.
 */
async function getCashierDailySummary({ companyId, cashierId, date = null }) {
  const targetDate = date ? new Date(date) : new Date();
  const startOfDay = new Date(targetDate);
  startOfDay.setHours(0, 0, 0, 0);
  const endOfDay = new Date(targetDate);
  endOfDay.setHours(23, 59, 59, 999);

  // Check for active open shift
  const shiftRes = await pool.query(
    `SELECT id, company_id, cashier_id, opening_float, actual_cash, expected_cash,
            variance, status, opened_at, closed_at, notes
     FROM cashier_shifts
     WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'
     ORDER BY opened_at DESC
     LIMIT 1`,
    [companyId, cashierId]
  );
  const activeShift = shiftRes.rows[0] || null;

  const windowStart = activeShift ? activeShift.opened_at : startOfDay;
  const windowEnd = activeShift && activeShift.closed_at ? activeShift.closed_at : new Date();

  // Aggregate payments by method
  const payRes = await pool.query(
    `SELECT
       payment_method,
       verification_status,
       COUNT(*)::int as count,
       COALESCE(SUM(amount), 0.00)::numeric(12,2) as total_amount,
       COALESCE(SUM(tendered_amount), 0.00)::numeric(12,2) as total_tendered,
       COALESCE(SUM(change_returned), 0.00)::numeric(12,2) as total_change
     FROM payments
     WHERE company_id = $1
       AND created_by = $2
       AND status = 'SUCCESS'
       AND created_at >= $3 AND created_at <= $4
     GROUP BY payment_method, verification_status`,
    [companyId, cashierId, windowStart, windowEnd]
  );

  // Aggregate refunds created by cashier
  const refRes = await pool.query(
    `SELECT
       COALESCE(SUM(amount), 0.00)::numeric(12,2) as total_refunded,
       COUNT(*)::int as refund_count
     FROM refund_vouchers
     WHERE company_id = $1
       AND created_by = $2
       AND status = 'COMPLETED'
       AND created_at >= $3 AND created_at <= $4`,
    [companyId, cashierId, windowStart, windowEnd]
  );

  let cashAmount = 0;
  let cashTendered = 0;
  let cashChange = 0;
  let cashTxCount = 0;

  let upiAmount = 0;
  let upiTxCount = 0;
  let upiUnverifiedCount = 0;

  let cardAmount = 0;
  let cardTxCount = 0;

  let otherAmount = 0;
  let otherTxCount = 0;

  for (const row of payRes.rows) {
    const amt = parseFloat(row.total_amount) || 0;
    const cnt = row.count;
    if (row.payment_method === 'CASH') {
      cashAmount += amt;
      cashTendered += parseFloat(row.total_tendered) || 0;
      cashChange += parseFloat(row.total_change) || 0;
      cashTxCount += cnt;
    } else if (row.payment_method === 'UPI') {
      upiAmount += amt;
      upiTxCount += cnt;
      if (row.verification_status === 'UNVERIFIED' || row.verification_status === 'PENDING_RECONCILIATION') {
        upiUnverifiedCount += cnt;
      }
    } else if (row.payment_method === 'CARD') {
      cardAmount += amt;
      cardTxCount += cnt;
    } else {
      otherAmount += amt;
      otherTxCount += cnt;
    }
  }

  const openingFloat = activeShift ? parseFloat(activeShift.opening_float) || 0 : 0;
  const totalRefunded = parseFloat(refRes.rows[0]?.total_refunded) || 0;
  const refundCount = refRes.rows[0]?.refund_count || 0;

  const drawerExpRes = activeShift
    ? await pool.query(
      `SELECT
           COALESCE(SUM(CASE WHEN movement_type IN ('EXPENSE_OUTFLOW', 'SUPPLIER_OUTFLOW') THEN amount WHEN movement_type = 'EXPENSE_REVERSAL_INFLOW' THEN -amount ELSE 0 END), 0.00)::numeric(12,2) as total_outflow,
           COUNT(*) FILTER (WHERE movement_type IN ('EXPENSE_OUTFLOW', 'SUPPLIER_OUTFLOW'))::int as outflow_count
         FROM cash_drawer_movements
         WHERE company_id = $1 AND shift_id = $2`,
      [companyId, activeShift.id]
    )
    : await pool.query(
      `SELECT
           COALESCE(SUM(CASE WHEN movement_type IN ('EXPENSE_OUTFLOW', 'SUPPLIER_OUTFLOW') THEN amount WHEN movement_type = 'EXPENSE_REVERSAL_INFLOW' THEN -amount ELSE 0 END), 0.00)::numeric(12,2) as total_outflow,
           COUNT(*) FILTER (WHERE movement_type IN ('EXPENSE_OUTFLOW', 'SUPPLIER_OUTFLOW'))::int as outflow_count
         FROM cash_drawer_movements
         WHERE company_id = $1 AND recorded_by = $2 AND created_at >= $3 AND created_at <= $4`,
      [companyId, cashierId, windowStart, windowEnd]
    );
  const drawerExpenseOutflow = parseFloat(drawerExpRes.rows[0]?.total_outflow) || 0;
  const drawerExpenseCount = drawerExpRes.rows[0]?.outflow_count || 0;

  const expectedCashInDrawer = Math.max(0, openingFloat + cashAmount - totalRefunded - drawerExpenseOutflow);

  return {
    cashier_id: cashierId,
    shift: activeShift ? {
      id: activeShift.id,
      status: activeShift.status,
      opened_at: activeShift.opened_at,
      opening_float: activeShift.opening_float
    } : null,
    period: {
      start: windowStart,
      end: windowEnd
    },
    opening_float: openingFloat.toFixed(2),
    cash: {
      total_collected: cashAmount.toFixed(2),
      total_tendered: cashTendered.toFixed(2),
      total_change_returned: cashChange.toFixed(2),
      transaction_count: cashTxCount
    },
    upi: {
      total_collected: upiAmount.toFixed(2),
      transaction_count: upiTxCount,
      unverified_count: upiUnverifiedCount
    },
    card: {
      total_collected: cardAmount.toFixed(2),
      transaction_count: cardTxCount
    },
    other: {
      total_collected: otherAmount.toFixed(2),
      transaction_count: otherTxCount
    },
    refunds: {
      total_refunded: totalRefunded.toFixed(2),
      count: refundCount
    },
    drawer_expenses: {
      total_outflow: drawerExpenseOutflow.toFixed(2),
      count: drawerExpenseCount
    },
    total_sales_collected: (cashAmount + upiAmount + cardAmount + otherAmount).toFixed(2),
    total_transactions: cashTxCount + upiTxCount + cardTxCount + otherTxCount,
    expected_cash_in_drawer: expectedCashInDrawer.toFixed(2)
  };
}

/**
 * Opens a cashier shift with an opening float.
 */
async function openCashierShift({ companyId, cashierId, openingFloat = '0.00', notes = null }) {
  const floatNum = parseFloat(openingFloat) || 0;
  if (floatNum < 0) {
    throw new BillingError('Opening float cannot be negative.', 'INVALID_OPENING_FLOAT', 400);
  }

  // Check if cashier already has an OPEN shift
  const existing = await pool.query(
    `SELECT * FROM cashier_shifts
     WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'`,
    [companyId, cashierId]
  );

  if (existing.rows.length > 0) {
    return {
      message: 'Active shift already open',
      shift: existing.rows[0]
    };
  }

  const client = await pool.connect();
  let shift;
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    const res = await client.query(
      `INSERT INTO cashier_shifts (
         company_id, cashier_id, opening_float, status, notes
       ) VALUES ($1, $2, $3, 'OPEN', $4)
       RETURNING *`,
      [companyId, cashierId, floatNum.toFixed(2), notes]
    );

    shift = res.rows[0];

    await recordAuditEventTx(client, {
      companyId,
      userId: cashierId,
      action: 'CASHIER_SHIFT_OPENED',
      entityType: 'CASHIER_SHIFT',
      entityId: shift.id,
      newValues: {
        opening_float: shift.opening_float,
        opened_at: shift.opened_at
      }
    });

    await maybeEnqueueLocalOutboxTx(client, {
      companyId,
      aggregateType: 'CASHIER_SHIFT',
      aggregateId: shift.id,
      operationType: 'CASHIER_SHIFT_SYNC',
      payload: { shift }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'CASHIER_SHIFT',
      entityId: shift.id,
      payload: { shift }
    });

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  return {
    message: 'Shift opened successfully',
    shift
  };
}

/**
 * Closes an active cashier shift and computes cash drawer reconciliation variance.
 */
async function closeCashierShift({ companyId, cashierId, shiftId = null, actualCash, notes = null }) {
  if (actualCash === undefined || actualCash === null || isNaN(parseFloat(actualCash))) {
    throw new BillingError('Actual counted cash is required to close shift.', 'ACTUAL_CASH_REQUIRED', 400);
  }

  const actualCashNum = parseFloat(actualCash);
  if (actualCashNum < 0) {
    throw new BillingError('Actual cash cannot be negative.', 'INVALID_ACTUAL_CASH', 400);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    let shift;
    if (shiftId) {
      const res = await client.query(
        `SELECT * FROM cashier_shifts
         WHERE id = $1 AND company_id = $2
         FOR UPDATE`,
        [shiftId, companyId]
      );
      shift = res.rows[0];
    } else {
      const res = await client.query(
        `SELECT * FROM cashier_shifts
         WHERE company_id = $1 AND cashier_id = $2 AND status = 'OPEN'
         ORDER BY opened_at DESC
         LIMIT 1
         FOR UPDATE`,
        [companyId, cashierId]
      );
      shift = res.rows[0];
    }

    if (!shift) {
      throw new BillingError('No active open shift found to close.', 'NO_OPEN_SHIFT', 404);
    }
    if (shift.status === 'CLOSED') {
      throw new BillingError('This shift is already closed.', 'SHIFT_ALREADY_CLOSED', 400);
    }

    // Calculate shift summary
    const summary = await getCashierDailySummary({ companyId, cashierId });
    const expectedCash = parseFloat(summary.expected_cash_in_drawer) || 0;
    const variance = actualCashNum - expectedCash;

    const updateRes = await client.query(
      `UPDATE cashier_shifts
       SET status = 'CLOSED',
           closed_at = clock_timestamp(),
           expected_cash = $1,
           actual_cash = $2,
           variance = $3,
           notes = COALESCE($4, notes),
           updated_at = clock_timestamp()
       WHERE id = $5
       RETURNING *`,
      [expectedCash.toFixed(2), actualCashNum.toFixed(2), variance.toFixed(2), notes, shift.id]
    );

    const closedShift = updateRes.rows[0];

    await recordAuditEventTx(client, {
      companyId,
      userId: cashierId,
      action: 'CASHIER_SHIFT_CLOSED',
      entityType: 'CASHIER_SHIFT',
      entityId: closedShift.id,
      newValues: {
        opening_float: closedShift.opening_float,
        expected_cash: closedShift.expected_cash,
        actual_cash: closedShift.actual_cash,
        variance: closedShift.variance,
        closed_at: closedShift.closed_at
      }
    });

    const dmRes = await client.query(
      `SELECT * FROM cash_drawer_movements WHERE shift_id = $1 AND company_id = $2`,
      [closedShift.id, companyId]
    );

    await maybeEnqueueLocalOutboxTx(client, {
      companyId,
      aggregateType: 'CASHIER_SHIFT',
      aggregateId: closedShift.id,
      operationType: 'CASHIER_SHIFT_SYNC',
      payload: { shift: closedShift, drawerMovements: dmRes.rows }
    });
    await recordReplicaDeltaTx(client, {
      companyId,
      entityType: 'CASHIER_SHIFT',
      entityId: closedShift.id,
      payload: { shift: closedShift, drawerMovements: dmRes.rows }
    });

    await client.query('COMMIT');

    return {
      message: 'Shift closed and cash reconciled successfully',
      shift: closedShift,
      reconciliation: {
        opening_float: closedShift.opening_float,
        expected_cash: closedShift.expected_cash,
        actual_cash: closedShift.actual_cash,
        variance: closedShift.variance,
        variance_status: variance === 0 ? 'BALANCED' : variance > 0 ? 'OVERAGE' : 'SHORTAGE',
        summary
      }
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Changes the payment mode of an existing invoice.
 * STRICT BUSINESS RULE: Only invoices paid entirely by CASH can have their payment mode changed (e.g. to UPI or CARD).
 * Non-cash payments (CARD, UPI, OTHER) or split payments involving non-cash are strictly immutable.
 *
 * @param {string} companyId
 * @param {string} userId
 * @param {string} invoiceId
 * @param {Object} payload
 * @param {string} payload.newPaymentMethod Target method ('UPI' or 'CARD')
 * @param {string} [payload.transactionReference] Optional UTR / reference id
 * @param {string} [payload.cardNetwork] Optional card network
 * @param {string} [payload.cardLast4] Optional card last 4 digits
 * @param {string} [payload.notes] Optional user reason / note
 * @returns {Promise<Object>}
 */
async function changePaymentMode(companyId, userId, invoiceId, payload = {}) {
  const rawTargetMethod = payload.newPaymentMethod || payload.new_payment_method || payload.payment_method || payload.method;
  if (!rawTargetMethod || typeof rawTargetMethod !== 'string') {
    throw new BillingError('Target payment method is required.', 'PAYMENT_METHOD_REQUIRED', 400);
  }

  const targetMethod = rawTargetMethod.trim().toUpperCase();
  if (!['UPI', 'CARD'].includes(targetMethod)) {
    throw new BillingError('Invalid target payment method. Only UPI and CARD are allowed when changing from CASH.', 'INVALID_PAYMENT_METHOD', 400);
  }

  const transactionReference = (payload.transactionReference || payload.transaction_reference || '').trim() || null;
  const cardNetwork = (payload.cardNetwork || payload.card_network || '').trim() || null;
  const cardLast4 = (payload.cardLast4 || payload.card_last4 || '').trim() || null;
  const reasonNotes = (payload.notes || payload.reason || '').trim() || null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await assertCloudWriteAllowedTx(client, companyId);

    // 1. Lock invoice
    const invRes = await client.query(
      `SELECT id, invoice_number, payment_status, grand_total, cashier_id
       FROM invoices
       WHERE id = $1 AND company_id = $2
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (invRes.rows.length === 0) {
      const permCheck = await client.query(
        `SELECT id FROM retained_financial_records WHERE original_invoice_id = $1 AND company_id = $2
         UNION ALL
         SELECT id FROM audit_logs WHERE entity_id = $1::text AND company_id = $2 AND action = 'INVOICE_PERMANENTLY_DELETED'
         LIMIT 1`,
        [invoiceId, companyId]
      );
      if (permCheck.rows.length > 0) {
        throw new BillingError(
          'Permanently deleted invoices cannot be restored.',
          'PERMANENTLY_DELETED_CANNOT_RESTORE',
          400
        );
      }
      throw new BillingError('Invoice not found.', 'INVOICE_NOT_FOUND', 404);
    }

    const inv = invRes.rows[0];
    if (inv.payment_status !== 'PAID') {
      throw new BillingError(`Cannot change payment mode for invoice with status "${inv.payment_status}". Must be PAID.`, 'INVOICE_NOT_PAID', 400);
    }

    // 2. Lock payments
    const payRes = await client.query(
      `SELECT id, payment_method, amount, tendered_amount, change_returned, transaction_reference, verification_status, notes
       FROM payments
       WHERE invoice_id = $1 AND company_id = $2 AND status = 'SUCCESS'
       ORDER BY created_at ASC
       FOR UPDATE`,
      [invoiceId, companyId]
    );

    if (payRes.rows.length === 0) {
      throw new BillingError('No successful payment tenders found for this invoice.', 'NO_PAYMENTS_FOUND', 400);
    }

    // 3. ENFORCE "CASH ONLY" RESTRICTION:
    // Only invoices paid strictly by CASH can have their payment mode changed.
    const nonCashPayment = payRes.rows.find(p => p.payment_method !== 'CASH');
    if (nonCashPayment) {
      throw new BillingError(
        `Cannot change payment mode. Only invoices paid by Cash can be modified (current method includes "${nonCashPayment.payment_method}").`,
        'ONLY_CASH_MODE_CHANGE_ALLOWED',
        400
      );
    }

    // Lookup requesting user's username for audit trails
    const userRes = await client.query(`SELECT username, full_name FROM users WHERE id = $1`, [userId]);
    const modifierName = userRes.rows[0]?.username || userRes.rows[0]?.full_name || 'Staff';

    // 4. Update payments
    const updatedPaymentIds = [];
    for (const p of payRes.rows) {
      const auditNote = `Mode changed from CASH to ${targetMethod} by ${modifierName}${reasonNotes ? ` (${reasonNotes})` : ''}`;
      const newNote = p.notes ? `${p.notes} | ${auditNote}` : auditNote;

      await client.query(
        `UPDATE payments
         SET payment_method = $1,
             tendered_amount = amount,
             change_returned = 0.00,
             transaction_reference = COALESCE($2, transaction_reference),
             verification_status = 'RECORDED',
             card_network = $3,
             card_last4 = $4,
             notes = $5
         WHERE id = $6`,
        [targetMethod, transactionReference, targetMethod === 'CARD' ? cardNetwork : null, targetMethod === 'CARD' ? cardLast4 : null, newNote, p.id]
      );
      updatedPaymentIds.push(p.id);
    }

    // 5. Update invoice timestamp
    await client.query(
      `UPDATE invoices SET updated_at = clock_timestamp() WHERE id = $1`,
      [invoiceId]
    );

    // 6. Record transactional audit event
    await recordAuditEventTx(client, {
      companyId,
      userId,
      action: 'INVOICE_PAYMENT_MODE_CHANGED',
      entityType: 'INVOICE',
      entityId: invoiceId,
      oldValues: {
        invoice_number: inv.invoice_number,
        payment_method: 'CASH',
        payments: payRes.rows.map(p => ({ id: p.id, method: p.payment_method, amount: p.amount }))
      },
      newValues: {
        invoice_number: inv.invoice_number,
        payment_method: targetMethod,
        transaction_reference: transactionReference,
        modified_payments: updatedPaymentIds,
        reason: reasonNotes
      }
    });

    await client.query('COMMIT');

    return await getInvoiceById(companyId, invoiceId);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  BillingError,
  calculateCartPreview,
  createInvoice,
  updateDraftInvoiceItems,
  checkoutInvoice,
  checkoutInvoiceTx,
  recordPartialPayment,
  getCashierDailySummary,
  openCashierShift,
  closeCashierShift,
  voidInvoice,
  deleteInvoice,
  restoreInvoice,
  adminUpdateInvoice,
  refundInvoice,
  changePaymentMode,
  getInvoiceById,
  listInvoices,
  listOrphanCaptures,
  generateInvoiceNumber,
  getFinancialYear
};
