import React, { useState, useEffect, useCallback } from 'react';
import { Download, ExternalLink } from 'lucide-react';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { ResponsiveTabs, TableScrollContainer } from '../common/PagePrimitives';
import { api } from '../../services/api';
import { ReportPdfModal } from './ReportPdfModal';

export function ReportsScreen({ brandId: initialBrandId = '', onBrandChange = null }) {
  const [datePreset, setDatePreset] = useState('today');
  const [brandId, setBrandId] = useState(initialBrandId);
  const [brands, setBrands] = useState([]);
  const [company, setCompany] = useState(null);
  const [pdfModalOpen, setPdfModalOpen] = useState(false);

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Sync external brandId if passed as prop
  useEffect(() => {
    if (initialBrandId !== undefined) {
      setBrandId(initialBrandId);
    }
  }, [initialBrandId]);

  const handleBrandSelect = (bId) => {
    setBrandId(bId);
    if (onBrandChange) onBrandChange(bId);
  };

  // Load Brands and Company
  useEffect(() => {
    api.brands.list()
      .then((res) => setBrands(res?.data || []))
      .catch(() => {});
    api.company.get()
      .then((res) => setCompany(res?.data || null))
      .catch(() => {});
  }, []);

  // Load Dashboard Data
  const loadReports = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.reports.getDashboard({
        datePreset,
        brandId: brandId || undefined
      });
      setData(res?.data || null);
    } catch (err) {
      setError(err.message || 'Failed to load business reports');
    } finally {
      setLoading(false);
    }
  }, [datePreset, brandId]);

  useEffect(() => {
    loadReports();
    const interval = setInterval(loadReports, 6000);
    const handleSaleCompleted = () => {
      loadReports();
    };
    window.addEventListener('sale_completed', handleSaleCompleted);
    return () => {
      clearInterval(interval);
      window.removeEventListener('sale_completed', handleSaleCompleted);
    };
  }, [loadReports]);

  const summary = data?.summary || {};
  const payments = data?.payments || {};
  const refunds = data?.refunds || {};
  const brandsPerf = data?.brandPerformance || [];
  const topProducts = data?.topSellingProducts || [];
  const categorySales = data?.categorySales || [];
  const taxBreakdown = data?.taxBreakdown || [];
  const orderTypeBreakdown = data?.orderTypeBreakdown || {
    dineIn: { netSales: '0.00', invoiceCount: 0, taxableAmount: '0.00', totalTax: '0.00' },
    parcel: { netSales: '0.00', invoiceCount: 0, taxableAmount: '0.00', totalTax: '0.00' }
  };

  const activeBrandName = brandId
    ? (brands.find((b) => b.id === brandId)?.name || data?.brand?.name || 'Selected Brand')
    : 'Consolidated (All Brands)';

  const businessTabs = [
    { id: '', label: 'Consolidated' },
    ...brands.map((b) => ({ id: b.id, label: b.name }))
  ];

  return (
    <div className="reports-view-container">
      {/* Top Filter Bar & Brand Switcher */}
      <div className="reports-toolbar">
        <div>
          <h2 className="ui-section-heading">
            {brandId ? `${activeBrandName} — Business Reports` : 'Business Reports'}
          </h2>
          <p className="ui-section-subtitle" style={{ margin: '4px 0 0 0' }}>
            {brandId
              ? `Line-item snapshot attribution for ${activeBrandName}`
              : 'Combined performance across 8it Cafe and Seri\'s Hub'}
          </p>
        </div>

        {/* Business Selection Tabs (Consolidated / 8it Cafe / Seri's Hub) */}
        <ResponsiveTabs
          tabs={businessTabs}
          activeId={brandId}
          onSelect={handleBrandSelect}
        />

        {/* Date Preset Selector & Report Actions */}
        <div className="reports-actions-group">
          <select
            className="form-control"
            value={datePreset}
            onChange={(e) => setDatePreset(e.target.value)}
            aria-label="Select report date range"
            style={{ width: '190px', minHeight: '38px', height: '38px' }}
          >
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="this_week">This Week</option>
            <option value="last_week">Last Week</option>
            <option value="this_month">This Month</option>
            <option value="last_month">Last Month</option>
            <option value="this_financial_year">Financial Year (FY)</option>
          </select>

          <Button
            variant="primary"
            size="sm"
            onClick={() => setPdfModalOpen(true)}
            title="Download single outlet daily or monthly PDF report"
            style={{ height: '38px', padding: '0 14px' }}
          >
            <Download className="ui-icon" aria-hidden="true" />
            <span>Download / Generate PDF Report</span>
          </Button>

          <a
            href="/dashboard"
            target="_blank"
            rel="noopener noreferrer"
            className="ui-btn ui-btn--outline ui-btn--sm"
            style={{ height: '38px', padding: '0 12px', textDecoration: 'none' }}
          >
            <ExternalLink className="ui-icon" aria-hidden="true" />
            <span>Dashboard Hub</span>
          </a>
        </div>
      </div>

      {error && <Alert type="error" message={error} />}

      {/* KPI Summary Cards Grid */}
      <div className="stat-card-row" style={{ marginBottom: 0 }}>
        {/* 1. Net Sales Turnover */}
        <div className="stat-card">
          <span className="stat-card-title">Net Sales Turnover</span>
          <span className="stat-card-val mono">
            ₹{Number(summary.netSales || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            Gross: ₹{Number(summary.grossSales || 0).toFixed(2)} | Disc: ₹{Number(summary.totalDiscounts || 0).toFixed(2)}
          </span>
        </div>

        {/* 2. Products Sold */}
        <div className="stat-card">
          <span className="stat-card-title">Products Sold</span>
          <span className="stat-card-val mono">
            {summary.itemsSold || 0} items
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            Units served across {summary.invoiceCount || 0} {summary.invoiceCountLabel || 'bills'}
          </span>
        </div>

        {/* 3. Completed Invoices */}
        <div className="stat-card">
          <span className="stat-card-title">{brandId ? 'Invoices with Brand Items' : 'Completed Invoices'}</span>
          <span className="stat-card-val mono">
            {summary.invoiceCount || 0} bills
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            Avg Ticket: ₹{Number(summary.averageInvoiceValue || 0).toFixed(2)}
          </span>
        </div>

        {/* 4. Statutory Taxes */}
        <div className="stat-card">
          <span className="stat-card-title">Statutory Taxes</span>
          <span className="stat-card-val mono">
            ₹{Number(summary.totalTax || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            CGST: ₹{Number(summary.cgst || 0).toFixed(2)} | SGST: ₹{Number(summary.sgst || 0).toFixed(2)}
          </span>
        </div>

        {/* 5. Payments Collected */}
        <div className="stat-card">
          <span className="stat-card-title">Payments Collected</span>
          <span className="stat-card-val mono">
            ₹{Number(payments.totalSuccessfulAmount || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            {payments.totalSuccessfulCount || 0} successful transactions
          </span>
        </div>

        {/* 6. Total Refunds */}
        <div className="stat-card">
          <span className="stat-card-title">{brandId ? 'Proportional Refunds' : 'Total Refunds'}</span>
          <span className="stat-card-val mono">
            ₹{Number(refunds.amount || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            {refunds.count || 0} vouchers processed
          </span>
        </div>
      </div>

      {/* Dine-In vs Parcel Order Workflows Breakdown */}
      <div className="reports-channel-grid">
        <div className="stat-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <span className="stat-card-title" style={{ fontWeight: 600 }}>Dine-In Sales (Waiter Tables)</span>
            <span className="ui-badge ui-badge--info">
              {orderTypeBreakdown?.dineIn?.invoiceCount || 0} orders
            </span>
          </div>
          <span className="stat-card-val mono" style={{ marginTop: '6px' }}>
            ₹{Number(orderTypeBreakdown?.dineIn?.netSales || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            Taxable: ₹{Number(orderTypeBreakdown?.dineIn?.taxableAmount || 0).toFixed(2)} | GST: ₹{Number(orderTypeBreakdown?.dineIn?.totalTax || 0).toFixed(2)}
          </span>
        </div>

        <div className="stat-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
            <span className="stat-card-title" style={{ fontWeight: 600 }}>Parcel / Takeaway Sales (Counter)</span>
            <span className="ui-badge ui-badge--warning">
              {orderTypeBreakdown?.parcel?.invoiceCount || 0} orders
            </span>
          </div>
          <span className="stat-card-val mono" style={{ marginTop: '6px' }}>
            ₹{Number(orderTypeBreakdown?.parcel?.netSales || 0).toFixed(2)}
          </span>
          <span className="text-xs text-muted" style={{ marginTop: '4px' }}>
            Taxable: ₹{Number(orderTypeBreakdown?.parcel?.taxableAmount || 0).toFixed(2)} | GST: ₹{Number(orderTypeBreakdown?.parcel?.totalTax || 0).toFixed(2)}
          </span>
        </div>
      </div>

      {/* Brand Performance Share (Visible on Consolidated View) */}
      {!brandId && (
        <div className="ui-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px', gap: '8px', flexWrap: 'wrap' }}>
            <h4 className="ui-card-heading" style={{ margin: 0 }}>Multi-Brand Revenue Segregation</h4>
            <span className="text-xs text-muted">No Double Counting</span>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {brandsPerf.length === 0 ? (
              <p className="text-muted text-center" style={{ padding: '20px', margin: 0 }}>No brand sales recorded for this period.</p>
            ) : (
              (() => {
                const totalCompanySales = brandsPerf.reduce((acc, bp) => acc + Number(bp.netSales || bp.net_sales || 0), 0);
                return brandsPerf.map((bp, idx) => {
                  const brandSalesVal = Number(bp.netSales || bp.net_sales || 0);
                  const pct = totalCompanySales > 0 ? ((brandSalesVal / totalCompanySales) * 100).toFixed(1) : '0.0';
                  const isSeris = String(bp.brandName || bp.brand_name).toLowerCase().includes('seri');
                  const brandColor = isSeris ? 'var(--color-accent)' : 'var(--color-primary)';

                  return (
                    <div key={bp.brandId || idx} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', fontSize: '0.85rem' }}>
                        <span className="font-bold">
                          {bp.brandName || bp.brand_name} ({bp.brandCode || bp.brand_code})
                        </span>
                        <span className="mono font-bold" style={{ color: 'var(--color-heading)' }}>
                          ₹{brandSalesVal.toFixed(2)} ({pct}%) • {bp.itemsSold || 0} items
                        </span>
                      </div>
                      <div style={{ width: '100%', height: '8px', background: 'var(--color-surface-muted)', borderRadius: '4px', overflow: 'hidden' }}>
                        <div
                          style={{
                            height: '100%',
                            width: `${Math.min(100, Number(pct))}%`,
                            background: brandColor,
                            borderRadius: '4px',
                            transition: 'width 0.3s ease-in-out'
                          }}
                        />
                      </div>
                    </div>
                  );
                });
              })()
            )}
          </div>
        </div>
      )}

      {/* Top Selling Products Table */}
      <div className="admin-table-card" style={{ marginBottom: 0 }}>
        <div className="reports-table-header">
          <div>
            <h4 className="ui-card-heading" style={{ margin: 0 }}>
              Top Selling Products {brandId ? `— ${activeBrandName}` : ''}
            </h4>
            <span className="text-xs text-muted">Ranked by units sold and net revenue</span>
          </div>
          <span className="ui-badge ui-badge--success">{topProducts.length} items</span>
        </div>
        <TableScrollContainer>
          <table className="admin-table" style={{ minWidth: '640px' }}>
            <thead>
              <tr>
                <th>#</th>
                <th>Product Name</th>
                <th>ITEM CODE</th>
                <th>Brand</th>
                <th className="text-right">Units Sold</th>
                <th className="text-right">Net Revenue</th>
              </tr>
            </thead>
            <tbody>
              {topProducts.length === 0 ? (
                <tr><td colSpan="6" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>No product sales recorded for this period.</td></tr>
              ) : topProducts.map((tp, idx) => {
                const isSeris = String(tp.brandName).toLowerCase().includes('seri');
                const bClass = isSeris ? 'brand-seris' : 'brand-8it';
                return (
                  <tr key={tp.productId || idx}>
                    <td className="mono text-muted text-xs">{idx + 1}</td>
                    <td className="font-bold">{tp.name}</td>
                    <td className="mono text-xs">{tp.sku}</td>
                    <td><span className={`product-brand-tag ${bClass}`}>{tp.brandName}</span></td>
                    <td className="text-right mono font-bold">{tp.totalQuantity}</td>
                    <td className="text-right mono font-bold" style={{ color: 'var(--color-heading)' }}>
                      ₹{Number(tp.totalRevenue || 0).toFixed(2)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Category-Wise Sales Breakdown Table */}
      <div className="admin-table-card" style={{ marginBottom: 0 }}>
        <div className="reports-table-header">
          <div>
            <h4 className="ui-card-heading" style={{ margin: 0 }}>
              Category-Wise Sales Breakdown
            </h4>
            <span className="text-xs text-muted">Category volume, tax and net sales turnover</span>
          </div>
          <span className="ui-badge ui-badge--info">{categorySales.length} categories</span>
        </div>
        <TableScrollContainer>
          <table className="admin-table" style={{ minWidth: '720px' }}>
            <thead>
              <tr>
                <th>Category Name</th>
                <th>Brand</th>
                <th className="text-right">Invoices</th>
                <th className="text-right">Items Sold</th>
                <th className="text-right">Taxable Value</th>
                <th className="text-right">Total Tax</th>
                <th className="text-right">Net Sales</th>
              </tr>
            </thead>
            <tbody>
              {categorySales.length === 0 ? (
                <tr><td colSpan="7" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>No category sales recorded for this period.</td></tr>
              ) : categorySales.map((cs, idx) => {
                const isSeris = String(cs.brandName).toLowerCase().includes('seri');
                const bClass = isSeris ? 'brand-seris' : 'brand-8it';
                return (
                  <tr key={cs.categoryId || idx}>
                    <td className="font-bold">{cs.categoryName}</td>
                    <td><span className={`product-brand-tag ${bClass}`}>{cs.brandName}</span></td>
                    <td className="text-right mono">{cs.invoiceCount}</td>
                    <td className="text-right mono font-bold">{cs.itemsSold}</td>
                    <td className="text-right mono">₹{Number(cs.taxableAmount || 0).toFixed(2)}</td>
                    <td className="text-right mono">₹{Number(cs.totalTax || 0).toFixed(2)}</td>
                    <td className="text-right mono font-bold" style={{ color: 'var(--color-heading)' }}>
                      ₹{Number(cs.netSales || 0).toFixed(2)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Statutory Tax Allocation Breakdown Table */}
      <div className="admin-table-card" style={{ marginBottom: 0 }}>
        <div className="reports-table-header">
          <div>
            <h4 className="ui-card-heading" style={{ margin: 0 }}>
              Statutory Tax Allocation
            </h4>
            <span className="text-xs text-muted">GST rate slab distribution from invoice item snapshots</span>
          </div>
          <span className="ui-badge ui-badge--warning">{taxBreakdown.length} slabs</span>
        </div>
        <TableScrollContainer>
          <table className="admin-table" style={{ minWidth: '760px' }}>
            <thead>
              <tr>
                <th>Tax Slab</th>
                <th className="text-right">Items Sold</th>
                <th className="text-right">Taxable Value</th>
                <th className="text-right">CGST</th>
                <th className="text-right">SGST</th>
                <th className="text-right">Cess</th>
                <th className="text-right">Total GST</th>
                <th className="text-right">Total Value</th>
              </tr>
            </thead>
            <tbody>
              {taxBreakdown.length === 0 ? (
                <tr><td colSpan="8" style={{ textAlign: 'center', padding: '24px', color: 'var(--color-text-muted)' }}>No tax breakdown recorded for this period.</td></tr>
              ) : taxBreakdown.map((tb, idx) => (
                <tr key={idx}>
                  <td className="font-bold">{tb.slabName}</td>
                  <td className="text-right mono">{tb.itemsSold}</td>
                  <td className="text-right mono">₹{Number(tb.taxableAmount || 0).toFixed(2)}</td>
                  <td className="text-right mono">₹{Number(tb.cgst || 0).toFixed(2)}</td>
                  <td className="text-right mono">₹{Number(tb.sgst || 0).toFixed(2)}</td>
                  <td className="text-right mono">₹{Number(tb.cess || 0).toFixed(2)}</td>
                  <td className="text-right mono font-bold">
                    ₹{Number(tb.totalTax || 0).toFixed(2)}
                  </td>
                  <td className="text-right mono font-bold" style={{ color: 'var(--color-heading)' }}>
                    ₹{Number(tb.netSales || 0).toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollContainer>
      </div>

      {/* Statutory GST Disclaimer */}
      <div
        style={{
          borderTop: '1px solid var(--color-border)',
          paddingTop: '14px',
          textAlign: 'center',
          color: 'var(--color-text-muted)',
          fontSize: '0.75rem',
          lineHeight: '1.5'
        }}
      >
        <p style={{ margin: 0 }}>
          Operational reports are based on immutable invoice item snapshots. Official GSTR-1, GSTR-3B and statutory filings should be verified with filed returns and books of accounts.
        </p>
      </div>

      {/* PDF Report Generation Modal (Single Outlet / Consolidated Daily & Monthly) */}
      {pdfModalOpen && (
        <ReportPdfModal
          isOpen={pdfModalOpen}
          onClose={() => setPdfModalOpen(false)}
          brands={brands}
          initialBrandId={brandId}
          company={company}
        />
      )}
    </div>
  );
}
