/**
 * 8it Cafe Cloud POS — Dashboard & Business Reporting Service
 * Multi-tenant, brand-segregated and consolidated business reporting engine.
 * Uses shared decimal-safe BigInt paise calculations and canonical invoice eligibility rules
 * across daily/weekly/monthly/yearly/custom sales, outlets, payments, GST, products, and refunds.
 */

const { pool } = require('../config/database');
const {
  eligibleInvoicePredicate,
  toPaise,
  fromPaise,
  sumPaise,
  computeAverageBillValue,
  computePercentageShare,
  normalizeProductRows,
  normalizeOrderTypeChannels,
  buildReconciledPaymentSummary
} = require('./report-calculations');

class ReportsError extends Error {
  constructor(message, code = 'REPORTS_ERROR', statusCode = 400) {
    super(message);
    this.name = 'ReportsError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const STATUTORY_DISCLAIMER =
  'Operational report derived from immutable invoice and tax snapshots. Accountant verification is required prior to statutory GST filings.';

/**
 * Returns Indian Standard Time (+05:30) date parts for a given Date object.
 */
function getISTDateParts(d = new Date()) {
  const utcMs = d.getTime() + (d.getTimezoneOffset() * 60000);
  const istDate = new Date(utcMs + (330 * 60000)); // +05:30 = 330 minutes

  const year = istDate.getFullYear();
  const month = istDate.getMonth() + 1; // 1-12
  const day = istDate.getDate();
  const dayOfWeek = istDate.getDay(); // 0 (Sun) - 6 (Sat)
  const hours = istDate.getHours();
  const minutes = istDate.getMinutes();
  const seconds = istDate.getSeconds();

  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = `${year}-${pad(month)}-${pad(day)}`;

  return { year, month, day, dayOfWeek, hours, minutes, seconds, dateStr, istDate };
}

/**
 * Constructs an ISO-8601 string with +05:30 offset for date boundaries.
 */
function makeISTBoundary(year, month, day, hours = 0, minutes = 0, seconds = 0, ms = 0) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}.${pad(ms, 3)}+05:30`;
}

/**
 * Resolves standard date presets or custom date range into [start, end) ISO strings (Asia/Kolkata).
 * All ranges use inclusive start and exclusive end.
 */
function resolveDateRange(preset = 'today', startDate = null, endDate = null) {
  const now = new Date();
  const ist = getISTDateParts(now);

  const pad = (n) => String(n).padStart(2, '0');

  switch (String(preset || 'today').toLowerCase()) {
    case 'today': {
      const start = makeISTBoundary(ist.year, ist.month, ist.day, 0, 0, 0, 0);
      const nextDay = new Date(Date.parse(`${ist.dateStr}T00:00:00+05:30`) + 86400000);
      const nextIst = getISTDateParts(nextDay);
      const end = makeISTBoundary(nextIst.year, nextIst.month, nextIst.day, 0, 0, 0, 0);
      return { start, end, startDate: ist.dateStr, endDate: ist.dateStr, preset: 'today', label: `Today (${ist.dateStr})` };
    }

    case 'yesterday': {
      const yesterdayDate = new Date(Date.parse(`${ist.dateStr}T00:00:00+05:30`) - 86400000);
      const yIst = getISTDateParts(yesterdayDate);
      const start = makeISTBoundary(yIst.year, yIst.month, yIst.day, 0, 0, 0, 0);
      const end = makeISTBoundary(ist.year, ist.month, ist.day, 0, 0, 0, 0);
      return { start, end, startDate: yIst.dateStr, endDate: yIst.dateStr, preset: 'yesterday', label: `Yesterday (${yIst.dateStr})` };
    }

    case 'this_week': {
      const currentDay = ist.dayOfWeek === 0 ? 7 : ist.dayOfWeek; // 1 (Mon) - 7 (Sun)
      const daysToSubtract = currentDay - 1;
      const mondayDate = new Date(Date.parse(`${ist.dateStr}T00:00:00+05:30`) - (daysToSubtract * 86400000));
      const mIst = getISTDateParts(mondayDate);
      const start = makeISTBoundary(mIst.year, mIst.month, mIst.day, 0, 0, 0, 0);

      const nextMondayDate = new Date(Date.parse(start) + (7 * 86400000));
      const nmIst = getISTDateParts(nextMondayDate);
      const end = makeISTBoundary(nmIst.year, nmIst.month, nmIst.day, 0, 0, 0, 0);

      const sundayDate = new Date(Date.parse(start) + (6 * 86400000));
      const sunIst = getISTDateParts(sundayDate);
      return { start, end, startDate: mIst.dateStr, endDate: sunIst.dateStr, preset: 'this_week', label: `This Week (${mIst.dateStr} to ${ist.dateStr})` };
    }

    case 'last_week': {
      const currentDay = ist.dayOfWeek === 0 ? 7 : ist.dayOfWeek;
      const daysToSubtract = currentDay - 1 + 7;
      const lastMondayDate = new Date(Date.parse(`${ist.dateStr}T00:00:00+05:30`) - (daysToSubtract * 86400000));
      const lmIst = getISTDateParts(lastMondayDate);
      const start = makeISTBoundary(lmIst.year, lmIst.month, lmIst.day, 0, 0, 0, 0);

      const thisMondayDate = new Date(Date.parse(start) + (7 * 86400000));
      const tmIst = getISTDateParts(thisMondayDate);
      const end = makeISTBoundary(tmIst.year, tmIst.month, tmIst.day, 0, 0, 0, 0);

      const lastSunday = new Date(Date.parse(start) + (6 * 86400000));
      const lsIst = getISTDateParts(lastSunday);
      return { start, end, startDate: lmIst.dateStr, endDate: lsIst.dateStr, preset: 'last_week', label: `Last Week (${lmIst.dateStr} to ${lsIst.dateStr})` };
    }

    case 'this_month': {
      const start = makeISTBoundary(ist.year, ist.month, 1, 0, 0, 0, 0);
      const nextMonthYear = ist.month === 12 ? ist.year + 1 : ist.year;
      const nextMonth = ist.month === 12 ? 1 : ist.month + 1;
      const end = makeISTBoundary(nextMonthYear, nextMonth, 1, 0, 0, 0, 0);
      const lastDay = new Date(ist.year, ist.month, 0).getDate();
      const endDateStr = `${ist.year}-${pad(ist.month)}-${pad(lastDay)}`;
      return { start, end, startDate: `${ist.year}-${pad(ist.month)}-01`, endDate: endDateStr, preset: 'this_month', label: `This Month (${ist.year}-${pad(ist.month)})` };
    }

    case 'last_month': {
      const lastMonthYear = ist.month === 1 ? ist.year - 1 : ist.year;
      const lastMonth = ist.month === 1 ? 12 : ist.month - 1;
      const start = makeISTBoundary(lastMonthYear, lastMonth, 1, 0, 0, 0, 0);
      const end = makeISTBoundary(ist.year, ist.month, 1, 0, 0, 0, 0);
      const lastDay = new Date(lastMonthYear, lastMonth, 0).getDate();
      return {
        start,
        end,
        startDate: `${lastMonthYear}-${pad(lastMonth)}-01`,
        endDate: `${lastMonthYear}-${pad(lastMonth)}-${pad(lastDay)}`,
        preset: 'last_month',
        label: `Last Month (${lastMonthYear}-${pad(lastMonth)})`
      };
    }

    case 'this_year': {
      const start = makeISTBoundary(ist.year, 1, 1, 0, 0, 0, 0);
      const end = makeISTBoundary(ist.year + 1, 1, 1, 0, 0, 0, 0);
      return {
        start,
        end,
        startDate: `${ist.year}-01-01`,
        endDate: `${ist.year}-12-31`,
        preset: 'this_year',
        label: `Year ${ist.year}`
      };
    }

    case 'last_year': {
      const prevYear = ist.year - 1;
      const start = makeISTBoundary(prevYear, 1, 1, 0, 0, 0, 0);
      const end = makeISTBoundary(ist.year, 1, 1, 0, 0, 0, 0);
      return {
        start,
        end,
        startDate: `${prevYear}-01-01`,
        endDate: `${prevYear}-12-31`,
        preset: 'last_year',
        label: `Year ${prevYear}`
      };
    }

    case 'this_financial_year': {
      const fyStartYear = ist.month >= 4 ? ist.year : ist.year - 1;
      const fyEndYear = fyStartYear + 1;
      const start = makeISTBoundary(fyStartYear, 4, 1, 0, 0, 0, 0);
      const end = makeISTBoundary(fyEndYear, 4, 1, 0, 0, 0, 0);
      const fyCode = `FY ${fyStartYear}-${String(fyEndYear).slice(-2)}`;
      return {
        start,
        end,
        startDate: `${fyStartYear}-04-01`,
        endDate: `${fyEndYear}-03-31`,
        preset: 'this_financial_year',
        label: fyCode
      };
    }

    case 'last_financial_year': {
      const fyStartYear = (ist.month >= 4 ? ist.year : ist.year - 1) - 1;
      const fyEndYear = fyStartYear + 1;
      const start = makeISTBoundary(fyStartYear, 4, 1, 0, 0, 0, 0);
      const end = makeISTBoundary(fyEndYear, 4, 1, 0, 0, 0, 0);
      const fyCode = `FY ${fyStartYear}-${String(fyEndYear).slice(-2)}`;
      return {
        start,
        end,
        startDate: `${fyStartYear}-04-01`,
        endDate: `${fyEndYear}-03-31`,
        preset: 'last_financial_year',
        label: fyCode
      };
    }

    case 'custom': {
      if (!startDate || !endDate) {
        throw new ReportsError('Both startDate and endDate are required for custom date range.', 'INVALID_DATE_RANGE', 400);
      }
      const sTrim = String(startDate).trim();
      const eTrim = String(endDate).trim();
      const sMatch = /^\d{4}-\d{2}-\d{2}$/.test(sTrim);
      const eMatch = /^\d{4}-\d{2}-\d{2}$/.test(eTrim);
      if (!sMatch || !eMatch) {
        throw new ReportsError('Dates must be formatted as YYYY-MM-DD.', 'INVALID_DATE_FORMAT', 400);
      }
      if (sTrim > eTrim) {
        throw new ReportsError('startDate cannot be after endDate.', 'INVALID_DATE_SEQUENCE', 400);
      }

      const [sY, sM, sD] = sTrim.split('-').map(Number);
      const start = makeISTBoundary(sY, sM, sD, 0, 0, 0, 0);
      const endDateParsed = new Date(Date.parse(`${eTrim}T00:00:00+05:30`) + 86400000);
      const endIst = getISTDateParts(endDateParsed);
      const end = makeISTBoundary(endIst.year, endIst.month, endIst.day, 0, 0, 0, 0);

      return {
        start,
        end,
        startDate: sTrim,
        endDate: eTrim,
        preset: 'custom',
        label: sTrim === eTrim ? sTrim : `${sTrim} to ${eTrim}`
      };
    }

    default:
      throw new ReportsError(`Unsupported date preset: ${preset}`, 'INVALID_PRESET', 400);
  }
}

/**
 * Validates brandId belongs to company.
 */
async function validateBrandBelongsToCompany(companyId, brandId) {
  if (!brandId) return null;
  const res = await pool.query(
    'SELECT id, name, code FROM brands WHERE id = $1 AND company_id = $2 AND is_active = TRUE;',
    [brandId, companyId]
  );
  if (res.rows.length === 0) {
    throw new ReportsError('Brand not found or does not belong to your company.', 'BRAND_NOT_FOUND', 404);
  }
  return res.rows[0];
}

// ============================================================================
// 1. DASHBOARD & GENERAL BUSINESS SUMMARY
// ============================================================================

async function getDashboardSummary(companyId, options = {}) {
  const { brandId, preset = 'today', datePreset, startDate, endDate } = options;
  const activePreset = datePreset || preset;

  let brandInfo = null;
  if (brandId) {
    const validatedBrand = await validateBrandBelongsToCompany(companyId, brandId);
    if (validatedBrand) {
      brandInfo = { id: validatedBrand.id, name: validatedBrand.name, code: validatedBrand.code };
    }
  }

  const selectedRange = resolveDateRange(activePreset, startDate, endDate);
  const todayRange = resolveDateRange('today');
  const yesterdayRange = resolveDateRange('yesterday');

  const todayStartMs = Date.parse(todayRange.start);
  const sameDayLastWeekStart = new Date(todayStartMs - (7 * 86400000));
  const sIst = getISTDateParts(sameDayLastWeekStart);
  const sdlwStart = makeISTBoundary(sIst.year, sIst.month, sIst.day, 0, 0, 0, 0);
  const sdlwEndNext = new Date(Date.parse(sdlwStart) + 86400000);
  const sdlwEndIst = getISTDateParts(sdlwEndNext);
  const sdlwEnd = makeISTBoundary(sdlwEndIst.year, sdlwEndIst.month, sdlwEndIst.day, 0, 0, 0, 0);

  const monthRange = resolveDateRange('this_month');
  const eligibleI = eligibleInvoicePredicate('i');
  const eligibleInv = eligibleInvoicePredicate('inv');

  /**
   * Authoritative sales & tax aggregate helper using identical invoice eligibility rules.
   */
  async function fetchSalesAggregates(start, end) {
    if (brandId) {
      const q = `
        SELECT
          COUNT(DISTINCT ii.invoice_id)::int as invoice_count,
          COALESCE(SUM(ii.quantity), 0)::int as items_sold,
          COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) as gross_sales,
          COALESCE(SUM(ii.discount_amount), 0.00)::numeric(14,2) as total_discounts,
          COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
          COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax,
          COALESCE(SUM(ii.cgst_amount), 0.00)::numeric(14,2) as cgst,
          COALESCE(SUM(ii.sgst_amount), 0.00)::numeric(14,2) as sgst,
          COALESCE(SUM(ii.igst_amount), 0.00)::numeric(14,2) as igst,
          COALESCE(SUM(ii.cess_amount), 0.00)::numeric(14,2) as cess,
          COALESCE(SUM(COALESCE(ii.rounding_residual, 0.00)), 0.00)::numeric(14,2) as rounding_adjustment,
          COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
        FROM invoice_items ii
        JOIN invoices i ON ii.invoice_id = i.id
        WHERE i.company_id = $1
          AND ii.brand_id = $2
          AND ${eligibleI}
          AND i.created_at >= $3
          AND i.created_at < $4;
      `;
      const res = await pool.query(q, [companyId, brandId, start, end]);
      const r = res.rows[0];
      const invCount = Number(r.invoice_count || 0);
      const netPaise = toPaise(r.net_sales);
      return {
        invoiceCount: invCount,
        invoiceCountLabel: 'Bills containing outlet',
        itemsSold: Number(r.items_sold || 0),
        grossSales: fromPaise(r.gross_sales),
        totalDiscounts: fromPaise(r.total_discounts),
        taxableAmount: fromPaise(r.taxable_amount),
        totalTax: fromPaise(r.total_tax),
        cgst: fromPaise(r.cgst),
        sgst: fromPaise(r.sgst),
        igst: fromPaise(r.igst),
        cess: fromPaise(r.cess),
        roundingAdjustment: fromPaise(r.rounding_adjustment),
        netSales: fromPaise(netPaise),
        totalSales: fromPaise(netPaise),
        averageInvoiceValue: computeAverageBillValue(netPaise, invCount)
      };
    }

    const q = `
      SELECT
        COUNT(i.id)::int as invoice_count,
        COALESCE((
          SELECT SUM(ii.quantity)::int
          FROM invoice_items ii
          JOIN invoices inv ON ii.invoice_id = inv.id
          WHERE inv.company_id = $1
            AND ${eligibleInv}
            AND inv.created_at >= $2
            AND inv.created_at < $3
        ), 0)::int as items_sold,
        COALESCE(SUM(i.subtotal_gross), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(i.total_discount_amount), 0.00)::numeric(14,2) as total_discounts,
        COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(i.total_cgst_amount + i.total_sgst_amount + i.total_igst_amount + i.total_cess_amount), 0.00)::numeric(14,2) as total_tax,
        COALESCE(SUM(i.total_cgst_amount), 0.00)::numeric(14,2) as cgst,
        COALESCE(SUM(i.total_sgst_amount), 0.00)::numeric(14,2) as sgst,
        COALESCE(SUM(i.total_igst_amount), 0.00)::numeric(14,2) as igst,
        COALESCE(SUM(i.total_cess_amount), 0.00)::numeric(14,2) as cess,
        COALESCE(SUM(i.rounding_adjustment), 0.00)::numeric(14,2) as rounding_adjustment,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales
      FROM invoices i
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3;
    `;
    const res = await pool.query(q, [companyId, start, end]);
    const r = res.rows[0];
    const invCount = Number(r.invoice_count || 0);
    const netPaise = toPaise(r.net_sales);
    return {
      invoiceCount: invCount,
      invoiceCountLabel: 'Total Bills',
      itemsSold: Number(r.items_sold || 0),
      grossSales: fromPaise(r.gross_sales),
      totalDiscounts: fromPaise(r.total_discounts),
      taxableAmount: fromPaise(r.taxable_amount),
      totalTax: fromPaise(r.total_tax),
      cgst: fromPaise(r.cgst),
      sgst: fromPaise(r.sgst),
      igst: fromPaise(r.igst),
      cess: fromPaise(r.cess),
      roundingAdjustment: fromPaise(r.rounding_adjustment),
      netSales: fromPaise(netPaise),
      totalSales: fromPaise(netPaise),
      averageInvoiceValue: computeAverageBillValue(netPaise, invCount)
    };
  }

  const [summarySales, todaySales, yesterdaySales, sdlwSales, mtdSales] = await Promise.all([
    fetchSalesAggregates(selectedRange.start, selectedRange.end),
    fetchSalesAggregates(todayRange.start, todayRange.end),
    fetchSalesAggregates(yesterdayRange.start, yesterdayRange.end),
    fetchSalesAggregates(sdlwStart, sdlwEnd),
    fetchSalesAggregates(monthRange.start, monthRange.end)
  ]);

  // Refunds for Selected Period (only for eligible non-voided, non-deleted invoices)
  let selectedRefundsRes;
  if (brandId) {
    const brandRefundsQuery = `
      SELECT
        COUNT(DISTINCT rv.id)::int as refund_count,
        COALESCE(SUM(
          ROUND((brand_lines.brand_line_total / NULLIF(i.grand_total, 0)) * rv.amount, 2)
        ), 0.00)::numeric(14,2) as total_refunds
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_line_total
        FROM invoice_items
        WHERE brand_id = $4
        GROUP BY invoice_id
      ) brand_lines ON i.id = brand_lines.invoice_id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3;
    `;
    selectedRefundsRes = await pool.query(brandRefundsQuery, [companyId, selectedRange.start, selectedRange.end, brandId]);
  } else {
    const refundsQuery = `
      SELECT
        COUNT(rv.id)::int as refund_count,
        COALESCE(SUM(rv.amount), 0.00)::numeric(14,2) as total_refunds
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3;
    `;
    selectedRefundsRes = await pool.query(refundsQuery, [companyId, selectedRange.start, selectedRange.end]);
  }
  const refundsPaise = toPaise(selectedRefundsRes.rows[0].total_refunds);
  const selectedRefunds = {
    count: Number(selectedRefundsRes.rows[0].refund_count || 0),
    amount: fromPaise(refundsPaise)
  };

  // Net sales after refunds added transparently while keeping summarySales.netSales consistent with billed invoices
  const billedSalesPaise = toPaise(summarySales.netSales);
  summarySales.refunds = selectedRefunds.amount;
  summarySales.netSalesAfterRefunds = fromPaise(billedSalesPaise - refundsPaise);

  // Payment Breakdown for SELECTED PERIOD (scoped to eligible invoices & brandId if set)
  let paymentsQuery;
  let paymentParams;
  if (brandId) {
    paymentsQuery = `
      SELECT
        p.payment_method,
        COUNT(DISTINCT p.id)::int as count,
        COALESCE(SUM(
          ROUND(p.amount * (
            SELECT COALESCE(SUM(ii.line_total), 0) / NULLIF(i.grand_total, 0)
            FROM invoice_items ii
            WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
          ), 2)
        ), 0.00)::numeric(14,2) as total
      FROM payments p
      JOIN invoices i ON p.invoice_id = i.id
      WHERE p.company_id = $1
        AND p.status = 'SUCCESS'
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
        AND EXISTS (
          SELECT 1 FROM invoice_items ii WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
        )
      GROUP BY p.payment_method;
    `;
    paymentParams = [companyId, selectedRange.start, selectedRange.end, brandId];
  } else {
    paymentsQuery = `
      SELECT
        p.payment_method,
        COUNT(*)::int as count,
        COALESCE(SUM(p.amount), 0.00)::numeric(14,2) as total
      FROM payments p
      JOIN invoices i ON p.invoice_id = i.id
      WHERE p.company_id = $1
        AND p.status = 'SUCCESS'
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY p.payment_method;
    `;
    paymentParams = [companyId, selectedRange.start, selectedRange.end];
  }

  // Outstanding balances (PARTIALLY_PAID) & paid invoices missing payment records in selected period
  let outstandingQuery;
  let unrecordedPaidQuery;
  if (brandId) {
    outstandingQuery = `
      SELECT
        COUNT(DISTINCT i.id)::int as outstanding_count,
        COALESCE(SUM(
          ROUND(
            GREATEST(i.grand_total - COALESCE(pay_sum.paid, 0.00), 0.00) *
            (brand_lines.brand_total / NULLIF(i.grand_total, 0)),
          2)
        ), 0.00)::numeric(14,2) as outstanding_amount
      FROM invoices i
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_total
        FROM invoice_items WHERE brand_id = $4 GROUP BY invoice_id
      ) brand_lines ON brand_lines.invoice_id = i.id
      LEFT JOIN (
        SELECT invoice_id, SUM(amount) as paid
        FROM payments WHERE status = 'SUCCESS' GROUP BY invoice_id
      ) pay_sum ON pay_sum.invoice_id = i.id
      WHERE i.company_id = $1
        AND i.payment_status = 'PARTIALLY_PAID'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND i.created_at >= $2
        AND i.created_at < $3;
    `;
    unrecordedPaidQuery = `
      SELECT
        COUNT(DISTINCT i.id)::int as missing_count,
        COALESCE(SUM(brand_lines.brand_total), 0.00)::numeric(14,2) as missing_amount
      FROM invoices i
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_total
        FROM invoice_items WHERE brand_id = $4 GROUP BY invoice_id
      ) brand_lines ON brand_lines.invoice_id = i.id
      WHERE i.company_id = $1
        AND i.payment_status = 'PAID'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND i.created_at >= $2
        AND i.created_at < $3
        AND NOT EXISTS (
          SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'SUCCESS'
        );
    `;
  } else {
    outstandingQuery = `
      SELECT
        COUNT(i.id)::int as outstanding_count,
        COALESCE(SUM(GREATEST(i.grand_total - COALESCE(pay_sum.paid, 0.00), 0.00)), 0.00)::numeric(14,2) as outstanding_amount
      FROM invoices i
      LEFT JOIN (
        SELECT invoice_id, SUM(amount) as paid
        FROM payments WHERE status = 'SUCCESS' GROUP BY invoice_id
      ) pay_sum ON pay_sum.invoice_id = i.id
      WHERE i.company_id = $1
        AND i.payment_status = 'PARTIALLY_PAID'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND i.created_at >= $2
        AND i.created_at < $3;
    `;
    unrecordedPaidQuery = `
      SELECT
        COUNT(i.id)::int as missing_count,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as missing_amount
      FROM invoices i
      WHERE i.company_id = $1
        AND i.payment_status = 'PAID'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND i.created_at >= $2
        AND i.created_at < $3
        AND NOT EXISTS (
          SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.status = 'SUCCESS'
        );
    `;
  }

  const [paymentsRes, outstandingRes, unrecordedRes] = await Promise.all([
    pool.query(paymentsQuery, paymentParams),
    pool.query(outstandingQuery, paymentParams),
    pool.query(unrecordedPaidQuery, paymentParams)
  ]);

  const paymentTotals = buildReconciledPaymentSummary({
    paymentRows: paymentsRes.rows,
    totalBilledPaise: billedSalesPaise,
    invoiceCount: summarySales.invoiceCount,
    outstandingPaise: toPaise(outstandingRes.rows[0].outstanding_amount),
    outstandingInvoiceCount: outstandingRes.rows[0].outstanding_count,
    refundsPaise,
    refundCount: selectedRefunds.count,
    unrecordedPaidCount: unrecordedRes.rows[0].missing_count,
    unrecordedPaidPaise: toPaise(unrecordedRes.rows[0].missing_amount)
  });

  // Pending Draft Invoices (not yet finalized)
  const pendingQuery = `
    SELECT
      COUNT(*)::int as pending_count,
      COALESCE(SUM(grand_total), 0.00)::numeric(14,2) as pending_amount
    FROM invoices
    WHERE company_id = $1
      AND payment_status = 'PENDING'
      AND is_active = TRUE
      AND (is_deleted IS FALSE OR is_deleted IS NULL);
  `;
  const pendingRes = await pool.query(pendingQuery, [companyId]);
  const pendingInvoices = {
    count: pendingRes.rows[0].pending_count,
    amount: fromPaise(pendingRes.rows[0].pending_amount)
  };

  // Deleted Invoices for Selected Period (Audit tracking)
  const deletedQuery = `
    SELECT
      COUNT(*)::int as deleted_count,
      COALESCE(SUM(grand_total), 0.00)::numeric(14,2) as deleted_amount
    FROM invoices
    WHERE company_id = $1
      AND is_deleted = TRUE
      AND created_at >= $2
      AND created_at < $3;
  `;
  const deletedRes = await pool.query(deletedQuery, [companyId, selectedRange.start, selectedRange.end]);
  const deletedInvoices = {
    count: deletedRes.rows[0].deleted_count,
    amount: fromPaise(deletedRes.rows[0].deleted_amount)
  };

  // Period comparisons helper (decimal-safe)
  function calculateChange(current, previous) {
    const currPaise = toPaise(current);
    const prevPaise = toPaise(previous);
    const diffPaise = currPaise - prevPaise;
    let pct = 0;
    if (prevPaise > 0n) {
      pct = Number((Number(diffPaise) / Number(prevPaise)) * 100);
      pct = Math.round(pct * 10) / 10;
    } else if (currPaise > 0n) {
      pct = 100.0;
    }
    return {
      currentValue: fromPaise(currPaise),
      previousValue: fromPaise(prevPaise),
      difference: fromPaise(diffPaise),
      percentageChange: pct
    };
  }

  const comparisons = {
    vsYesterday: {
      sales: calculateChange(todaySales.netSales, yesterdaySales.netSales),
      invoices: {
        currentValue: String(todaySales.invoiceCount),
        previousValue: String(yesterdaySales.invoiceCount),
        difference: String(todaySales.invoiceCount - yesterdaySales.invoiceCount),
        percentageChange: yesterdaySales.invoiceCount > 0
          ? Math.round(((todaySales.invoiceCount - yesterdaySales.invoiceCount) / yesterdaySales.invoiceCount) * 1000) / 10
          : (todaySales.invoiceCount > 0 ? 100.0 : 0)
      }
    },
    vsSameDayLastWeek: {
      sales: calculateChange(todaySales.netSales, sdlwSales.netSales),
      invoices: {
        currentValue: String(todaySales.invoiceCount),
        previousValue: String(sdlwSales.invoiceCount),
        difference: String(todaySales.invoiceCount - sdlwSales.invoiceCount),
        percentageChange: sdlwSales.invoiceCount > 0
          ? Math.round(((todaySales.invoiceCount - sdlwSales.invoiceCount) / sdlwSales.invoiceCount) * 1000) / 10
          : (todaySales.invoiceCount > 0 ? 100.0 : 0)
      }
    }
  };

  // Top-selling products for Selected Period (consistent eligibility + historical snapshot fallback)
  const topProductsQuery = `
    SELECT
      ii.product_id,
      MAX(COALESCE(NULLIF(TRIM(ii.sku_snapshot), ''), p.sku)) as sku,
      COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item') as name,
      COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet') as brand_name,
      SUM(ii.quantity)::int as total_quantity,
      SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
      SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount)::numeric(14,2) as total_tax,
      SUM(ii.line_total)::numeric(14,2) as total_revenue
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    LEFT JOIN products p ON ii.product_id = p.id
    LEFT JOIN brands b ON ii.brand_id = b.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY ii.product_id, COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item'), COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet')
    ORDER BY total_quantity DESC, total_revenue DESC
    LIMIT 10;
  `;
  const topParams = brandId
    ? [companyId, selectedRange.start, selectedRange.end, brandId]
    : [companyId, selectedRange.start, selectedRange.end];
  const topProductsRes = await pool.query(topProductsQuery, topParams);
  const topSellingProducts = normalizeProductRows(topProductsRes.rows);

  // Category-wise Sales Breakdown for Selected Period (LEFT JOIN to never drop deleted products)
  const categorySalesQuery = `
    SELECT
      c.id as category_id,
      COALESCE(c.name, 'Uncategorized') as category_name,
      COALESCE(MAX(b.name), MAX(ii.brand_name_snapshot), 'Outlet') as brand_name,
      MAX(b.code) as brand_code,
      COUNT(DISTINCT ii.invoice_id)::int as invoice_count,
      COALESCE(SUM(ii.quantity), 0)::int as items_sold,
      COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) as gross_sales,
      COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax,
      COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    LEFT JOIN products p ON ii.product_id = p.id
    LEFT JOIN categories c ON p.category_id = c.id
    LEFT JOIN brands b ON ii.brand_id = b.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY c.id, c.name
    ORDER BY net_sales DESC;
  `;
  const catRes = await pool.query(categorySalesQuery, topParams);
  const categorySales = catRes.rows.map(r => ({
    categoryId: r.category_id,
    categoryName: r.category_name,
    brandName: r.brand_name,
    brandCode: r.brand_code,
    invoiceCount: r.invoice_count,
    itemsSold: r.items_sold,
    grossSales: fromPaise(r.gross_sales),
    taxableAmount: fromPaise(r.taxable_amount),
    totalTax: fromPaise(r.total_tax),
    netSales: fromPaise(r.net_sales)
  }));

  // Statutory Tax Allocation Breakdown for Selected Period (consistent eligibility)
  const taxBreakdownQuery = `
    SELECT
      CONCAT(TRIM(TRAILING '.00' FROM ii.tax_rate_percentage::text), '% GST') as slab_name,
      ii.tax_rate_percentage::numeric(5,2) as tax_rate,
      COUNT(DISTINCT ii.invoice_id)::int as invoice_count,
      COALESCE(SUM(ii.quantity), 0)::int as items_sold,
      COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(ii.cgst_amount), 0.00)::numeric(14,2) as cgst,
      COALESCE(SUM(ii.sgst_amount), 0.00)::numeric(14,2) as sgst,
      COALESCE(SUM(ii.igst_amount), 0.00)::numeric(14,2) as igst,
      COALESCE(SUM(ii.cess_amount), 0.00)::numeric(14,2) as cess,
      COALESCE(SUM(COALESCE(ii.rounding_residual, 0.00)), 0.00)::numeric(14,2) as rounding_residual,
      COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax,
      COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY ii.tax_rate_percentage
    ORDER BY tax_rate ASC;
  `;
  const taxRes = await pool.query(taxBreakdownQuery, topParams);
  const taxBreakdown = taxRes.rows.map(r => ({
    slabName: `${Number(r.tax_rate)}% GST`,
    taxRate: fromPaise(r.tax_rate),
    invoiceCount: r.invoice_count,
    itemsSold: r.items_sold,
    taxableAmount: fromPaise(r.taxable_amount),
    cgst: fromPaise(r.cgst),
    sgst: fromPaise(r.sgst),
    igst: fromPaise(r.igst),
    cess: fromPaise(r.cess),
    roundingResidual: fromPaise(r.rounding_residual),
    totalTax: fromPaise(r.total_tax),
    netSales: fromPaise(r.net_sales)
  }));

  // Outlet / Brand-wise performance breakdown for SELECTED PERIOD (no longer hardcoded to Today!)
  const brandPerfQuery = `
    SELECT
      b.id as brand_id,
      b.name as brand_name,
      b.code as brand_code,
      COUNT(DISTINCT CASE WHEN i.id IS NOT NULL THEN ii.invoice_id END)::int as invoice_count,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.quantity ELSE 0 END), 0)::int as items_sold,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.gross_amount ELSE 0 END), 0.00)::numeric(14,2) as gross_sales,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.discount_amount ELSE 0 END), 0.00)::numeric(14,2) as discounts,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.taxable_value ELSE 0 END), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN (ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount) ELSE 0 END), 0.00)::numeric(14,2) as taxes,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.line_total ELSE 0 END), 0.00)::numeric(14,2) as net_sales
    FROM brands b
    LEFT JOIN invoice_items ii ON b.id = ii.brand_id
    LEFT JOIN invoices i ON ii.invoice_id = i.id
      AND i.company_id = $1
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    WHERE b.company_id = $1 AND b.is_active = TRUE
    GROUP BY b.id, b.name, b.code, b.display_order
    ORDER BY b.display_order ASC, net_sales DESC;
  `;
  const brandPerfRes = await pool.query(brandPerfQuery, [companyId, selectedRange.start, selectedRange.end]);
  const brandPerformance = brandPerfRes.rows.map(r => {
    const netPaise = toPaise(r.net_sales);
    return {
      brandId: r.brand_id,
      brandName: r.brand_name,
      brandCode: r.brand_code,
      invoiceCount: r.invoice_count,
      itemsSold: r.items_sold,
      grossSales: fromPaise(r.gross_sales),
      discounts: fromPaise(r.discounts),
      taxableAmount: fromPaise(r.taxable_amount),
      taxes: fromPaise(r.taxes),
      netSales: fromPaise(netPaise),
      percentageShare: computePercentageShare(netPaise, billedSalesPaise)
    };
  });

  // Order Type Breakdown (Dine-in vs Parcel/Takeaway vs Other) for SELECTED PERIOD
  // Strictly avoids row-multiplication when brandId is filtered by summing ii.line_total directly.
  const orderTypeQuery = brandId
    ? `
      SELECT
        COALESCE(i.order_type, 'PARCEL') as order_type,
        COUNT(DISTINCT i.id)::int as invoice_count,
        COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales,
        COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax
      FROM invoices i
      JOIN invoice_items ii ON i.id = ii.invoice_id AND ii.brand_id = $4
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY i.order_type;
    `
    : `
      SELECT
        COALESCE(i.order_type, 'PARCEL') as order_type,
        COUNT(i.id)::int as invoice_count,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales,
        COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(i.total_cgst_amount + i.total_sgst_amount + i.total_igst_amount + i.total_cess_amount), 0.00)::numeric(14,2) as total_tax
      FROM invoices i
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY i.order_type;
    `;
  const orderTypeRes = await pool.query(orderTypeQuery, topParams);
  const orderTypeBreakdown = normalizeOrderTypeChannels(orderTypeRes.rows);

  // Inventory Alerts & Valuation
  const invSummaryQuery = `
    SELECT
      COALESCE(SUM(sb.quantity_on_hand * sb.average_cost), 0.00)::numeric(14,2) as total_valuation,
      COUNT(DISTINCT CASE WHEN sb.quantity_on_hand <= ii.reorder_level AND sb.quantity_on_hand > 0 THEN ii.id END)::int as low_stock_count,
      COUNT(DISTINCT CASE WHEN sb.quantity_on_hand <= 0 THEN ii.id END)::int as out_of_stock_count
    FROM inventory_items ii
    LEFT JOIN stock_balances sb ON ii.id = sb.inventory_item_id
    WHERE ii.company_id = $1 AND ii.is_active = TRUE;
  `;
  const invSummaryRes = await pool.query(invSummaryQuery, [companyId]);
  const invRow = invSummaryRes.rows[0];

  // Wastage Summary (Today's loss)
  const wastageQuery = `
    SELECT
      COUNT(DISTINCT sa.id)::int as adjustment_count,
      COALESCE(SUM(sai.quantity), 0)::numeric(14,4) as total_wasted_qty,
      COALESCE(SUM(sai.quantity * sai.unit_cost), 0.00)::numeric(14,2) as total_wastage_loss
    FROM stock_adjustments sa
    JOIN stock_adjustment_items sai ON sa.id = sai.adjustment_id
    WHERE sa.company_id = $1
      AND sa.reason IN ('WASTAGE', 'EXPIRY', 'DAMAGE')
      AND sa.created_at >= $2
      AND sa.created_at < $3;
  `;
  const wastageRes = await pool.query(wastageQuery, [companyId, todayRange.start, todayRange.end]);
  const wastageRow = wastageRes.rows[0];

  // Recent Invoices (excluding VOIDED and deleted)
  const recentInvoicesQuery = `
    SELECT
      id,
      invoice_number,
      financial_year,
      cashier_name_snapshot as cashier_name,
      grand_total,
      payment_status,
      created_at
    FROM invoices
    WHERE company_id = $1
      AND payment_status != 'VOIDED'
      AND (is_deleted IS FALSE OR is_deleted IS NULL)
    ORDER BY created_at DESC
    LIMIT 5;
  `;
  const recentInvoicesRes = await pool.query(recentInvoicesQuery, [companyId]);
  const recentInvoices = recentInvoicesRes.rows.map(r => ({
    id: r.id,
    invoiceNumber: r.invoice_number,
    financialYear: r.financial_year,
    cashierName: r.cashier_name,
    grandTotal: fromPaise(r.grand_total),
    paymentStatus: r.payment_status,
    createdAt: r.created_at
  }));

  // Hourly trend for Today (00 to 23 hours)
  const hourlyTrendQuery = `
    SELECT
      EXTRACT(HOUR FROM (i.created_at AT TIME ZONE 'Asia/Kolkata'))::int as hour,
      COUNT(DISTINCT i.id)::int as invoice_count,
      ${brandId
        ? 'COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as sales'
        : 'COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as sales'}
    FROM invoices i
    ${brandId ? 'JOIN invoice_items ii ON i.id = ii.invoice_id AND ii.brand_id = $4' : ''}
    WHERE i.company_id = $1
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY hour
    ORDER BY hour ASC;
  `;
  const hourlyParams = brandId
    ? [companyId, todayRange.start, todayRange.end, brandId]
    : [companyId, todayRange.start, todayRange.end];
  const hourlyRes = await pool.query(hourlyTrendQuery, hourlyParams);
  const hourlySalesMap = new Map();
  for (const r of hourlyRes.rows) {
    hourlySalesMap.set(r.hour, {
      invoiceCount: r.invoice_count,
      sales: fromPaise(r.sales)
    });
  }
  const hourlySales = [];
  for (let h = 0; h < 24; h++) {
    const data = hourlySalesMap.get(h) || { invoiceCount: 0, sales: '0.00' };
    hourlySales.push({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00`,
      invoiceCount: data.invoiceCount,
      sales: data.sales
    });
  }

  return {
    period: selectedRange,
    summary: summarySales,
    todaySummary: todaySales,
    brand: brandInfo,
    comparisons,
    mtdSummary: mtdSales,
    payments: paymentTotals,
    refunds: selectedRefunds,
    pendingInvoices,
    deletedInvoices,
    hourlySales,
    brandPerformance,
    orderTypeBreakdown,
    topSellingProducts,
    categorySales,
    taxBreakdown,
    inventory: {
      valuation: fromPaise(invRow.total_valuation),
      lowStockCount: invRow.low_stock_count,
      outOfStockCount: invRow.out_of_stock_count
    },
    wastage: {
      adjustmentCount: wastageRow.adjustment_count,
      wastedQuantity: Number(wastageRow.total_wasted_qty).toFixed(4),
      lossAmount: fromPaise(wastageRow.total_wastage_loss)
    },
    recentInvoices,
    meta: {
      disclaimer: STATUTORY_DISCLAIMER
    }
  };
}

// ============================================================================
// 2. SALES REPORTS (Daily, Weekly, Monthly, Financial Year, Hourly)
// ============================================================================

/**
 * 2.1 Daily Sales Report
 * Aggregates sales day-by-day across the requested date range.
 */
async function getDailySalesReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = brandId
    ? `
      SELECT
        TO_CHAR(i.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') as report_date,
        COUNT(DISTINCT i.id)::int as invoice_count,
        COALESCE(SUM(ii.quantity), 0)::int as items_sold,
        COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(ii.discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(ii.cgst_amount), 0.00)::numeric(14,2) as cgst,
        COALESCE(SUM(ii.sgst_amount), 0.00)::numeric(14,2) as sgst,
        COALESCE(SUM(ii.igst_amount), 0.00)::numeric(14,2) as igst,
        COALESCE(SUM(ii.cess_amount), 0.00)::numeric(14,2) as cess,
        COALESCE(SUM(COALESCE(ii.rounding_residual, 0.00)), 0.00)::numeric(14,2) as rounding,
        COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE i.company_id = $1
        AND ii.brand_id = $4
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY report_date
      ORDER BY report_date ASC;
    `
    : `
      SELECT
        TO_CHAR(i.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') as report_date,
        COUNT(i.id)::int as invoice_count,
        COALESCE(SUM(COALESCE(item_counts.items_sold, 0)), 0)::int as items_sold,
        COALESCE(SUM(i.subtotal_gross), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(i.total_discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(i.total_cgst_amount), 0.00)::numeric(14,2) as cgst,
        COALESCE(SUM(i.total_sgst_amount), 0.00)::numeric(14,2) as sgst,
        COALESCE(SUM(i.total_igst_amount), 0.00)::numeric(14,2) as igst,
        COALESCE(SUM(i.total_cess_amount), 0.00)::numeric(14,2) as cess,
        COALESCE(SUM(i.rounding_adjustment), 0.00)::numeric(14,2) as rounding,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales
      FROM invoices i
      LEFT JOIN (
        SELECT invoice_id, SUM(quantity)::int as items_sold
        FROM invoice_items
        GROUP BY invoice_id
      ) item_counts ON item_counts.invoice_id = i.id
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY report_date
      ORDER BY report_date ASC;
    `;

  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];
  const res = await pool.query(query, params);

  const refundQuery = brandId
    ? `
      SELECT
        TO_CHAR(rv.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') as report_date,
        COUNT(DISTINCT rv.id)::int as refund_count,
        COALESCE(SUM(
          ROUND((brand_lines.brand_line_total / NULLIF(i.grand_total, 0)) * rv.amount, 2)
        ), 0.00)::numeric(14,2) as refund_amount
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_line_total
        FROM invoice_items
        WHERE brand_id = $4
        GROUP BY invoice_id
      ) brand_lines ON i.id = brand_lines.invoice_id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3
      GROUP BY report_date
      ORDER BY report_date ASC;
    `
    : `
      SELECT
        TO_CHAR(rv.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') as report_date,
        COUNT(rv.id)::int as refund_count,
        COALESCE(SUM(rv.amount), 0.00)::numeric(14,2) as refund_amount
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3
      GROUP BY report_date
      ORDER BY report_date ASC;
    `;

  const refundRes = await pool.query(refundQuery, params);
  const refundMap = new Map();
  for (const r of refundRes.rows) {
    refundMap.set(r.report_date, {
      count: parseInt(r.refund_count, 10) || 0,
      amountPaise: toPaise(r.refund_amount)
    });
  }

  const dateSet = new Set([
    ...res.rows.map(r => r.report_date),
    ...refundRes.rows.map(r => r.report_date)
  ]);
  const sortedDates = Array.from(dateSet).sort();
  const invoiceMap = new Map();
  for (const r of res.rows) {
    invoiceMap.set(r.report_date, r);
  }

  let totalGrossPaise = 0n;
  let totalDiscountsPaise = 0n;
  let totalTaxablePaise = 0n;
  let totalCgstPaise = 0n;
  let totalSgstPaise = 0n;
  let totalIgstPaise = 0n;
  let totalCessPaise = 0n;
  let totalTaxPaise = 0n;
  let totalInvoicedPaise = 0n;
  let totalRefundsPaise = 0n;
  let totalNetPaise = 0n;
  let totalInvoices = 0;
  let totalItemsSold = 0;

  const days = sortedDates.map(reportDate => {
    const inv = invoiceMap.get(reportDate) || {};
    const ref = refundMap.get(reportDate) || { count: 0, amountPaise: 0n };

    const invCount = inv.invoice_count ? parseInt(inv.invoice_count, 10) : 0;
    const itemsSold = inv.items_sold ? parseInt(inv.items_sold, 10) : 0;
    const invGross = toPaise(inv.gross_sales);
    const disc = toPaise(inv.discounts);
    const taxVal = toPaise(inv.taxable_amount);
    const cgst = toPaise(inv.cgst);
    const sgst = toPaise(inv.sgst);
    const igst = toPaise(inv.igst);
    const cess = toPaise(inv.cess);
    const taxes = cgst + sgst + igst + cess;
    const rounding = toPaise(inv.rounding);
    const invGrandTotal = toPaise(inv.net_sales);
    const dayRefund = ref.amountPaise;
    const dayNet = invGrandTotal - dayRefund;

    totalGrossPaise += invGross;
    totalDiscountsPaise += disc;
    totalTaxablePaise += taxVal;
    totalCgstPaise += cgst;
    totalSgstPaise += sgst;
    totalIgstPaise += igst;
    totalCessPaise += cess;
    totalTaxPaise += taxes;
    totalInvoicedPaise += invGrandTotal;
    totalRefundsPaise += dayRefund;
    totalNetPaise += dayNet;
    totalInvoices += invCount;
    totalItemsSold += itemsSold;

    return {
      date: reportDate,
      invoiceCount: invCount,
      itemsSold,
      grossSales: fromPaise(invGross),
      discounts: fromPaise(disc),
      taxableAmount: fromPaise(taxVal),
      cgst: fromPaise(cgst),
      sgst: fromPaise(sgst),
      igst: fromPaise(igst),
      cess: fromPaise(cess),
      totalTax: fromPaise(taxes),
      rounding: fromPaise(rounding),
      invoicedSales: fromPaise(invGrandTotal),
      refunds: fromPaise(dayRefund),
      totalRefunds: fromPaise(dayRefund),
      netSales: fromPaise(dayNet),
      averageInvoiceValue: computeAverageBillValue(dayNet, invCount)
    };
  });

  return {
    period: range,
    summary: {
      totalInvoices,
      itemsSold: totalItemsSold,
      grossSales: fromPaise(totalGrossPaise),
      discounts: fromPaise(totalDiscountsPaise),
      taxableAmount: fromPaise(totalTaxablePaise),
      cgst: fromPaise(totalCgstPaise),
      sgst: fromPaise(totalSgstPaise),
      igst: fromPaise(totalIgstPaise),
      cess: fromPaise(totalCessPaise),
      totalTax: fromPaise(totalTaxPaise),
      invoicedSales: fromPaise(totalInvoicedPaise),
      refunds: fromPaise(totalRefundsPaise),
      totalRefunds: fromPaise(totalRefundsPaise),
      netSales: fromPaise(totalNetPaise),
      averageInvoiceValue: computeAverageBillValue(totalNetPaise, totalInvoices)
    },
    days,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 2.2 Weekly Sales Report
 */
async function getWeeklySalesReport(companyId, options = {}) {
  const { preset = 'this_financial_year', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = brandId
    ? `
      SELECT
        TO_CHAR(DATE_TRUNC('week', i.created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') as week_start,
        COUNT(DISTINCT i.id)::int as invoice_count,
        COALESCE(SUM(ii.quantity), 0)::int as items_sold,
        COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(ii.discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax,
        COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE i.company_id = $1
        AND ii.brand_id = $4
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY week_start
      ORDER BY week_start ASC;
    `
    : `
      SELECT
        TO_CHAR(DATE_TRUNC('week', i.created_at AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM-DD') as week_start,
        COUNT(i.id)::int as invoice_count,
        COALESCE(SUM(COALESCE(item_counts.items_sold, 0)), 0)::int as items_sold,
        COALESCE(SUM(i.subtotal_gross), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(i.total_discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(i.total_cgst_amount + i.total_sgst_amount + i.total_igst_amount + i.total_cess_amount), 0.00)::numeric(14,2) as total_tax,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales
      FROM invoices i
      LEFT JOIN (
        SELECT invoice_id, SUM(quantity)::int as items_sold
        FROM invoice_items
        GROUP BY invoice_id
      ) item_counts ON item_counts.invoice_id = i.id
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY week_start
      ORDER BY week_start ASC;
    `;

  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];
  const res = await pool.query(query, params);

  let totalInvoices = 0;
  let totalItems = 0;
  let totalNetPaise = 0n;
  let totalTaxPaise = 0n;
  let totalTaxablePaise = 0n;

  const weeks = res.rows.map(r => {
    const netP = toPaise(r.net_sales);
    const taxP = toPaise(r.total_tax);
    const taxabP = toPaise(r.taxable_amount);
    totalInvoices += Number(r.invoice_count || 0);
    totalItems += Number(r.items_sold || 0);
    totalNetPaise += netP;
    totalTaxPaise += taxP;
    totalTaxablePaise += taxabP;

    return {
      weekStart: r.week_start,
      invoiceCount: r.invoice_count,
      itemsSold: r.items_sold,
      grossSales: fromPaise(r.gross_sales),
      discounts: fromPaise(r.discounts),
      taxableAmount: fromPaise(taxabP),
      totalTax: fromPaise(taxP),
      netSales: fromPaise(netP),
      averageInvoiceValue: computeAverageBillValue(netP, r.invoice_count)
    };
  });

  return {
    period: range,
    summary: {
      totalInvoices,
      itemsSold: totalItems,
      taxableAmount: fromPaise(totalTaxablePaise),
      totalTax: fromPaise(totalTaxPaise),
      netSales: fromPaise(totalNetPaise),
      averageInvoiceValue: computeAverageBillValue(totalNetPaise, totalInvoices)
    },
    weeks,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 2.3 Monthly Sales Report
 */
async function getMonthlySalesReport(companyId, options = {}) {
  const { preset = 'this_financial_year', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = brandId
    ? `
      SELECT
        TO_CHAR(i.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') as month,
        COUNT(DISTINCT i.id)::int as invoice_count,
        COALESCE(SUM(ii.quantity), 0)::int as items_sold,
        COALESCE(SUM(ii.gross_amount), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(ii.discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(ii.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount), 0.00)::numeric(14,2) as total_tax,
        COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      WHERE i.company_id = $1
        AND ii.brand_id = $4
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY month
      ORDER BY month ASC;
    `
    : `
      SELECT
        TO_CHAR(i.created_at AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM') as month,
        COUNT(i.id)::int as invoice_count,
        COALESCE(SUM(COALESCE(item_counts.items_sold, 0)), 0)::int as items_sold,
        COALESCE(SUM(i.subtotal_gross), 0.00)::numeric(14,2) as gross_sales,
        COALESCE(SUM(i.total_discount_amount), 0.00)::numeric(14,2) as discounts,
        COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
        COALESCE(SUM(i.total_cgst_amount + i.total_sgst_amount + i.total_igst_amount + i.total_cess_amount), 0.00)::numeric(14,2) as total_tax,
        COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales
      FROM invoices i
      LEFT JOIN (
        SELECT invoice_id, SUM(quantity)::int as items_sold
        FROM invoice_items
        GROUP BY invoice_id
      ) item_counts ON item_counts.invoice_id = i.id
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY month
      ORDER BY month ASC;
    `;

  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];
  const res = await pool.query(query, params);

  let totalInvoices = 0;
  let totalItems = 0;
  let totalNetPaise = 0n;
  let totalTaxPaise = 0n;
  let totalTaxablePaise = 0n;

  const months = res.rows.map(r => {
    const netP = toPaise(r.net_sales);
    const taxP = toPaise(r.total_tax);
    const taxabP = toPaise(r.taxable_amount);
    totalInvoices += Number(r.invoice_count || 0);
    totalItems += Number(r.items_sold || 0);
    totalNetPaise += netP;
    totalTaxPaise += taxP;
    totalTaxablePaise += taxabP;

    return {
      month: r.month,
      invoiceCount: r.invoice_count,
      itemsSold: r.items_sold,
      grossSales: fromPaise(r.gross_sales),
      discounts: fromPaise(r.discounts),
      taxableAmount: fromPaise(taxabP),
      totalTax: fromPaise(taxP),
      netSales: fromPaise(netP),
      averageInvoiceValue: computeAverageBillValue(netP, r.invoice_count)
    };
  });

  return {
    period: range,
    summary: {
      totalInvoices,
      itemsSold: totalItems,
      taxableAmount: fromPaise(totalTaxablePaise),
      totalTax: fromPaise(totalTaxPaise),
      netSales: fromPaise(totalNetPaise),
      averageInvoiceValue: computeAverageBillValue(totalNetPaise, totalInvoices)
    },
    months,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 2.4 Financial Year / Yearly Sales Report
 */
async function getFinancialYearSalesReport(companyId, options = {}) {
  const { financialYear, preset, startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);

  let sDate;
  let eDate;
  if (startDate && endDate) {
    sDate = startDate;
    eDate = endDate;
  } else if (financialYear && /^\d{4}-\d{2,4}$/.test(financialYear.trim())) {
    const startYear = parseInt(financialYear.trim().slice(0, 4), 10);
    const endYear = startYear + 1;
    sDate = `${startYear}-04-01`;
    eDate = `${endYear}-03-31`;
  } else if (financialYear && /^\d{4}$/.test(financialYear.trim())) {
    const yr = parseInt(financialYear.trim(), 10);
    sDate = `${yr}-01-01`;
    eDate = `${yr}-12-31`;
  } else {
    const range = resolveDateRange(preset || 'this_financial_year');
    sDate = range.startDate;
    eDate = range.endDate;
  }

  return getMonthlySalesReport(companyId, {
    preset: 'custom',
    startDate: sDate,
    endDate: eDate,
    brandId
  });
}

/**
 * 2.5 Hourly Sales Report
 */
async function getHourlySalesReport(companyId, options = {}) {
  const { preset = 'today', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = `
    SELECT
      EXTRACT(HOUR FROM (i.created_at AT TIME ZONE 'Asia/Kolkata'))::int as hour,
      COUNT(DISTINCT i.id)::int as invoice_count,
      ${brandId
        ? 'COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as net_sales'
        : 'COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales'}
    FROM invoices i
    ${brandId ? 'JOIN invoice_items ii ON i.id = ii.invoice_id AND ii.brand_id = $4' : ''}
    WHERE i.company_id = $1
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY hour
    ORDER BY hour ASC;
  `;
  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];
  const res = await pool.query(query, params);

  const hourlyMap = new Map();
  for (const r of res.rows) {
    hourlyMap.set(r.hour, {
      invoiceCount: r.invoice_count,
      netSalesPaise: toPaise(r.net_sales)
    });
  }

  const hours = [];
  for (let h = 0; h < 24; h++) {
    const item = hourlyMap.get(h) || { invoiceCount: 0, netSalesPaise: 0n };
    hours.push({
      hour: h,
      label: `${String(h).padStart(2, '0')}:00 - ${String(h + 1).padStart(2, '0')}:00`,
      invoiceCount: item.invoiceCount,
      netSales: fromPaise(item.netSalesPaise),
      averageTicket: computeAverageBillValue(item.netSalesPaise, item.invoiceCount)
    });
  }

  return { period: range, hours, meta: { disclaimer: STATUTORY_DISCLAIMER } };
}

// ============================================================================
// 3. SEGREGATED REPORTS (Brand, Product, Category, Cashier)
// ============================================================================

/**
 * 3.1 Brand-Wise / Outlet-Wise Sales Report
 */
async function getBrandWiseSalesReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate } = options;
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = `
    SELECT
      b.id as brand_id,
      b.name as brand_name,
      b.code as brand_code,
      COUNT(DISTINCT CASE WHEN i.id IS NOT NULL THEN ii.invoice_id END)::int as invoice_count,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.quantity ELSE 0 END), 0)::int as total_quantity,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.gross_amount ELSE 0 END), 0.00)::numeric(14,2) as gross_sales,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.discount_amount ELSE 0 END), 0.00)::numeric(14,2) as discounts,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.taxable_value ELSE 0 END), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.cgst_amount ELSE 0 END), 0.00)::numeric(14,2) as cgst,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.sgst_amount ELSE 0 END), 0.00)::numeric(14,2) as sgst,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.igst_amount ELSE 0 END), 0.00)::numeric(14,2) as igst,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.cess_amount ELSE 0 END), 0.00)::numeric(14,2) as cess,
      COALESCE(SUM(CASE WHEN i.id IS NOT NULL THEN ii.line_total ELSE 0 END), 0.00)::numeric(14,2) as net_sales
    FROM brands b
    LEFT JOIN invoice_items ii ON b.id = ii.brand_id
    LEFT JOIN invoices i ON ii.invoice_id = i.id
      AND i.company_id = $1
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    WHERE b.company_id = $1 AND b.is_active = TRUE
    GROUP BY b.id, b.name, b.code, b.display_order
    ORDER BY b.display_order ASC, net_sales DESC;
  `;

  const res = await pool.query(query, [companyId, range.start, range.end]);

  const totalCompanyNetPaise = sumPaise(res.rows.map(r => r.net_sales));
  const totalTaxablePaise = sumPaise(res.rows.map(r => r.taxable_amount));
  const totalTaxPaise = sumPaise(res.rows.map(r => toPaise(r.cgst) + toPaise(r.sgst) + toPaise(r.igst) + toPaise(r.cess)));

  const brands = res.rows.map(r => {
    const netPaise = toPaise(r.net_sales);
    const taxesPaise = toPaise(r.cgst) + toPaise(r.sgst) + toPaise(r.igst) + toPaise(r.cess);
    return {
      brandId: r.brand_id,
      brandName: r.brand_name,
      brandCode: r.brand_code,
      invoiceCount: r.invoice_count,
      totalQuantity: r.total_quantity,
      grossSales: fromPaise(r.gross_sales),
      discounts: fromPaise(r.discounts),
      taxableAmount: fromPaise(r.taxable_amount),
      cgst: fromPaise(r.cgst),
      sgst: fromPaise(r.sgst),
      igst: fromPaise(r.igst),
      cess: fromPaise(r.cess),
      totalTax: fromPaise(taxesPaise),
      netSales: fromPaise(netPaise),
      percentageShare: computePercentageShare(netPaise, totalCompanyNetPaise)
    };
  });

  return {
    period: range,
    totalCompanySales: fromPaise(totalCompanyNetPaise),
    summary: {
      taxableAmount: fromPaise(totalTaxablePaise),
      totalTax: fromPaise(totalTaxPaise),
      netSales: fromPaise(totalCompanyNetPaise)
    },
    brands,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 3.2 Product-Wise Sales Report (Using historical snapshots)
 */
async function getProductWiseSalesReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId, page = 1, limit = 50 } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
  const offset = (pageNum - 1) * limitNum;

  const baseParams = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];

  const countAndSummaryQuery = `
    SELECT
      COUNT(*)::int as total_count,
      COALESCE(SUM(grouped.quantity_sold), 0)::int as total_quantity,
      COALESCE(SUM(grouped.taxable_amount), 0.00)::numeric(14,2) as total_taxable,
      COALESCE(SUM(grouped.total_tax), 0.00)::numeric(14,2) as total_tax,
      COALESCE(SUM(grouped.total_sales), 0.00)::numeric(14,2) as total_sales
    FROM (
      SELECT
        ii.product_id,
        COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item') as product_name,
        COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet') as brand_name,
        SUM(ii.quantity)::int as quantity_sold,
        SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
        SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount)::numeric(14,2) as total_tax,
        SUM(ii.line_total)::numeric(14,2) as total_sales
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      LEFT JOIN products p ON ii.product_id = p.id
      LEFT JOIN brands b ON ii.brand_id = b.id
      WHERE i.company_id = $1
        ${brandId ? 'AND ii.brand_id = $4' : ''}
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY ii.product_id, COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item'), COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet')
    ) grouped;
  `;
  const countRes = await pool.query(countAndSummaryQuery, baseParams);
  const countRow = countRes.rows[0];
  const totalCount = Number(countRow.total_count || 0);

  const query = `
    SELECT
      ii.product_id,
      MAX(COALESCE(NULLIF(TRIM(ii.sku_snapshot), ''), p.sku)) as sku,
      COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item') as product_name,
      COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet') as brand_name,
      MAX(COALESCE(ii.hsn_sac_code_snapshot, p.hsn_sac_code)) as hsn_sac_code,
      BOOL_OR(COALESCE(ii.is_kitchen_item_snapshot, p.is_kitchen_item, FALSE)) as is_kitchen_item,
      SUM(ii.quantity)::int as quantity_sold,
      SUM(ii.gross_amount)::numeric(14,2) as gross_sales,
      SUM(ii.discount_amount)::numeric(14,2) as discounts,
      SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
      SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount)::numeric(14,2) as total_tax,
      SUM(ii.line_total)::numeric(14,2) as total_sales
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    LEFT JOIN products p ON ii.product_id = p.id
    LEFT JOIN brands b ON ii.brand_id = b.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY ii.product_id, COALESCE(NULLIF(TRIM(ii.item_name_snapshot), ''), p.name, 'Unnamed Item'), COALESCE(NULLIF(TRIM(ii.brand_name_snapshot), ''), b.name, 'Outlet')
    ORDER BY quantity_sold DESC, total_sales DESC
    LIMIT $${brandId ? 5 : 4} OFFSET $${brandId ? 6 : 5};
  `;
  const params = brandId
    ? [companyId, range.start, range.end, brandId, limitNum, offset]
    : [companyId, range.start, range.end, limitNum, offset];
  const res = await pool.query(query, params);

  const products = normalizeProductRows(res.rows);

  return {
    period: range,
    summary: {
      totalProducts: totalCount,
      totalQuantity: Number(countRow.total_quantity || 0),
      taxableAmount: fromPaise(countRow.total_taxable),
      totalTax: fromPaise(countRow.total_tax),
      totalSales: fromPaise(countRow.total_sales)
    },
    pagination: {
      page: pageNum,
      limit: limitNum,
      totalCount,
      totalPages: Math.ceil(totalCount / limitNum)
    },
    products,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 3.3 Category-Wise Sales Report
 */
async function getCategoryWiseSalesReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = `
    SELECT
      c.id as category_id,
      COALESCE(c.name, 'Uncategorized') as category_name,
      COUNT(DISTINCT ii.product_id)::int as distinct_products,
      SUM(ii.quantity)::int as total_quantity,
      SUM(ii.gross_amount)::numeric(14,2) as gross_sales,
      SUM(ii.discount_amount)::numeric(14,2) as discounts,
      SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
      SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount)::numeric(14,2) as total_tax,
      SUM(ii.line_total)::numeric(14,2) as total_sales
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    LEFT JOIN products p ON ii.product_id = p.id
    LEFT JOIN categories c ON p.category_id = c.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY c.id, c.name
    ORDER BY total_sales DESC;
  `;
  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];
  const res = await pool.query(query, params);

  const categories = res.rows.map(r => ({
    categoryId: r.category_id,
    categoryName: r.category_name,
    distinctProducts: r.distinct_products,
    totalQuantity: r.total_quantity,
    grossSales: fromPaise(r.gross_sales),
    discounts: fromPaise(r.discounts),
    taxableAmount: fromPaise(r.taxable_amount),
    totalTax: fromPaise(r.total_tax),
    totalSales: fromPaise(r.total_sales)
  }));

  return { period: range, categories, meta: { disclaimer: STATUTORY_DISCLAIMER } };
}

/**
 * 3.4 Cashier-Wise Sales Report
 */
async function getCashierWiseSalesReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate } = options;
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const query = `
    SELECT
      i.cashier_id,
      COALESCE(NULLIF(TRIM(i.cashier_name_snapshot), ''), u.full_name, 'Staff') as cashier_name,
      COUNT(i.id)::int as invoice_count,
      COALESCE(SUM(i.subtotal_gross), 0.00)::numeric(14,2) as gross_sales,
      COALESCE(SUM(i.total_discount_amount), 0.00)::numeric(14,2) as discounts,
      COALESCE(SUM(i.total_taxable_amount), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(i.grand_total), 0.00)::numeric(14,2) as net_sales
    FROM invoices i
    LEFT JOIN users u ON i.cashier_id = u.id
    WHERE i.company_id = $1
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY i.cashier_id, COALESCE(NULLIF(TRIM(i.cashier_name_snapshot), ''), u.full_name, 'Staff')
    ORDER BY net_sales DESC;
  `;

  const res = await pool.query(query, [companyId, range.start, range.end]);

  const cashiers = res.rows.map(r => {
    const netPaise = toPaise(r.net_sales);
    return {
      cashierId: r.cashier_id,
      cashierName: r.cashier_name,
      invoiceCount: r.invoice_count,
      grossSales: fromPaise(r.gross_sales),
      discounts: fromPaise(r.discounts),
      taxableAmount: fromPaise(r.taxable_amount),
      netSales: fromPaise(netPaise),
      averageInvoiceValue: computeAverageBillValue(netPaise, r.invoice_count)
    };
  });

  return { period: range, cashiers, meta: { disclaimer: STATUTORY_DISCLAIMER } };
}

// ============================================================================
// 4. FINANCIAL & TAX REPORTS (GST Summary, Payments, Refunds)
// ============================================================================

/**
 * 4.1 Tax Summary Report
 * Operational GST summary breaking down taxable sales, CGST, SGST, IGST, Cess,
 * and Credit Note adjustments under Section 34 of the CGST Act.
 */
async function getTaxSummaryReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleI = eligibleInvoicePredicate('i');

  const params = brandId ? [companyId, range.start, range.end, brandId] : [companyId, range.start, range.end];

  // 1. Outward Invoices grouped by tax_rate_percentage
  const outwardQuery = `
    SELECT
      ii.tax_rate_percentage,
      COALESCE(SUM(ii.quantity), 0)::int as items_sold,
      SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
      SUM(ii.cgst_amount)::numeric(14,2) as cgst,
      SUM(ii.sgst_amount)::numeric(14,2) as sgst,
      SUM(ii.igst_amount)::numeric(14,2) as igst,
      SUM(ii.cess_amount)::numeric(14,2) as cess,
      SUM(COALESCE(ii.rounding_residual, 0.00))::numeric(14,2) as rounding_residual,
      SUM(ii.cgst_amount + ii.sgst_amount + ii.igst_amount + ii.cess_amount)::numeric(14,2) as total_tax,
      SUM(ii.line_total)::numeric(14,2) as grand_total
    FROM invoice_items ii
    JOIN invoices i ON ii.invoice_id = i.id
    WHERE i.company_id = $1
      ${brandId ? 'AND ii.brand_id = $4' : ''}
      AND ${eligibleI}
      AND i.created_at >= $2
      AND i.created_at < $3
    GROUP BY ii.tax_rate_percentage
    ORDER BY ii.tax_rate_percentage ASC;
  `;
  const outwardRes = await pool.query(outwardQuery, params);

  // 2. Credit Note adjustments grouped by tax_rate_percentage
  const creditNoteQuery = `
    SELECT
      cni.tax_rate_percentage,
      COALESCE(SUM(cni.taxable_value), 0.00)::numeric(14,2) as taxable_amount,
      COALESCE(SUM(cni.cgst_amount), 0.00)::numeric(14,2) as cgst,
      COALESCE(SUM(cni.sgst_amount), 0.00)::numeric(14,2) as sgst,
      COALESCE(SUM(cni.igst_amount), 0.00)::numeric(14,2) as igst,
      COALESCE(SUM(cni.cess_amount), 0.00)::numeric(14,2) as cess,
      COALESCE(SUM(cni.cgst_amount + cni.sgst_amount + cni.igst_amount + cni.cess_amount), 0.00)::numeric(14,2) as total_tax,
      COALESCE(SUM(cni.line_total), 0.00)::numeric(14,2) as grand_total
    FROM gst_credit_note_items cni
    JOIN gst_credit_notes cn ON cni.credit_note_id = cn.id
    JOIN invoices i ON cn.invoice_id = i.id
    WHERE cn.company_id = $1
      ${brandId ? 'AND cni.brand_id = $4' : ''}
      AND cn.status = 'ISSUED'
      AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
      AND cn.created_at >= $2
      AND cn.created_at < $3
    GROUP BY cni.tax_rate_percentage
    ORDER BY cni.tax_rate_percentage ASC;
  `;
  const creditNoteRes = await pool.query(creditNoteQuery, params);

  // 3. State-wise Place of Supply summary for Outward
  const posQuery = brandId
    ? `
      SELECT
        i.place_of_supply_state as state_code,
        COALESCE(sc.state_name, 'Unknown') as state_name,
        i.is_interstate,
        COUNT(DISTINCT i.id)::int as invoice_count,
        SUM(ii.taxable_value)::numeric(14,2) as taxable_amount,
        SUM(ii.cgst_amount)::numeric(14,2) as cgst,
        SUM(ii.sgst_amount)::numeric(14,2) as sgst,
        SUM(ii.igst_amount)::numeric(14,2) as igst,
        SUM(ii.cess_amount)::numeric(14,2) as cess,
        SUM(ii.line_total)::numeric(14,2) as grand_total
      FROM invoices i
      JOIN invoice_items ii ON i.id = ii.invoice_id AND ii.brand_id = $4
      LEFT JOIN statutory_gst_state_codes sc ON i.place_of_supply_state = sc.state_code
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY i.place_of_supply_state, sc.state_name, i.is_interstate
      ORDER BY grand_total DESC;
    `
    : `
      SELECT
        i.place_of_supply_state as state_code,
        COALESCE(sc.state_name, 'Unknown') as state_name,
        i.is_interstate,
        COUNT(i.id)::int as invoice_count,
        SUM(i.total_taxable_amount)::numeric(14,2) as taxable_amount,
        SUM(i.total_cgst_amount)::numeric(14,2) as cgst,
        SUM(i.total_sgst_amount)::numeric(14,2) as sgst,
        SUM(i.total_igst_amount)::numeric(14,2) as igst,
        SUM(i.total_cess_amount)::numeric(14,2) as cess,
        SUM(i.grand_total)::numeric(14,2) as grand_total
      FROM invoices i
      LEFT JOIN statutory_gst_state_codes sc ON i.place_of_supply_state = sc.state_code
      WHERE i.company_id = $1
        AND ${eligibleI}
        AND i.created_at >= $2
        AND i.created_at < $3
      GROUP BY i.place_of_supply_state, sc.state_name, i.is_interstate
      ORDER BY grand_total DESC;
    `;
  const posRes = await pool.query(posQuery, params);

  // 4. State-wise Place of Supply summary for Credit Notes
  const posCnQuery = `
    SELECT
      cn.place_of_supply_state as state_code,
      COALESCE(sc.state_name, 'Unknown') as state_name,
      cn.is_interstate,
      COUNT(cn.id)::int as credit_note_count,
      SUM(cn.total_taxable_amount)::numeric(14,2) as taxable_amount,
      SUM(cn.total_cgst_amount)::numeric(14,2) as cgst,
      SUM(cn.total_sgst_amount)::numeric(14,2) as sgst,
      SUM(cn.total_igst_amount)::numeric(14,2) as igst,
      SUM(cn.total_cess_amount)::numeric(14,2) as cess,
      SUM(cn.grand_total)::numeric(14,2) as grand_total
    FROM gst_credit_notes cn
    JOIN invoices i ON cn.invoice_id = i.id
    LEFT JOIN statutory_gst_state_codes sc ON cn.place_of_supply_state = sc.state_code
    WHERE cn.company_id = $1
      AND cn.status = 'ISSUED'
      AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
      AND cn.created_at >= $2
      AND cn.created_at < $3
    GROUP BY cn.place_of_supply_state, sc.state_name, cn.is_interstate;
  `;
  const posCnRes = await pool.query(posCnQuery, [companyId, range.start, range.end]);
  const posCnMap = new Map();
  posCnRes.rows.forEach(r => {
    posCnMap.set(`${r.state_code}:${r.is_interstate}`, r);
  });

  // 5. Independently traceable Credit Notes list
  const creditNotesListRes = await pool.query(
    `SELECT
       cn.id,
       cn.credit_note_number,
       cn.financial_year,
       cn.issue_date,
       cn.original_invoice_number,
       cn.original_invoice_date,
       cn.refund_voucher_id,
       cn.reason,
       cn.reason_code,
       cn.is_interstate,
       cn.total_taxable_amount,
       cn.total_cgst_amount,
       cn.total_sgst_amount,
       cn.total_igst_amount,
       cn.total_cess_amount,
       cn.grand_total,
       cn.created_at
     FROM gst_credit_notes cn
     JOIN invoices i ON cn.invoice_id = i.id
     WHERE cn.company_id = $1
       AND cn.status = 'ISSUED'
       AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
       AND cn.created_at >= $2
       AND cn.created_at < $3
     ORDER BY cn.created_at DESC`,
    [companyId, range.start, range.end]
  );

  const creditNoteSlabMap = new Map();
  for (const r of creditNoteRes.rows) {
    creditNoteSlabMap.set(fromPaise(r.tax_rate_percentage), r);
  }

  const outwardSlabMap = new Map();
  for (const r of outwardRes.rows) {
    outwardSlabMap.set(fromPaise(r.tax_rate_percentage), r);
  }

  const allRates = Array.from(new Set([
    ...Array.from(outwardSlabMap.keys()),
    ...Array.from(creditNoteSlabMap.keys())
  ])).sort((a, b) => Number(a) - Number(b));

  let totalOutwardTaxable = 0n;
  let totalOutwardCgst = 0n;
  let totalOutwardSgst = 0n;
  let totalOutwardIgst = 0n;
  let totalOutwardCess = 0n;
  let totalOutwardTax = 0n;
  let totalOutwardGrand = 0n;

  let totalCreditTaxable = 0n;
  let totalCreditCgst = 0n;
  let totalCreditSgst = 0n;
  let totalCreditIgst = 0n;
  let totalCreditCess = 0n;
  let totalCreditTax = 0n;
  let totalCreditGrand = 0n;

  let totalNetTaxable = 0n;
  let totalNetCgst = 0n;
  let totalNetSgst = 0n;
  let totalNetIgst = 0n;
  let totalNetCess = 0n;
  let totalNetTax = 0n;
  let totalNetGrand = 0n;

  const rateSlabs = allRates.map(rateStr => {
    const outRow = outwardSlabMap.get(rateStr) || {};
    const cnRow = creditNoteSlabMap.get(rateStr) || {};

    const outTaxable = toPaise(outRow.taxable_amount);
    const outCg = toPaise(outRow.cgst);
    const outSg = toPaise(outRow.sgst);
    const outIg = toPaise(outRow.igst);
    const outCs = toPaise(outRow.cess);
    const outTt = toPaise(outRow.total_tax);
    const outGrand = toPaise(outRow.grand_total);

    const cnTaxable = toPaise(cnRow.taxable_amount);
    const cnCg = toPaise(cnRow.cgst);
    const cnSg = toPaise(cnRow.sgst);
    const cnIg = toPaise(cnRow.igst);
    const cnCs = toPaise(cnRow.cess);
    const cnTt = toPaise(cnRow.total_tax);
    const cnGrand = toPaise(cnRow.grand_total);

    const netTaxable = outTaxable - cnTaxable;
    const netCg = outCg - cnCg;
    const netSg = outSg - cnSg;
    const netIg = outIg - cnIg;
    const netCs = outCs - cnCs;
    const netTt = outTt - cnTt;
    const netGrand = outGrand - cnGrand;

    totalOutwardTaxable += outTaxable;
    totalOutwardCgst += outCg;
    totalOutwardSgst += outSg;
    totalOutwardIgst += outIg;
    totalOutwardCess += outCs;
    totalOutwardTax += outTt;
    totalOutwardGrand += outGrand;

    totalCreditTaxable += cnTaxable;
    totalCreditCgst += cnCg;
    totalCreditSgst += cnSg;
    totalCreditIgst += cnIg;
    totalCreditCess += cnCs;
    totalCreditTax += cnTt;
    totalCreditGrand += cnGrand;

    totalNetTaxable += netTaxable;
    totalNetCgst += netCg;
    totalNetSgst += netSg;
    totalNetIgst += netIg;
    totalNetCess += netCs;
    totalNetTax += netTt;
    totalNetGrand += netGrand;

    return {
      taxRatePercentage: rateStr,
      slabName: `${Number(rateStr)}% GST`,
      itemsSold: Number(outRow.items_sold || 0),
      outwardTaxableAmount: fromPaise(outTaxable),
      outwardCgst: fromPaise(outCg),
      outwardSgst: fromPaise(outSg),
      outwardIgst: fromPaise(outIg),
      outwardCess: fromPaise(outCs),
      outwardTotalTax: fromPaise(outTt),
      outwardGrandTotal: fromPaise(outGrand),
      creditNoteTaxableAmount: fromPaise(cnTaxable),
      creditNoteCgst: fromPaise(cnCg),
      creditNoteSgst: fromPaise(cnSg),
      creditNoteIgst: fromPaise(cnIg),
      creditNoteCess: fromPaise(cnCs),
      creditNoteTotalTax: fromPaise(cnTt),
      creditNoteGrandTotal: fromPaise(cnGrand),
      taxableAmount: fromPaise(netTaxable),
      cgst: fromPaise(netCg),
      sgst: fromPaise(netSg),
      igst: fromPaise(netIg),
      cess: fromPaise(netCs),
      totalTax: fromPaise(netTt),
      grandTotal: fromPaise(netGrand),
      netTaxableAmount: fromPaise(netTaxable),
      netCgst: fromPaise(netCg),
      netSgst: fromPaise(netSg),
      netIgst: fromPaise(netIg),
      netCess: fromPaise(netCs),
      netTotalTax: fromPaise(netTt),
      netGrandTotal: fromPaise(netGrand)
    };
  });

  const stateBreakdown = posRes.rows.map(r => {
    const key = `${r.state_code}:${r.is_interstate}`;
    const cnPos = posCnMap.get(key) || {};

    const outTaxable = toPaise(r.taxable_amount);
    const outCg = toPaise(r.cgst);
    const outSg = toPaise(r.sgst);
    const outIg = toPaise(r.igst);
    const outCs = toPaise(r.cess);
    const outGrand = toPaise(r.grand_total);

    const cnTaxable = toPaise(cnPos.taxable_amount);
    const cnCg = toPaise(cnPos.cgst);
    const cnSg = toPaise(cnPos.sgst);
    const cnIg = toPaise(cnPos.igst);
    const cnCs = toPaise(cnPos.cess);
    const cnGrand = toPaise(cnPos.grand_total);

    return {
      stateCode: r.state_code,
      stateName: r.state_name,
      isInterstate: r.is_interstate,
      invoiceCount: r.invoice_count,
      creditNoteCount: Number(cnPos.credit_note_count || 0),
      outwardTaxableAmount: fromPaise(outTaxable),
      outwardCgst: fromPaise(outCg),
      outwardSgst: fromPaise(outSg),
      outwardIgst: fromPaise(outIg),
      outwardCess: fromPaise(outCs),
      outwardGrandTotal: fromPaise(outGrand),
      creditNoteTaxableAmount: fromPaise(cnTaxable),
      creditNoteCgst: fromPaise(cnCg),
      creditNoteSgst: fromPaise(cnSg),
      creditNoteIgst: fromPaise(cnIg),
      creditNoteCess: fromPaise(cnCs),
      creditNoteGrandTotal: fromPaise(cnGrand),
      taxableAmount: fromPaise(outTaxable - cnTaxable),
      cgst: fromPaise(outCg - cnCg),
      sgst: fromPaise(outSg - cnSg),
      igst: fromPaise(outIg - cnIg),
      cess: fromPaise(outCs - cnCs),
      grandTotal: fromPaise(outGrand - cnGrand),
      netTaxableAmount: fromPaise(outTaxable - cnTaxable),
      netGrandTotal: fromPaise(outGrand - cnGrand)
    };
  });

  return {
    period: range,
    summary: {
      outwardTaxableAmount: fromPaise(totalOutwardTaxable),
      outwardCgst: fromPaise(totalOutwardCgst),
      outwardSgst: fromPaise(totalOutwardSgst),
      outwardIgst: fromPaise(totalOutwardIgst),
      outwardCess: fromPaise(totalOutwardCess),
      outwardTaxAmount: fromPaise(totalOutwardTax),
      outwardGrandTotal: fromPaise(totalOutwardGrand),
      creditNoteTaxableAmount: fromPaise(totalCreditTaxable),
      creditNoteCgst: fromPaise(totalCreditCgst),
      creditNoteSgst: fromPaise(totalCreditSgst),
      creditNoteIgst: fromPaise(totalCreditIgst),
      creditNoteCess: fromPaise(totalCreditCess),
      creditNoteTaxAmount: fromPaise(totalCreditTax),
      creditNoteGrandTotal: fromPaise(totalCreditGrand),
      netTaxableAmount: fromPaise(totalNetTaxable),
      netCgst: fromPaise(totalNetCgst),
      netSgst: fromPaise(totalNetSgst),
      netIgst: fromPaise(totalNetIgst),
      netCess: fromPaise(totalNetCess),
      netTaxAmount: fromPaise(totalNetTax),
      netGrandTotal: fromPaise(totalNetGrand),
      totalTaxableAmount: fromPaise(totalNetTaxable),
      totalCgst: fromPaise(totalNetCgst),
      totalSgst: fromPaise(totalNetSgst),
      totalIgst: fromPaise(totalNetIgst),
      totalCess: fromPaise(totalNetCess),
      totalTaxAmount: fromPaise(totalNetTax),
      totalSalesIncludingGst: fromPaise(totalNetGrand)
    },
    rateSlabs,
    placeOfSupplyBreakdown: stateBreakdown,
    creditNotes: creditNotesListRes.rows,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 4.2 Payment-Method Report (Supports brand segregation and consolidated multi-brand reporting)
 */
async function getPaymentMethodReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);
  const eligibleInv = eligibleInvoicePredicate('inv');

  let query;
  let params;

  if (brandId) {
    query = `
      SELECT
        p.payment_method,
        COUNT(DISTINCT p.id)::int as transaction_count,
        COALESCE(SUM(
          ROUND(p.amount * (
            SELECT COALESCE(SUM(ii.line_total), 0) / NULLIF(inv.grand_total, 0)
            FROM invoice_items ii
            WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
          ), 2)
        ), 0.00)::numeric(14,2) as total_collected,
        COALESCE(SUM(
          ROUND(p.tendered_amount * (
            SELECT COALESCE(SUM(ii.line_total), 0) / NULLIF(inv.grand_total, 0)
            FROM invoice_items ii
            WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
          ), 2)
        ), 0.00)::numeric(14,2) as total_tendered,
        COALESCE(SUM(
          ROUND(p.change_returned * (
            SELECT COALESCE(SUM(ii.line_total), 0) / NULLIF(inv.grand_total, 0)
            FROM invoice_items ii
            WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
          ), 2)
        ), 0.00)::numeric(14,2) as total_change_returned
      FROM payments p
      JOIN invoices inv ON p.invoice_id = inv.id
      WHERE p.company_id = $1
        AND p.status = 'SUCCESS'
        AND ${eligibleInv}
        AND p.created_at >= $2
        AND p.created_at < $3
        AND EXISTS (
          SELECT 1 FROM invoice_items ii WHERE ii.invoice_id = p.invoice_id AND ii.brand_id = $4
        )
      GROUP BY p.payment_method
      ORDER BY total_collected DESC;
    `;
    params = [companyId, range.start, range.end, brandId];
  } else {
    query = `
      SELECT
        p.payment_method,
        COUNT(p.id)::int as transaction_count,
        COALESCE(SUM(p.amount), 0.00)::numeric(14,2) as total_collected,
        COALESCE(SUM(p.tendered_amount), 0.00)::numeric(14,2) as total_tendered,
        COALESCE(SUM(p.change_returned), 0.00)::numeric(14,2) as total_change_returned
      FROM payments p
      JOIN invoices inv ON p.invoice_id = inv.id
      WHERE p.company_id = $1
        AND p.status = 'SUCCESS'
        AND ${eligibleInv}
        AND p.created_at >= $2
        AND p.created_at < $3
      GROUP BY p.payment_method
      ORDER BY total_collected DESC;
    `;
    params = [companyId, range.start, range.end];
  }

  // Also fetch refunds & outstanding balances in same range for full reconciliation
  const refundsQ = brandId
    ? `
      SELECT
        COUNT(DISTINCT rv.id)::int as refund_count,
        COALESCE(SUM(ROUND((bl.brand_total / NULLIF(inv.grand_total, 0)) * rv.amount, 2)), 0.00)::numeric(14,2) as refund_amount
      FROM refund_vouchers rv
      JOIN invoices inv ON rv.invoice_id = inv.id
      JOIN (SELECT invoice_id, SUM(line_total) as brand_total FROM invoice_items WHERE brand_id = $4 GROUP BY invoice_id) bl ON bl.invoice_id = inv.id
      WHERE rv.company_id = $1 AND rv.status = 'COMPLETED'
        AND inv.payment_status != 'VOIDED' AND (inv.is_deleted IS FALSE OR inv.is_deleted IS NULL)
        AND rv.created_at >= $2 AND rv.created_at < $3;
    `
    : `
      SELECT
        COUNT(rv.id)::int as refund_count,
        COALESCE(SUM(rv.amount), 0.00)::numeric(14,2) as refund_amount
      FROM refund_vouchers rv
      JOIN invoices inv ON rv.invoice_id = inv.id
      WHERE rv.company_id = $1 AND rv.status = 'COMPLETED'
        AND inv.payment_status != 'VOIDED' AND (inv.is_deleted IS FALSE OR inv.is_deleted IS NULL)
        AND rv.created_at >= $2 AND rv.created_at < $3;
    `;

  const outstandingQ = brandId
    ? `
      SELECT
        COUNT(DISTINCT inv.id)::int as outstanding_count,
        COALESCE(SUM(ROUND(GREATEST(inv.grand_total - COALESCE(ps.paid, 0.00), 0.00) * (bl.brand_total / NULLIF(inv.grand_total, 0)), 2)), 0.00)::numeric(14,2) as outstanding_amount
      FROM invoices inv
      JOIN (SELECT invoice_id, SUM(line_total) as brand_total FROM invoice_items WHERE brand_id = $4 GROUP BY invoice_id) bl ON bl.invoice_id = inv.id
      LEFT JOIN (SELECT invoice_id, SUM(amount) as paid FROM payments WHERE status = 'SUCCESS' GROUP BY invoice_id) ps ON ps.invoice_id = inv.id
      WHERE inv.company_id = $1 AND inv.payment_status = 'PARTIALLY_PAID'
        AND (inv.is_deleted IS FALSE OR inv.is_deleted IS NULL)
        AND inv.created_at >= $2 AND inv.created_at < $3;
    `
    : `
      SELECT
        COUNT(inv.id)::int as outstanding_count,
        COALESCE(SUM(GREATEST(inv.grand_total - COALESCE(ps.paid, 0.00), 0.00)), 0.00)::numeric(14,2) as outstanding_amount
      FROM invoices inv
      LEFT JOIN (SELECT invoice_id, SUM(amount) as paid FROM payments WHERE status = 'SUCCESS' GROUP BY invoice_id) ps ON ps.invoice_id = inv.id
      WHERE inv.company_id = $1 AND inv.payment_status = 'PARTIALLY_PAID'
        AND (inv.is_deleted IS FALSE OR inv.is_deleted IS NULL)
        AND inv.created_at >= $2 AND inv.created_at < $3;
    `;

  const billedCountQ = brandId
    ? `
      SELECT COUNT(DISTINCT inv.id)::int as billed_count, COALESCE(SUM(ii.line_total), 0.00)::numeric(14,2) as billed_total
      FROM invoices inv
      JOIN invoice_items ii ON inv.id = ii.invoice_id AND ii.brand_id = $4
      WHERE inv.company_id = $1 AND ${eligibleInv} AND inv.created_at >= $2 AND inv.created_at < $3;
    `
    : `
      SELECT COUNT(inv.id)::int as billed_count, COALESCE(SUM(inv.grand_total), 0.00)::numeric(14,2) as billed_total
      FROM invoices inv
      WHERE inv.company_id = $1 AND ${eligibleInv} AND inv.created_at >= $2 AND inv.created_at < $3;
    `;

  const [res, refRes, outRes, billedRes] = await Promise.all([
    pool.query(query, params),
    pool.query(refundsQ, params),
    pool.query(outstandingQ, params),
    pool.query(billedCountQ, params)
  ]);

  const grandCollectedPaise = sumPaise(res.rows.map(r => r.total_collected));
  let grandTxCount = 0;
  for (const r of res.rows) {
    grandTxCount += r.transaction_count;
  }

  const methods = res.rows.map(r => {
    const collPaise = toPaise(r.total_collected);
    return {
      paymentMethod: r.payment_method,
      transactionCount: r.transaction_count,
      totalCollected: fromPaise(collPaise),
      totalTendered: fromPaise(r.total_tendered),
      totalChangeReturned: fromPaise(r.total_change_returned),
      percentageShare: computePercentageShare(collPaise, grandCollectedPaise)
    };
  });

  // Brand-level distribution for multi-brand consolidation
  const brandQuery = `
    SELECT
      b.id as brand_id,
      b.name as brand_name,
      b.code as brand_code,
      COALESCE(SUM(CASE WHEN inv.id IS NOT NULL THEN ii.line_total ELSE 0 END), 0.00)::numeric(14,2) as total_sales
    FROM brands b
    LEFT JOIN invoice_items ii ON ii.brand_id = b.id
    LEFT JOIN invoices inv ON ii.invoice_id = inv.id
      AND inv.company_id = $1
      AND ${eligibleInv}
      AND inv.created_at >= $2
      AND inv.created_at < $3
    WHERE b.company_id = $1 AND b.is_active = TRUE
    GROUP BY b.id, b.name, b.code, b.display_order
    ORDER BY b.display_order ASC, total_sales DESC;
  `;
  const brandRes = await pool.query(brandQuery, [companyId, range.start, range.end]);

  const allBrandsSalesPaise = sumPaise(brandRes.rows.map(br => br.total_sales));

  const brands = brandRes.rows.map(br => {
    const salesPaise = toPaise(br.total_sales);
    return {
      brandId: br.brand_id,
      brandName: br.brand_name,
      brandCode: br.brand_code,
      totalSales: fromPaise(salesPaise),
      sharePercentage: computePercentageShare(salesPaise, allBrandsSalesPaise)
    };
  });

  const refundsPaise = toPaise(refRes.rows[0].refund_amount);
  const outstandingPaise = toPaise(outRes.rows[0].outstanding_amount);
  const billedCount = Number(billedRes.rows[0].billed_count || 0);
  const billedTotalPaise = toPaise(billedRes.rows[0].billed_total);
  const paymentDataAvailable = !(billedCount > 0 && billedTotalPaise > 0n && grandTxCount === 0 && outstandingPaise === 0n);

  return {
    period: range,
    brandId: brandId || null,
    summary: {
      totalTransactions: grandTxCount,
      totalCollected: fromPaise(grandCollectedPaise),
      refundsAmount: fromPaise(refundsPaise),
      refundCount: Number(refRes.rows[0].refund_count || 0),
      netCollected: fromPaise(grandCollectedPaise - refundsPaise),
      outstandingAmount: fromPaise(outstandingPaise),
      outstandingInvoiceCount: Number(outRes.rows[0].outstanding_count || 0),
      paymentDataAvailable,
      paymentDataStatus: paymentDataAvailable ? 'AVAILABLE' : 'MISSING_RECORDS'
    },
    methods,
    brands,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 4.2b Cashier Shift Reconciliation Report
 */
async function getCashierReconciliationReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, cashierId } = options;
  const range = resolveDateRange(preset, startDate, endDate);

  const conditions = ['cs.company_id = $1', 'cs.opened_at >= $2', 'cs.opened_at < $3'];
  const params = [companyId, range.start, range.end];
  let idx = 4;

  if (cashierId) {
    conditions.push(`cs.cashier_id = $${idx++}`);
    params.push(cashierId);
  }

  const query = `
    SELECT
      cs.id, cs.company_id, cs.cashier_id,
      u.full_name as cashier_name, u.username as cashier_username,
      cs.opened_at, cs.closed_at, cs.opening_float,
      cs.expected_cash, cs.actual_cash, cs.variance,
      cs.status, cs.notes, cs.created_at
    FROM cashier_shifts cs
    JOIN users u ON cs.cashier_id = u.id
    WHERE ${conditions.join(' AND ')}
    ORDER BY cs.opened_at DESC;
  `;

  const res = await pool.query(query, params);

  let totalOpeningFloatPaise = 0n;
  let totalExpectedCashPaise = 0n;
  let totalActualCashPaise = 0n;
  let totalVariancePaise = 0n;
  let closedShiftsCount = 0;
  let openShiftsCount = 0;

  for (const row of res.rows) {
    totalOpeningFloatPaise += toPaise(row.opening_float);
    if (row.status === 'CLOSED') {
      closedShiftsCount++;
      totalExpectedCashPaise += toPaise(row.expected_cash);
      totalActualCashPaise += toPaise(row.actual_cash);
      totalVariancePaise += toPaise(row.variance);
    } else {
      openShiftsCount++;
    }
  }

  return {
    period: range,
    summary: {
      totalShifts: res.rows.length,
      closedShiftsCount,
      openShiftsCount,
      totalOpeningFloat: fromPaise(totalOpeningFloatPaise),
      totalExpectedCash: fromPaise(totalExpectedCashPaise),
      totalActualCash: fromPaise(totalActualCashPaise),
      totalVariance: fromPaise(totalVariancePaise),
      overallStatus: totalVariancePaise === 0n ? 'BALANCED' : totalVariancePaise > 0n ? 'OVERAGE' : 'SHORTAGE'
    },
    shifts: res.rows,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

/**
 * 4.3 Refund Report
 */
async function getRefundReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate, brandId, page = 1, limit = 50 } = options;
  if (brandId) await validateBrandBelongsToCompany(companyId, brandId);
  const range = resolveDateRange(preset, startDate, endDate);

  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
  const offset = (pageNum - 1) * limitNum;

  let totalCount = 0;
  let totalAmount = '0.00';

  if (brandId) {
    const aggQuery = `
      SELECT
        COUNT(DISTINCT rv.id)::int as total_refunds,
        COALESCE(SUM(
          ROUND((brand_lines.brand_line_total / NULLIF(i.grand_total, 0)) * rv.amount, 2)
        ), 0.00)::numeric(14,2) as total_refund_amount
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_line_total
        FROM invoice_items
        WHERE brand_id = $4
        GROUP BY invoice_id
      ) brand_lines ON i.id = brand_lines.invoice_id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3;
    `;
    const aggRes = await pool.query(aggQuery, [companyId, range.start, range.end, brandId]);
    totalCount = aggRes.rows[0].total_refunds;
    totalAmount = fromPaise(aggRes.rows[0].total_refund_amount);
  } else {
    const aggQuery = `
      SELECT
        COUNT(rv.id)::int as total_refunds,
        COALESCE(SUM(rv.amount), 0.00)::numeric(14,2) as total_refund_amount
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3;
    `;
    const aggRes = await pool.query(aggQuery, [companyId, range.start, range.end]);
    totalCount = aggRes.rows[0].total_refunds;
    totalAmount = fromPaise(aggRes.rows[0].total_refund_amount);
  }

  let refunds = [];
  if (brandId) {
    const listQuery = `
      SELECT
        rv.id,
        rv.invoice_id,
        i.invoice_number,
        ROUND((brand_lines.brand_line_total / NULLIF(i.grand_total, 0)) * rv.amount, 2)::numeric(14,2) as brand_refund_amount,
        rv.amount as full_voucher_amount,
        rv.reason,
        rv.created_at,
        u.full_name as processed_by
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      JOIN (
        SELECT invoice_id, SUM(line_total) as brand_line_total
        FROM invoice_items
        WHERE brand_id = $4
        GROUP BY invoice_id
      ) brand_lines ON i.id = brand_lines.invoice_id
      LEFT JOIN users u ON rv.created_by = u.id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3
      ORDER BY rv.created_at DESC
      LIMIT $5 OFFSET $6;
    `;
    const listRes = await pool.query(listQuery, [companyId, range.start, range.end, brandId, limitNum, offset]);
    refunds = listRes.rows.map(r => ({
      id: r.id,
      invoiceId: r.invoice_id,
      invoiceNumber: r.invoice_number,
      amount: fromPaise(r.brand_refund_amount),
      fullVoucherAmount: fromPaise(r.full_voucher_amount),
      reason: r.reason,
      processedBy: r.processed_by || 'Unknown',
      createdAt: r.created_at
    }));
  } else {
    const listQuery = `
      SELECT
        rv.id,
        rv.invoice_id,
        i.invoice_number,
        rv.amount,
        rv.reason,
        rv.created_at,
        u.full_name as processed_by
      FROM refund_vouchers rv
      JOIN invoices i ON rv.invoice_id = i.id
      LEFT JOIN users u ON rv.created_by = u.id
      WHERE rv.company_id = $1
        AND rv.status = 'COMPLETED'
        AND i.payment_status != 'VOIDED'
        AND (i.is_deleted IS FALSE OR i.is_deleted IS NULL)
        AND rv.created_at >= $2
        AND rv.created_at < $3
      ORDER BY rv.created_at DESC
      LIMIT $4 OFFSET $5;
    `;
    const listRes = await pool.query(listQuery, [companyId, range.start, range.end, limitNum, offset]);
    refunds = listRes.rows.map(r => ({
      id: r.id,
      invoiceId: r.invoice_id,
      invoiceNumber: r.invoice_number,
      amount: fromPaise(r.amount),
      reason: r.reason,
      processedBy: r.processed_by || 'Unknown',
      createdAt: r.created_at
    }));
  }

  return {
    period: range,
    summary: {
      totalRefunds: totalCount,
      totalRefundAmount: totalAmount
    },
    pagination: {
      page: pageNum,
      limit: limitNum,
      totalCount,
      totalPages: Math.ceil(totalCount / limitNum)
    },
    refunds,
    meta: { disclaimer: STATUTORY_DISCLAIMER }
  };
}

// ============================================================================
// 5. INVENTORY & WASTAGE BUSINESS REPORTS
// ============================================================================

async function getInventoryReport(companyId) {
  const query = `
    SELECT
      ii.id as item_id,
      ii.sku,
      ii.name,
      ii.item_type,
      ic.name as category_name,
      uom.code as uom_code,
      ii.reorder_level,
      ii.minimum_stock,
      COALESCE(sb.quantity_on_hand, 0)::numeric(14,4) as quantity_on_hand,
      COALESCE(sb.reserved_quantity, 0)::numeric(14,4) as quantity_allocated,
      (COALESCE(sb.quantity_on_hand, 0) - COALESCE(sb.reserved_quantity, 0))::numeric(14,4) as quantity_available,
      COALESCE(sb.average_cost, ii.current_cost)::numeric(12,4) as average_cost,
      (COALESCE(sb.quantity_on_hand, 0) * COALESCE(sb.average_cost, ii.current_cost))::numeric(14,2) as item_valuation
    FROM inventory_items ii
    LEFT JOIN inventory_categories ic ON ii.category_id = ic.id
    LEFT JOIN units_of_measurement uom ON ii.uom_id = uom.id
    LEFT JOIN stock_balances sb ON ii.id = sb.inventory_item_id
    WHERE ii.company_id = $1 AND ii.is_active = TRUE
    ORDER BY item_valuation DESC;
  `;
  const res = await pool.query(query, [companyId]);

  let totalValuationPaise = 0n;
  let lowStockCount = 0;
  let outOfStockCount = 0;

  const items = res.rows.map(r => {
    const qOnHand = Number(r.quantity_on_hand);
    const reorder = Number(r.reorder_level);
    const valPaise = toPaise(r.item_valuation);

    totalValuationPaise += valPaise;
    if (qOnHand <= 0) {
      outOfStockCount++;
    } else if (qOnHand <= reorder) {
      lowStockCount++;
    }

    return {
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      itemType: r.item_type,
      categoryName: r.category_name || 'General',
      uomCode: r.uom_code || 'pcs',
      quantityOnHand: qOnHand.toFixed(4),
      quantityAllocated: Number(r.quantity_allocated).toFixed(4),
      quantityAvailable: Number(r.quantity_available).toFixed(4),
      reorderLevel: reorder.toFixed(4),
      minimumStock: Number(r.minimum_stock).toFixed(4),
      averageCost: Number(r.average_cost).toFixed(4),
      itemValuation: fromPaise(valPaise),
      isLowStock: qOnHand > 0 && qOnHand <= reorder,
      isOutOfStock: qOnHand <= 0
    };
  });

  return {
    summary: {
      totalItems: items.length,
      totalValuation: fromPaise(totalValuationPaise),
      lowStockCount,
      outOfStockCount
    },
    items
  };
}

async function getWastageReport(companyId, options = {}) {
  const { preset = 'this_month', startDate, endDate } = options;
  const range = resolveDateRange(preset, startDate, endDate);

  const query = `
    SELECT
      ii.id as item_id,
      ii.sku,
      ii.name,
      sa.reason,
      uom.code as uom_code,
      SUM(sai.quantity)::numeric(14,4) as total_quantity,
      AVG(sai.unit_cost)::numeric(12,4) as avg_unit_cost,
      SUM(sai.quantity * sai.unit_cost)::numeric(14,2) as total_loss
    FROM stock_adjustments sa
    JOIN stock_adjustment_items sai ON sa.id = sai.adjustment_id
    JOIN inventory_items ii ON sai.inventory_item_id = ii.id
    LEFT JOIN units_of_measurement uom ON ii.uom_id = uom.id
    WHERE sa.company_id = $1
      AND sa.reason IN ('WASTAGE', 'EXPIRY', 'DAMAGE')
      AND sa.created_at >= $2
      AND sa.created_at < $3
    GROUP BY ii.id, ii.sku, ii.name, sa.reason, uom.code
    ORDER BY total_loss DESC;
  `;
  const res = await pool.query(query, [companyId, range.start, range.end]);

  let totalLossPaise = 0n;
  let totalWastedQty = 0;

  const items = res.rows.map(r => {
    const lossPaise = toPaise(r.total_loss);
    const qty = Number(r.total_quantity);
    totalLossPaise += lossPaise;
    totalWastedQty += qty;

    return {
      itemId: r.item_id,
      sku: r.sku,
      name: r.name,
      reason: r.reason,
      uomCode: r.uom_code || 'pcs',
      quantityWasted: qty.toFixed(4),
      averageUnitCost: Number(r.avg_unit_cost).toFixed(4),
      totalLossAmount: fromPaise(lossPaise)
    };
  });

  return {
    period: range,
    summary: {
      totalWastedQuantity: totalWastedQty.toFixed(4),
      totalLossAmount: fromPaise(totalLossPaise),
      distinctItemCount: items.length
    },
    items
  };
}

module.exports = {
  ReportsError,
  STATUTORY_DISCLAIMER,
  resolveDateRange,
  getDashboardSummary,
  getDailySalesReport,
  getWeeklySalesReport,
  getMonthlySalesReport,
  getFinancialYearSalesReport,
  getHourlySalesReport,
  getBrandWiseSalesReport,
  getProductWiseSalesReport,
  getCategoryWiseSalesReport,
  getCashierWiseSalesReport,
  getTaxSummaryReport,
  getPaymentMethodReport,
  getCashierReconciliationReport,
  getRefundReport,
  getInventoryReport,
  getWastageReport
};
