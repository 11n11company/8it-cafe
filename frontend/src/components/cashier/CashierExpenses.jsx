import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { api, generateUUID } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const APPROVAL_BADGE = {
  APPROVED: 'ui-badge ui-badge--success',
  AUTO_APPROVED: 'ui-badge ui-badge--success',
  PENDING_APPROVAL: 'ui-badge ui-badge--warning',
  REJECTED: 'ui-badge ui-badge--danger'
};

const PAYMENT_BADGE = {
  PAID: 'ui-badge ui-badge--success',
  PARTIALLY_PAID: 'ui-badge ui-badge--warning',
  UNPAID: 'ui-badge ui-badge--neutral'
};

const PAYMENT_STATUS_OPTIONS = [
  { value: 'PAID', label: 'Fully Paid' },
  { value: 'PARTIAL', label: 'Partially Paid' },
  { value: 'UNPAID', label: 'Unpaid / Credit' }
];

const PAYMENT_MODE_MAP = {
  POS_CASH_DRAWER: { paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER' },
  CASH_OUTSIDE: { paymentMethod: 'CASH', paymentSource: 'OWNER_CASH' },
  UPI: { paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' },
  BANK_TRANSFER: { paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' },
  CARD: { paymentMethod: 'CARD', paymentSource: 'BUSINESS_BANK' }
};

const PAYMENT_MODES = [
  { value: 'POS_CASH_DRAWER', label: 'POS Cash Drawer' },
  { value: 'CASH_OUTSIDE', label: 'Cash Outside Drawer' },
  { value: 'UPI', label: 'UPI' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'CARD', label: 'Card' }
];

export function CashierExpenses() {
  const { subscribe: subscribeRealtime } = useRealtime();
  const [subTab, setSubTab] = useState('record');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [categories, setCategories] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [shiftSummary, setShiftSummary] = useState(null);

  const [form, setForm] = useState({
    categoryId: '',
    supplierId: '',
    title: '',
    amount: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    invoiceReference: '',
    paymentStatus: 'PAID',
    paymentMode: 'POS_CASH_DRAWER',
    paidAmount: '',
    dueDate: '',
    notes: '',
    attachmentFile: null
  });
  const [submitting, setSubmitting] = useState(false);

  // Inline category & vendor creation modals
  const [newCatOpen, setNewCatOpen] = useState(false);
  const [newCatName, setNewCatName] = useState('');
  const [newVendorOpen, setNewVendorOpen] = useState(false);
  const [newVendorForm, setNewVendorForm] = useState({ name: '', phone: '', supplierCategory: 'Other service vendors' });

  // Supplier dues settlement modal
  const [settleSup, setSettleSup] = useState(null);
  const [settleSupForm, setSettleSupForm] = useState({ amount: '', paymentMode: 'UPI', referenceNumber: '', notes: '' });

  // Settlement modal
  const [paymentExpense, setPaymentExpense] = useState(null);
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    paymentMode: 'POS_CASH_DRAWER',
    referenceNumber: '',
    notes: ''
  });
  const [paying, setPaying] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catRes, dashRes, shiftRes, supRes] = await Promise.all([
        api.expenses.listCategories(),
        api.expenses.getDashboard(),
        api.billing.getCashierSummary().catch(() => null),
        api.inventory.listSuppliers({ activeOnly: true }).catch(() => ({ data: [] }))
      ]);
      const cats = catRes?.data || [];
      setCategories(cats);
      setSuppliers(supRes?.data || []);
      setDashboard(dashRes?.data || dashRes);
      setShiftSummary(shiftRes?.data || shiftRes || null);
      setForm((prev) => ({
        ...prev,
        categoryId: prev.categoryId || cats[0]?.id || ''
      }));
    } catch (err) {
      setError(err?.message || 'Failed to load cashier expenses.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (!subscribeRealtime) return undefined;
    return subscribeRealtime(['expense.updated', 'expenses.updated', 'inventory.updated'], () => loadData());
  }, [subscribeRealtime, loadData]);

  const totalAmount = Number(form.amount || 0);
  const effectivePaidAmount = useMemo(() => {
    if (form.paymentStatus === 'PAID') return totalAmount;
    if (form.paymentStatus === 'UNPAID') return 0;
    return Math.min(Math.max(Number(form.paidAmount || 0), 0), totalAmount);
  }, [form.paymentStatus, form.paidAmount, totalAmount]);

  const outstandingCredit = Math.max(0, totalAmount - effectivePaidAmount);

  const expensesList = useMemo(() => dashboard?.expenses || [], [dashboard]);
  const unpaidExpenses = useMemo(
    () => expensesList.filter((ex) => Number(ex.amount || 0) - Number(ex.paid_amount || 0) > 0.009),
    [expensesList]
  );

  const handleCreateCategory = async (e) => {
    e.preventDefault();
    if (!newCatName.trim()) return;
    try {
      const res = await api.expenses.createCategory({ name: newCatName.trim() });
      const created = res?.data;
      setNewCatOpen(false);
      setNewCatName('');
      await loadData();
      if (created?.id) setForm((prev) => ({ ...prev, categoryId: created.id }));
      setNotice(`Category "${created?.name}" created and synced with Admin.`);
    } catch (err) {
      setError(err?.message || 'Failed to create expense category.');
    }
  };

  const handleCreateVendor = async (e) => {
    e.preventDefault();
    if (!newVendorForm.name.trim()) return;
    try {
      const res = await api.inventory.createSupplier({
        name: newVendorForm.name.trim(),
        phone: newVendorForm.phone.trim() || undefined,
        supplierCategory: newVendorForm.supplierCategory || undefined
      });
      const created = res?.data;
      setNewVendorOpen(false);
      setNewVendorForm({ name: '', phone: '', supplierCategory: 'Other service vendors' });
      await loadData();
      if (created?.id) setForm((prev) => ({ ...prev, supplierId: created.id, vendorName: created.name }));
      setNotice(`Vendor "${created?.name}" created and synced with Admin.`);
    } catch (err) {
      setError(err?.message || 'Failed to create vendor.');
    }
  };

  const handleSettleSupplierDue = async (e) => {
    e.preventDefault();
    if (!settleSup || !settleSupForm.amount || Number(settleSupForm.amount) <= 0) return;
    setPaying(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[settleSupForm.paymentMode] || PAYMENT_MODE_MAP.UPI;
      await api.inventory.recordSupplierPayment(settleSup.id, {
        amount: Number(settleSupForm.amount),
        paymentMethod: modeCfg.paymentMethod,
        paymentSource: modeCfg.paymentSource,
        referenceNumber: settleSupForm.referenceNumber || undefined,
        notes: settleSupForm.notes || undefined
      });
      setNotice(`Settled ${fmtCurrency(settleSupForm.amount)} for ${settleSup.name}.`);
      setSettleSup(null);
      setSettleSupForm({ amount: '', paymentMode: 'UPI', referenceNumber: '', notes: '' });
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to record supplier payment.');
    } finally {
      setPaying(false);
    }
  };

  const handleRecordExpense = async (e) => {
    e.preventDefault();
    if (!form.categoryId || !form.title.trim() || !form.amount || Number(form.amount) <= 0) {
      setError('Category, expense title, and positive amount are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[form.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      const res = await api.expenses.create(
        {
          categoryId: form.categoryId,
          description: form.title.trim(),
          amount: Number(form.amount),
          incurredDate: form.expenseDate,
          dueDate: form.paymentStatus !== 'PAID' && form.dueDate ? form.dueDate : undefined,
          supplierId: form.supplierId || undefined,
          vendorPayee: form.vendorName.trim() || undefined,
          referenceNumber: form.invoiceReference.trim() || undefined,
          notes: form.notes.trim() || undefined,
          paymentAmount: effectivePaidAmount > 0 ? effectivePaidAmount : 0,
          paymentMethod: effectivePaidAmount > 0 ? modeCfg.paymentMethod : 'CASH',
          paymentSource: effectivePaidAmount > 0 ? modeCfg.paymentSource : 'POS_CASH_DRAWER'
        },
        generateUUID()
      );
      const created = res?.data || res;
      const savedId = created?.id || created?.expense?.id;
      if (savedId && form.attachmentFile) {
        await api.expenses.uploadAttachment(savedId, form.attachmentFile);
      }
      setNotice('Expense recorded and synchronized with Admin P&L & Cash Drawer.');
      setForm((prev) => ({
        ...prev,
        supplierId: '',
        title: '',
        amount: '',
        vendorName: '',
        invoiceReference: '',
        paidAmount: '',
        dueDate: '',
        notes: '',
        attachmentFile: null
      }));
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to record expense.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSettlePayment = async (e) => {
    e.preventDefault();
    if (!paymentExpense || !paymentForm.amount || Number(paymentForm.amount) <= 0) return;
    setPaying(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[paymentForm.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      await api.expenses.recordPayment(
        paymentExpense.id,
        {
          amount: Number(paymentForm.amount),
          paymentMethod: modeCfg.paymentMethod,
          paymentSource: modeCfg.paymentSource,
          referenceNumber: paymentForm.referenceNumber || undefined,
          notes: paymentForm.notes || undefined
        },
        generateUUID()
      );
      setNotice(`Settled ${fmtCurrency(paymentForm.amount)} for "${paymentExpense.description}".`);
      setPaymentExpense(null);
      setPaymentForm({ amount: '', paymentMode: 'POS_CASH_DRAWER', referenceNumber: '', notes: '' });
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to record settlement payment.');
    } finally {
      setPaying(false);
    }
  };

  const summary = dashboard?.summary || {};
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayExpenses = expensesList.filter((ex) => String(ex.incurred_date || '').slice(0, 10) === todayStr);
  const todayTotal = todayExpenses.reduce((s, ex) => s + Number(ex.amount || 0), 0);
  const totalOutstanding = unpaidExpenses.reduce((s, ex) => s + Math.max(0, Number(ex.amount || 0) - Number(ex.paid_amount || 0)), 0);

  const suppliersWithDues = useMemo(
    () => (suppliers || []).filter((s) => Number(s.outstanding_payable || 0) > 0.009),
    [suppliers]
  );

  return (
    <div className="cashier-scroll-viewport" style={{ padding: '16px 20px 32px', background: '#FBF8F3' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h2 style={{ margin: 0, color: '#174D38', fontSize: '1.4rem', fontWeight: 700 }}>Cashier Daily Expenses &amp; Credit Management</h2>
          <div style={{ fontSize: '0.85rem', color: '#5E6B64', marginTop: '2px' }}>
            Record operating expenses, manage vendor credits, and reconcile POS cash drawer outflows
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <Button variant="secondary" size="sm" onClick={() => setNewCatOpen(true)}>+ Category</Button>
          <Button variant="secondary" size="sm" onClick={loadData} disabled={loading}>
            {loading ? 'Refreshing...' : 'Refresh'}
          </Button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '16px' }}>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Today&apos;s Expenses</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{fmtCurrency(todayTotal)}</div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Period Approved Total</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{fmtCurrency(summary.totalApprovedAmount)}</div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Unpaid / Vendor Dues</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: totalOutstanding > 0 ? '#B91C1C' : '#174D38', marginTop: '4px' }}>{fmtCurrency(totalOutstanding)}</div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>POS Drawer Cash</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>
            {shiftSummary ? fmtCurrency(shiftSummary.expectedCashBalance ?? shiftSummary.cashSales ?? 0) : 'No Open Shift'}
          </div>
        </div>
      </div>

      {error && <Alert variant="danger" style={{ marginBottom: '12px' }} onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" style={{ marginBottom: '12px' }} onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* Sub-Tabs */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '16px', borderBottom: '1px solid #E2E8E4', paddingBottom: '10px' }}>
        {[
          { id: 'record', label: 'Record Expense' },
          { id: 'history', label: `Today & History (${expensesList.length})` },
          { id: 'credits', label: `Credit & Dues (${unpaidExpenses.length})` },
          { id: 'supplier_dues', label: `Supplier Dues (${suppliersWithDues.length})` },
          { id: 'drawer', label: 'Cash Drawer Summary' }
        ].map((t) => {
          const active = subTab === t.id;
          const suppliersWithDues = useMemo(
    () => (suppliers || []).filter((s) => Number(s.outstanding_payable || 0) > 0.009),
    [suppliers]
  );

  return (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              style={{
                padding: '9px 16px',
                borderRadius: '10px',
                border: active ? '1px solid #174D38' : '1px solid #D5DDD8',
                background: active ? '#174D38' : '#FFFFFF',
                color: active ? '#FFFFFF' : '#1F2937',
                fontWeight: 600,
                fontSize: '0.88rem',
                cursor: 'pointer'
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>

      {/* TAB 1: RECORD EXPENSE */}
      {subTab === 'record' && (
        <form onSubmit={handleRecordExpense} style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '20px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '16px' }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <label className="ui-label" style={{ margin: 0 }}>Expense Category *</label>
                <button type="button" onClick={() => setNewCatOpen(true)} style={{ background: 'none', border: 'none', color: '#174D38', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}>+ Add Category</button>
              </div>
              <select className="ui-input" required value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
                <option value="">Select category...</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="ui-label">Expense Title *</label>
              <input className="ui-input" required placeholder="e.g., Electricity bill, Ice cubes" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            </div>

            <div>
              <label className="ui-label">Total Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" required className="ui-input" placeholder="0.00" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
            </div>

            <div>
              <label className="ui-label">Expense Date *</label>
              <input type="date" required className="ui-input" value={form.expenseDate} onChange={(e) => setForm({ ...form, expenseDate: e.target.value })} />
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <label className="ui-label" style={{ margin: 0 }}>Vendor / Supplier</label>
                <button type="button" onClick={() => setNewVendorOpen(true)} style={{ background: 'none', border: 'none', color: '#174D38', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}>+ Add Vendor</button>
              </div>
              <select
                className="ui-input"
                value={form.supplierId}
                onChange={(e) => {
                  const sup = suppliers.find((s) => s.id === e.target.value);
                  setForm({ ...form, supplierId: e.target.value, vendorName: sup ? sup.name : '' });
                }}
              >
                <option value="">Walk-in / Custom Payee</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}{s.supplier_category ? ` (${s.supplier_category})` : ''}</option>
                ))}
              </select>
              {!form.supplierId && (
                <input className="ui-input" style={{ marginTop: '6px' }} placeholder="Custom vendor or payee name" value={form.vendorName} onChange={(e) => setForm({ ...form, vendorName: e.target.value })} />
              )}
            </div>

            <div>
              <label className="ui-label">Bill / Reference #</label>
              <input className="ui-input" placeholder="Optional bill number" value={form.invoiceReference} onChange={(e) => setForm({ ...form, invoiceReference: e.target.value })} />
            </div>
          </div>

          {/* Payment Status & Method */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', marginBottom: '16px', padding: '14px', borderRadius: '12px', background: '#F4F7F5', border: '1px solid #DCE5DF' }}>
            <div>
              <label className="ui-label">Payment Status</label>
              <select className="ui-input" value={form.paymentStatus} onChange={(e) => setForm({ ...form, paymentStatus: e.target.value })}>
                {PAYMENT_STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>

            {form.paymentStatus === 'PARTIAL' && (
              <div>
                <label className="ui-label">Actual Paid Amount (₹)</label>
                <input type="number" step="0.01" min="0" max={totalAmount} className="ui-input" value={form.paidAmount} onChange={(e) => setForm({ ...form, paidAmount: e.target.value })} />
              </div>
            )}

            {form.paymentStatus !== 'UNPAID' && (
              <div>
                <label className="ui-label">Payment Method</label>
                <select className="ui-input" value={form.paymentMode} onChange={(e) => setForm({ ...form, paymentMode: e.target.value })}>
                  {PAYMENT_MODES.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
            )}

            {form.paymentStatus !== 'PAID' && (
              <div>
                <label className="ui-label">Due Date (Optional)</label>
                <input type="date" className="ui-input" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} />
              </div>
            )}

            <div>
              <label className="ui-label">Outstanding Credit</label>
              <div style={{ fontSize: '1.15rem', fontWeight: 700, color: outstandingCredit > 0 ? '#B91C1C' : '#174D38', padding: '8px 0' }}>
                {fmtCurrency(outstandingCredit)}
              </div>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 220px), 1fr))', gap: '14px', marginBottom: '12px' }}>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" placeholder="Additional remarks" value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Receipt Attachment</label>
              <input type="file" accept="image/*,.pdf" className="ui-input" onChange={(e) => setForm({ ...form, attachmentFile: e.target.files?.[0] || null })} />
            </div>
          </div>

          <div className="cashier-sticky-bar">
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.88rem' }}>
              <span>Total: <strong style={{ color: '#174D38' }}>{fmtCurrency(totalAmount)}</strong></span>
              <span>Paid: <strong style={{ color: '#174D38' }}>{fmtCurrency(effectivePaidAmount)}</strong></span>
              <span>Credit: <strong style={{ color: outstandingCredit > 0 ? '#B91C1C' : '#174D38' }}>{fmtCurrency(outstandingCredit)}</strong></span>
            </div>
            <Button type="submit" variant="primary" disabled={submitting} style={{ minHeight: '44px' }}>
              {submitting ? 'Saving Expense...' : 'Save Expense'}
            </Button>
          </div>
        </form>
      )}

      {/* TAB 2: TODAY & HISTORY */}
      {subTab === 'history' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Expense #</th>
                  <th>Title</th>
                  <th>Category</th>
                  <th>Vendor</th>
                  <th>Total</th>
                  <th>Paid</th>
                  <th>Approval</th>
                  <th>Payment</th>
                </tr>
              </thead>
              <tbody>
                {expensesList.map((ex) => (
                  <tr key={ex.id}>
                    <td>{String(ex.incurred_date || '').slice(0, 10)}</td>
                    <td><strong>{ex.expense_number}</strong></td>
                    <td>{ex.description}</td>
                    <td>{ex.category_name_snapshot}</td>
                    <td>{ex.vendor_payee || '—'}</td>
                    <td><strong>{fmtCurrency(ex.amount)}</strong></td>
                    <td>{fmtCurrency(ex.paid_amount)}</td>
                    <td><span className={APPROVAL_BADGE[ex.approval_status] || 'ui-badge'}>{ex.approval_status}</span></td>
                    <td><span className={PAYMENT_BADGE[ex.payment_status] || 'ui-badge'}>{ex.payment_status}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* TAB 3: CREDIT & SETTLEMENTS */}
      {subTab === 'credits' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          {unpaidExpenses.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: '#5E6B64' }}>No unpaid or partially paid expense credits.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Expense #</th>
                    <th>Title</th>
                    <th>Vendor / Payee</th>
                    <th>Due Date</th>
                    <th>Total</th>
                    <th>Paid</th>
                    <th>Outstanding</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {unpaidExpenses.map((ex) => {
                    const out = Math.max(0, Number(ex.amount || 0) - Number(ex.paid_amount || 0));
                    const suppliersWithDues = useMemo(
    () => (suppliers || []).filter((s) => Number(s.outstanding_payable || 0) > 0.009),
    [suppliers]
  );

  return (
                      <tr key={ex.id}>
                        <td><strong>{ex.expense_number}</strong></td>
                        <td>{ex.description}</td>
                        <td>{ex.vendor_payee || '—'}</td>
                        <td>{ex.due_date ? String(ex.due_date).slice(0, 10) : '—'}</td>
                        <td>{fmtCurrency(ex.amount)}</td>
                        <td>{fmtCurrency(ex.paid_amount)}</td>
                        <td><strong style={{ color: '#B91C1C' }}>{fmtCurrency(out)}</strong></td>
                        <td>
                          <Button
                            size="sm"
                            variant="primary"
                            onClick={() => {
                              setPaymentExpense(ex);
                              setPaymentForm({ amount: out.toFixed(2), paymentMode: 'POS_CASH_DRAWER', referenceNumber: '', notes: '' });
                            }}
                          >
                            Settle Due
                          </Button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </div>
      )}

      {/* TAB 3B: SUPPLIER DUES */}
      {subTab === 'supplier_dues' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          {suppliersWithDues.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: '#174D38', fontWeight: 600 }}>No outstanding supplier dues.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Supplier</th>
                    <th>Category</th>
                    <th>Next Due Date</th>
                    <th>Total Billed</th>
                    <th>Total Paid</th>
                    <th>Outstanding</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {suppliersWithDues.map((s) => (
                    <tr key={s.id}>
                      <td><strong>{s.name}</strong></td>
                      <td>{s.supplier_category || '—'}</td>
                      <td>{s.next_due_date ? String(s.next_due_date).slice(0, 10) : '—'}</td>
                      <td>{fmtCurrency(Number(s.total_purchased || 0) + Number(s.total_expenses || 0) + Number(s.opening_balance || 0))}</td>
                      <td>{fmtCurrency(s.total_paid)}</td>
                      <td><strong style={{ color: '#B91C1C' }}>{fmtCurrency(s.outstanding_payable)}</strong></td>
                      <td>
                        <Button
                          size="sm"
                          variant="primary"
                          onClick={() => {
                            setSettleSup(s);
                            setSettleSupForm({ amount: Number(s.outstanding_payable).toFixed(2), paymentMode: 'UPI', referenceNumber: '', notes: '' });
                          }}
                        >
                          Record Payment
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </div>
      )}

      {/* TAB 4: CASH DRAWER SUMMARY */}
      {subTab === 'drawer' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '20px', maxWidth: '640px' }}>
          <h3 style={{ margin: '0 0 12px', color: '#174D38' }}>Active Cashier Shift Drawer</h3>
          {!shiftSummary ? (
            <div style={{ color: '#5E6B64' }}>No open cashier shift found. Open a shift from POS to track POS cash drawer movements.</div>
          ) : (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <div>Opening Cash: <strong>{fmtCurrency(shiftSummary.openingFloat)}</strong></div>
              <div>Cash Sales: <strong>{fmtCurrency(shiftSummary.cashSales)}</strong></div>
              <div>Drawer Expense Outflow: <strong style={{ color: '#B91C1C' }}>{fmtCurrency(shiftSummary.drawerOutflows || 0)}</strong></div>
              <div>Expected Cash in Drawer: <strong style={{ color: '#174D38' }}>{fmtCurrency(shiftSummary.expectedCashBalance)}</strong></div>
            </div>
          )}
        </div>
      )}

      {/* Inline + Category Modal */}
      {newCatOpen && (
        <Modal isOpen onClose={() => setNewCatOpen(false)} title="Add Expense Category">
          <form onSubmit={handleCreateCategory} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label className="ui-label">Category Name *</label>
              <input className="ui-input" required placeholder="e.g., Cleaning Supplies" value={newCatName} onChange={(e) => setNewCatName(e.target.value)} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setNewCatOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Save Category</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Inline + Vendor Modal */}
      {newVendorOpen && (
        <Modal isOpen onClose={() => setNewVendorOpen(false)} title="Add New Vendor / Supplier">
          <form onSubmit={handleCreateVendor} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label className="ui-label">Vendor / Supplier Name *</label>
              <input className="ui-input" required value={newVendorForm.name} onChange={(e) => setNewVendorForm({ ...newVendorForm, name: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Phone</label>
              <input className="ui-input" value={newVendorForm.phone} onChange={(e) => setNewVendorForm({ ...newVendorForm, phone: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Category</label>
              <input className="ui-input" value={newVendorForm.supplierCategory} onChange={(e) => setNewVendorForm({ ...newVendorForm, supplierCategory: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setNewVendorOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Save Vendor</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Settle Supplier Due Modal */}
      {settleSup && (
        <Modal isOpen onClose={() => setSettleSup(null)} title={`Record Supplier Payment — ${settleSup.name}`}>
          <form onSubmit={handleSettleSupplierDue} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#F4F7F5' }}>
              Outstanding Balance: <strong>{fmtCurrency(settleSup.outstanding_payable)}</strong>
            </div>
            <div>
              <label className="ui-label">Payment Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" max={Number(settleSup.outstanding_payable)} required className="ui-input" value={settleSupForm.amount} onChange={(e) => setSettleSupForm({ ...settleSupForm, amount: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Payment Method *</label>
              <select className="ui-input" value={settleSupForm.paymentMode} onChange={(e) => setSettleSupForm({ ...settleSupForm, paymentMode: e.target.value })}>
                {PAYMENT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input className="ui-input" placeholder="UTR / UPI / Receipt #" value={settleSupForm.referenceNumber} onChange={(e) => setSettleSupForm({ ...settleSupForm, referenceNumber: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" value={settleSupForm.notes} onChange={(e) => setSettleSupForm({ ...settleSupForm, notes: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setSettleSup(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={paying}>{paying ? 'Settling...' : 'Confirm Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Settle Expense Credit Modal */}
      {paymentExpense && (
        <Modal isOpen onClose={() => setPaymentExpense(null)} title={`Settle Expense — ${paymentExpense.expense_number}`}>
          <form onSubmit={handleSettlePayment} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <strong>{paymentExpense.description}</strong> · Remaining: {fmtCurrency(Number(paymentExpense.amount || 0) - Number(paymentExpense.paid_amount || 0))}
            </div>
            <div>
              <label className="ui-label">Payment Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" required className="ui-input" value={paymentForm.amount} onChange={(e) => setPaymentForm({ ...paymentForm, amount: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Payment Method *</label>
              <select className="ui-input" value={paymentForm.paymentMode} onChange={(e) => setPaymentForm({ ...paymentForm, paymentMode: e.target.value })}>
                {PAYMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input className="ui-input" value={paymentForm.referenceNumber} onChange={(e) => setPaymentForm({ ...paymentForm, referenceNumber: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" value={paymentForm.notes} onChange={(e) => setPaymentForm({ ...paymentForm, notes: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setPaymentExpense(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={paying}>{paying ? 'Settling...' : 'Confirm Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

export default CashierExpenses;
