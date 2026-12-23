import React, { useState, useEffect, useCallback } from 'react';
import { api, generateUUID } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';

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

const PAYMENT_MODE_MAP = {
  POS_CASH_DRAWER: { paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER' },
  PETTY_CASH: { paymentMethod: 'CASH', paymentSource: 'PETTY_CASH' },
  UPI: { paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' },
  BANK_TRANSFER: { paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' },
  CARD: { paymentMethod: 'CARD', paymentSource: 'BUSINESS_BANK' }
};

const PAYMENT_MODES = [
  { value: 'POS_CASH_DRAWER', label: 'POS Cash Drawer' },
  { value: 'PETTY_CASH', label: 'Petty Cash' },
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
  const [dashboard, setDashboard] = useState(null);
  const [shiftSummary, setShiftSummary] = useState(null);

  const [form, setForm] = useState({
    categoryId: '',
    title: '',
    amount: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    invoiceReference: '',
    paymentMode: 'POS_CASH_DRAWER',
    payNow: true,
    paidAmount: '',
    notes: '',
    attachmentFile: null
  });
  const [submitting, setSubmitting] = useState(false);

  const [paymentExpense, setPaymentExpense] = useState(null);
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    paymentMethod: 'POS_CASH_DRAWER',
    referenceNumber: '',
    notes: ''
  });
  const [paying, setPaying] = useState(false);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catRes, dashRes, shiftRes] = await Promise.all([
        api.expenses.listCategories(),
        api.expenses.getDashboard(),
        api.billing.getCashierSummary().catch(() => null)
      ]);
      const cats = catRes?.data || [];
      setCategories(cats);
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
    return subscribeRealtime(['expense.updated'], () => {
      loadData();
    });
  }, [subscribeRealtime, loadData]);

  const expenses = dashboard?.expenses || [];
  const todayStr = new Date().toISOString().slice(0, 10);
  const todaysExpenses = expenses.filter((e) => String(e.incurred_date || e.expense_date || '').slice(0, 10) === todayStr);
  const pendingApproval = expenses.filter((e) => e.approval_status === 'PENDING_APPROVAL');

  const handleSubmitExpense = async (e) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const amt = Number(form.amount);
      const initialPaid = form.payNow
        ? (form.paidAmount !== '' ? Number(form.paidAmount) : amt)
        : 0;
      const payMap = PAYMENT_MODE_MAP[form.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      const res = await api.expenses.create(
        {
          categoryId: form.categoryId,
          description: form.title,
          amount: amt,
          incurredDate: form.expenseDate,
          vendorPayee: form.vendorName || null,
          referenceNumber: form.invoiceReference || null,
          notes: form.notes || null,
          paymentMethod: initialPaid > 0 ? payMap.paymentMethod : 'CASH',
          paymentSource: initialPaid > 0 ? payMap.paymentSource : 'POS_CASH_DRAWER',
          paymentAmount: initialPaid > 0 ? initialPaid : null
        },
        generateUUID()
      );
      const savedId = res?.data?.id;
      if (savedId && form.attachmentFile) {
        await api.expenses.uploadAttachment(savedId, form.attachmentFile);
      }
      setNotice(`Expense ${res?.data?.expense_number || ''} recorded.`);
      setForm((prev) => ({
        ...prev,
        title: '',
        amount: '',
        vendorName: '',
        invoiceReference: '',
        paidAmount: '',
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

  const handleRecordPayment = async (e) => {
    e.preventDefault();
    if (!paymentExpense) return;
    setPaying(true);
    setError(null);
    setNotice(null);
    try {
      const payMap = PAYMENT_MODE_MAP[paymentForm.paymentMethod] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      await api.expenses.recordPayment(
        paymentExpense.id,
        {
          amount: Number(paymentForm.amount),
          paymentMethod: payMap.paymentMethod,
          paymentSource: payMap.paymentSource,
          referenceNumber: paymentForm.referenceNumber || null,
          notes: paymentForm.notes || null
        },
        generateUUID()
      );
      setNotice(`Payment recorded for ${paymentExpense.expense_number}.`);
      setPaymentExpense(null);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to record payment.');
    } finally {
      setPaying(false);
    }
  };

  const activeRows =
    subTab === 'today' ? todaysExpenses : subTab === 'pending' ? pendingApproval : expenses;

  return (
    <div style={{ padding: '20px', maxWidth: '1160px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700 }}>Cashier Daily Expenses &amp; Cash Drawer</h2>
          <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>
            Record daily operational expenses, track approvals, and reconcile POS cash drawer outflows.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={loadData} disabled={loading}>Refresh</Button>
      </div>

      {error && <Alert variant="danger" onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* Shift Cash Drawer Reconciliation Summary */}
      {shiftSummary && (
        <div className="saas-card" style={{ padding: '14px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '12px' }}>
          <div>
            <div className="text-xs text-muted">Shift Status</div>
            <div style={{ fontWeight: 700 }}>{shiftSummary.shift ? 'OPEN' : 'NO OPEN SHIFT'}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Opening Float</div>
            <div style={{ fontWeight: 700 }}>{fmtCurrency(shiftSummary.opening_float)}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Cash Sales</div>
            <div style={{ fontWeight: 700 }}>{fmtCurrency(shiftSummary.cash?.total_collected)}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Cash Refunds</div>
            <div style={{ fontWeight: 700 }}>-{fmtCurrency(shiftSummary.refunds?.total_refunded)}</div>
          </div>
          <div>
            <div className="text-xs text-muted">Drawer Expense Outflow</div>
            <div style={{ fontWeight: 700, color: 'var(--color-danger, #b91c1c)' }}>
              -{fmtCurrency(shiftSummary.drawer_expenses?.total_outflow)}
            </div>
          </div>
          <div>
            <div className="text-xs text-muted">Expected Cash in Drawer</div>
            <div style={{ fontWeight: 700, fontSize: '1.1rem', color: 'var(--color-primary, #0f766e)' }}>
              {fmtCurrency(shiftSummary.expected_cash_in_drawer)}
            </div>
          </div>
        </div>
      )}

      {/* Navigation Tabs */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
        {[
          { id: 'record', label: 'Record Expense' },
          { id: 'today', label: `Today's Expenses (${todaysExpenses.length})` },
          { id: 'pending', label: `Pending Approval (${pendingApproval.length})` },
          { id: 'history', label: `My Expense History (${expenses.length})` }
        ].map((t) => (
          <button
            key={t.id}
            type="button"
            className={`ui-btn ${subTab === t.id ? 'ui-btn--primary' : 'ui-btn--outline'} ui-btn--sm`}
            onClick={() => setSubTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Record Expense Form */}
      {subTab === 'record' && (
        <div className="saas-card" style={{ padding: '18px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '1rem', fontWeight: 700 }}>Record Daily Expense</h3>
          {categories.length === 0 ? (
            <Alert variant="warning">
              No cashier-allowed expense categories are active yet. Ask an Admin to configure expense categories.
            </Alert>
          ) : (
            <form onSubmit={handleSubmitExpense} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
              <div>
                <label className="ui-label">Category *</label>
                <select
                  className="ui-input"
                  required
                  value={form.categoryId}
                  onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))}
                >
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="ui-label">Title / Item *</label>
                <input
                  type="text"
                  className="ui-input"
                  required
                  placeholder="e.g. Ice cubes, Cleaning supplies"
                  value={form.title}
                  onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
                />
              </div>
              <div>
                <label className="ui-label">Amount (₹) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  className="ui-input"
                  required
                  value={form.amount}
                  onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))}
                />
              </div>
              <div>
                <label className="ui-label">Expense Date *</label>
                <input
                  type="date"
                  className="ui-input"
                  required
                  value={form.expenseDate}
                  onChange={(e) => setForm((f) => ({ ...f, expenseDate: e.target.value }))}
                />
              </div>
              <div>
                <label className="ui-label">Vendor / Payee</label>
                <input
                  type="text"
                  className="ui-input"
                  value={form.vendorName}
                  onChange={(e) => setForm((f) => ({ ...f, vendorName: e.target.value }))}
                />
              </div>
              <div>
                <label className="ui-label">Payment Mode</label>
                <select
                  className="ui-input"
                  value={form.paymentMode}
                  onChange={(e) => setForm((f) => ({ ...f, paymentMode: e.target.value }))}
                >
                  {PAYMENT_MODES.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', paddingTop: '20px' }}>
                <input
                  id="cashier-pay-now"
                  type="checkbox"
                  checked={form.payNow}
                  onChange={(e) => setForm((f) => ({ ...f, payNow: e.target.checked }))}
                />
                <label htmlFor="cashier-pay-now" style={{ fontSize: '0.875rem', fontWeight: 600 }}>Pay Now</label>
              </div>
              {form.payNow && (
                <div>
                  <label className="ui-label">Paid Amount (blank = full)</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    className="ui-input"
                    placeholder={form.amount || '0.00'}
                    value={form.paidAmount}
                    onChange={(e) => setForm((f) => ({ ...f, paidAmount: e.target.value }))}
                  />
                </div>
              )}
              <div style={{ gridColumn: '1 / -1' }}>
                <label className="ui-label">Notes</label>
                <input
                  type="text"
                  className="ui-input"
                  value={form.notes}
                  onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
                />
              </div>
              <div style={{ gridColumn: '1 / -1', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <input
                  type="file"
                  accept="image/*,.pdf"
                  onChange={(e) => setForm((f) => ({ ...f, attachmentFile: e.target.files?.[0] || null }))}
                />
                <Button type="submit" variant="primary" loading={submitting}>Submit Expense</Button>
              </div>
            </form>
          )}
        </div>
      )}

      {/* List Views */}
      {subTab !== 'record' && (
        <div className="saas-card" style={{ padding: '16px', overflowX: 'auto' }}>
          <table className="saas-table">
            <thead>
              <tr>
                <th>Expense #</th>
                <th>Date</th>
                <th>Title</th>
                <th>Category</th>
                <th>Amount</th>
                <th>Paid</th>
                <th>Approval</th>
                <th>Payment</th>
                <th>Action</th>
              </tr>
            </thead>
            <tbody>
              {activeRows.length === 0 ? (
                <tr><td colSpan="9" className="text-center text-muted">No expenses found.</td></tr>
              ) : (
                activeRows.map((exp) => {
                  const remaining = Math.max(0, Number(exp.amount || 0) - Number(exp.paid_amount || 0));
                  return (
                    <tr key={exp.id}>
                      <td><strong>{exp.expense_number}</strong></td>
                      <td>{String(exp.incurred_date || exp.expense_date || '').slice(0, 10)}</td>
                      <td>{exp.description || exp.title}</td>
                      <td>{exp.category_name_snapshot || exp.category_name}</td>
                      <td><strong>{fmtCurrency(exp.amount)}</strong></td>
                      <td>{fmtCurrency(exp.paid_amount)}</td>
                      <td><span className={APPROVAL_BADGE[exp.approval_status] || 'ui-badge'}>{exp.approval_status}</span></td>
                      <td><span className={PAYMENT_BADGE[exp.payment_status] || 'ui-badge'}>{exp.payment_status}</span></td>
                      <td>
                        {remaining > 0 && exp.approval_status !== 'REJECTED' && (
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() => {
                              setPaymentExpense(exp);
                              setPaymentForm({
                                amount: remaining.toFixed(2),
                                paymentMethod: 'POS_CASH_DRAWER',
                                referenceNumber: '',
                                notes: ''
                              });
                            }}
                          >
                            Pay
                          </Button>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Payment Modal */}
      <Modal
        isOpen={Boolean(paymentExpense)}
        onClose={() => setPaymentExpense(null)}
        title={paymentExpense ? `Pay Expense — ${paymentExpense.expense_number}` : 'Pay Expense'}
        footer={
          <>
            <Button variant="outline" onClick={() => setPaymentExpense(null)}>Cancel</Button>
            <Button variant="primary" onClick={handleRecordPayment} loading={paying}>Record Payment</Button>
          </>
        }
      >
        {paymentExpense && (
          <form onSubmit={handleRecordPayment} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div><strong>{paymentExpense.title}</strong></div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label className="ui-label">Amount (₹) *</label>
                <input
                  type="number"
                  step="0.01"
                  min="0.01"
                  className="ui-input"
                  required
                  value={paymentForm.amount}
                  onChange={(e) => setPaymentForm((f) => ({ ...f, amount: e.target.value }))}
                />
              </div>
              <div>
                <label className="ui-label">Payment Mode *</label>
                <select
                  className="ui-input"
                  value={paymentForm.paymentMethod}
                  onChange={(e) => setPaymentForm((f) => ({ ...f, paymentMethod: e.target.value }))}
                >
                  {PAYMENT_MODES.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
            </div>
            <div>
              <label className="ui-label">Reference / Notes</label>
              <input
                type="text"
                className="ui-input"
                value={paymentForm.notes}
                onChange={(e) => setPaymentForm((f) => ({ ...f, notes: e.target.value }))}
              />
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
