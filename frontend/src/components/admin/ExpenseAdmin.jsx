import React, { useState, useEffect, useCallback } from 'react';
import { api, generateUUID } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Alert } from '../common/Alert';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const fmtDateTime = (d) => {
  if (!d) return '—';
  const dt = new Date(d);
  if (Number.isNaN(dt.getTime())) return String(d);
  return dt.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
};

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

const EXPENSE_CLASSES = [
  'OPERATING',
  'RENT',
  'UTILITY',
  'MAINTENANCE',
  'PAYROLL',
  'MARKETING',
  'OTHER'
];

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

export function ExpenseAdmin({ initialSubTab = 'dashboard' }) {
  const { subscribe: subscribeRealtime } = useRealtime();
  const [subTab, setSubTab] = useState(initialSubTab);

  useEffect(() => {
    setSubTab(initialSubTab || 'dashboard');
  }, [initialSubTab]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [dashboard, setDashboard] = useState(null);
  const [categories, setCategories] = useState([]);
  const [schedules, setSchedules] = useState([]);

  // Filters
  const [filters, setFilters] = useState({
    startDate: '',
    endDate: '',
    categoryId: '',
    approvalStatus: '',
    paymentStatus: '',
    paymentMethod: '',
    search: ''
  });

  // Add / Edit Expense Modal
  const [expenseModalOpen, setExpenseModalOpen] = useState(false);
  const [editingExpense, setEditingExpense] = useState(null);
  const [expenseForm, setExpenseForm] = useState({
    categoryId: '',
    title: '',
    amount: '',
    expenseDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    invoiceReference: '',
    paymentMode: 'POS_CASH_DRAWER',
    paidAmount: '',
    payNow: true,
    notes: '',
    attachmentFile: null
  });
  const [savingExpense, setSavingExpense] = useState(false);

  // Payment Modal
  const [paymentModalExpense, setPaymentModalExpense] = useState(null);
  const [paymentForm, setPaymentForm] = useState({
    amount: '',
    paymentMethod: 'POS_CASH_DRAWER',
    referenceNumber: '',
    notes: ''
  });
  const [savingPayment, setSavingPayment] = useState(false);

  // Category Modal
  const [catModalOpen, setCatModalOpen] = useState(false);
  const [editingCat, setEditingCat] = useState(null);
  const [catForm, setCatForm] = useState({
    name: '',
    code: '',
    description: '',
    parentId: '',
    expenseClass: 'OPERATING',
    cashierAllowed: true,
    requiresApproval: false,
    autoApproveLimit: '',
    isActive: true
  });

  // Recurring Modal
  const [recModalOpen, setRecModalOpen] = useState(false);
  const [recForm, setRecForm] = useState({
    categoryId: '',
    title: '',
    amount: '',
    frequency: 'MONTHLY',
    nextDueDate: new Date().toISOString().slice(0, 10),
    vendorName: '',
    notes: ''
  });

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const cleanFilters = Object.fromEntries(
        Object.entries(filters).filter(([, v]) => v !== '' && v !== null && v !== undefined)
      );
      const [dashRes, catRes, recRes] = await Promise.all([
        api.expenses.getDashboard(cleanFilters),
        api.expenses.listCategories(),
        api.expenses.listRecurring()
      ]);
      setDashboard(dashRes?.data || dashRes);
      setCategories(catRes?.data || []);
      setSchedules(recRes?.data || []);
    } catch (err) {
      setError(err?.message || 'Failed to load expense data.');
    } finally {
      setLoading(false);
    }
  }, [filters]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    return subscribeRealtime(['expense.updated'], () => {
      loadData();
    });
  }, [subscribeRealtime, loadData]);

  const activeCategories = categories.filter((c) => c.is_active);
  const expenses = dashboard?.expenses || [];
  const summary = dashboard?.summary || {};
  const pendingApprovals = expenses.filter((e) => e.approval_status === 'PENDING_APPROVAL');

  const openAddExpense = () => {
    setEditingExpense(null);
    setExpenseForm({
      categoryId: activeCategories[0]?.id || '',
      title: '',
      amount: '',
      expenseDate: new Date().toISOString().slice(0, 10),
      vendorName: '',
      invoiceReference: '',
      paymentMode: 'POS_CASH_DRAWER',
      paidAmount: '',
      payNow: true,
      notes: '',
      attachmentFile: null
    });
    setExpenseModalOpen(true);
  };

  const openEditExpense = (exp) => {
    setEditingExpense(exp);
    setExpenseForm({
      categoryId: exp.category_id || '',
      title: exp.title || '',
      amount: String(exp.amount || ''),
      expenseDate: exp.expense_date ? String(exp.expense_date).slice(0, 10) : new Date().toISOString().slice(0, 10),
      vendorName: exp.vendor_name || '',
      invoiceReference: exp.invoice_reference || '',
      paymentMode: 'POS_CASH_DRAWER',
      paidAmount: '',
      payNow: false,
      notes: exp.notes || '',
      attachmentFile: null
    });
    setExpenseModalOpen(true);
  };

  const handleSaveExpense = async (e) => {
    e.preventDefault();
    setSavingExpense(true);
    setError(null);
    setNotice(null);
    try {
      let savedId = null;
      if (editingExpense) {
        const res = await api.expenses.correct(editingExpense.id, {
          categoryId: expenseForm.categoryId,
          description: expenseForm.title,
          amount: Number(expenseForm.amount),
          incurredDate: expenseForm.expenseDate,
          vendorPayee: expenseForm.vendorName || null,
          referenceNumber: expenseForm.invoiceReference || null,
          notes: expenseForm.notes || null
        });
        savedId = res?.data?.id || editingExpense.id;
        setNotice('Expense updated.');
      } else {
        const amt = Number(expenseForm.amount);
        const initialPaid = expenseForm.payNow
          ? (expenseForm.paidAmount !== '' ? Number(expenseForm.paidAmount) : amt)
          : 0;
        const payMap = PAYMENT_MODE_MAP[expenseForm.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
        const res = await api.expenses.create(
          {
            categoryId: expenseForm.categoryId,
            description: expenseForm.title,
            amount: amt,
            incurredDate: expenseForm.expenseDate,
            vendorPayee: expenseForm.vendorName || null,
            referenceNumber: expenseForm.invoiceReference || null,
            notes: expenseForm.notes || null,
            paymentMethod: initialPaid > 0 ? payMap.paymentMethod : 'CASH',
            paymentSource: initialPaid > 0 ? payMap.paymentSource : 'POS_CASH_DRAWER',
            paymentAmount: initialPaid > 0 ? initialPaid : null
          },
          generateUUID()
        );
        savedId = res?.data?.id;
        setNotice('Expense recorded successfully.');
      }
      if (savedId && expenseForm.attachmentFile) {
        await api.expenses.uploadAttachment(savedId, expenseForm.attachmentFile);
      }
      setExpenseModalOpen(false);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to save expense.');
    } finally {
      setSavingExpense(false);
    }
  };

  const handleReviewExpense = async (exp, action) => {
    let reason = null;
    if (action === 'REJECT') {
      reason = window.prompt(`Reason for rejecting "${exp.title}" (${exp.expense_number}):`);
      if (!reason || !reason.trim()) return;
    }
    setError(null);
    setNotice(null);
    try {
      const decision = action === 'APPROVE' ? 'APPROVED' : 'REJECTED';
      await api.expenses.review(exp.id, { decision, reason });
      setNotice(`Expense ${exp.expense_number} ${action === 'APPROVE' ? 'approved' : 'rejected'}.`);
      await loadData();
    } catch (err) {
      setError(err?.message || `Failed to ${action.toLowerCase()} expense.`);
    }
  };

  const openPaymentModal = (exp) => {
    const remaining = Math.max(0, Number(exp.amount || 0) - Number(exp.paid_amount || 0));
    setPaymentModalExpense(exp);
    setPaymentForm({
      amount: remaining > 0 ? remaining.toFixed(2) : '',
      paymentMethod: 'POS_CASH_DRAWER',
      referenceNumber: '',
      notes: ''
    });
  };

  const handleRecordPayment = async (e) => {
    e.preventDefault();
    if (!paymentModalExpense) return;
    setSavingPayment(true);
    setError(null);
    setNotice(null);
    try {
      const payMap = PAYMENT_MODE_MAP[paymentForm.paymentMethod] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      await api.expenses.recordPayment(
        paymentModalExpense.id,
        {
          amount: Number(paymentForm.amount),
          paymentMethod: payMap.paymentMethod,
          paymentSource: payMap.paymentSource,
          referenceNumber: paymentForm.referenceNumber || null,
          notes: paymentForm.notes || null
        },
        generateUUID()
      );
      setNotice(`Payment recorded for ${paymentModalExpense.expense_number}.`);
      setPaymentModalExpense(null);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to record payment.');
    } finally {
      setSavingPayment(false);
    }
  };

  const handleSeedStarter = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.expenses.seedStarterCategories();
      const count = Array.isArray(res?.data) ? res.data.length : (res?.data?.insertedCount ?? 0);
      setNotice(`Starter expense categories imported (${count} total).`);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to import starter categories.');
    }
  };

  const openAddCategory = () => {
    setEditingCat(null);
    setCatForm({
      name: '',
      code: '',
      description: '',
      parentId: '',
      expenseClass: 'OPERATING',
      cashierAllowed: true,
      requiresApproval: false,
      autoApproveLimit: '',
      isActive: true
    });
    setCatModalOpen(true);
  };

  const openEditCategory = (cat) => {
    setEditingCat(cat);
    setCatForm({
      name: cat.name || '',
      code: cat.code || '',
      description: cat.description || '',
      parentId: cat.parent_id || '',
      expenseClass: cat.expense_class || 'OPERATING',
      cashierAllowed: Boolean(cat.cashier_allowed),
      requiresApproval: Boolean(cat.requires_approval),
      autoApproveLimit: cat.auto_approve_limit != null ? String(cat.auto_approve_limit) : '',
      isActive: Boolean(cat.is_active)
    });
    setCatModalOpen(true);
  };

  const handleSaveCategory = async (e) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      const autoCode = (catForm.code || catForm.name || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]+/g, '_')
        .replace(/^_|_$/g, '');
      const payload = {
        name: catForm.name,
        code: autoCode,
        description: catForm.description || null,
        parentId: catForm.parentId || null,
        expenseClass: catForm.expenseClass,
        cashierAllowed: catForm.cashierAllowed,
        requiresApproval: catForm.requiresApproval,
        autoApproveLimit: catForm.autoApproveLimit !== '' ? Number(catForm.autoApproveLimit) : null,
        isActive: catForm.isActive
      };
      if (editingCat) {
        await api.expenses.updateCategory(editingCat.id, payload);
        setNotice('Expense category updated.');
      } else {
        await api.expenses.createCategory(payload);
        setNotice('Expense category created.');
      }
      setCatModalOpen(false);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to save category.');
    }
  };

  const handleSaveRecurring = async (e) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    try {
      await api.expenses.createRecurring({
        categoryId: recForm.categoryId,
        title: recForm.title,
        expectedAmount: Number(recForm.amount),
        frequency: recForm.frequency,
        nextDueDate: recForm.nextDueDate,
        vendorPayee: recForm.vendorName || null,
        description: recForm.notes || null
      });
      setNotice('Recurring schedule created.');
      setRecModalOpen(false);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to create recurring schedule.');
    }
  };

  const handleGenerateDue = async () => {
    setError(null);
    setNotice(null);
    try {
      const res = await api.expenses.generateDueRecurring();
      const count = Array.isArray(res?.data) ? res.data.length : (res?.data?.generatedCount ?? 0);
      setNotice(`Generated ${count} due recurring expense draft(s).`);
      await loadData();
    } catch (err) {
      setError(err?.message || 'Failed to generate due recurring drafts.');
    }
  };

  const handleDownloadAttachment = async (exp) => {
    try {
      const blob = await api.expenses.downloadAttachment(exp.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = exp.attachment_name || `${exp.expense_number}-receipt`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err?.message || 'Failed to download receipt attachment.');
    }
  };

  const exportCsv = () => {
    const header = ['Expense #', 'Date', 'Title', 'Category', 'Vendor', 'Amount', 'Paid', 'Approval Status', 'Payment Status'];
    const rows = expenses.map((e) => [
      e.expense_number,
      String(e.expense_date || '').slice(0, 10),
      `"${String(e.title || '').replace(/"/g, '""')}"`,
      `"${String(e.category_name_snapshot || e.category_name || '').replace(/"/g, '""')}"`,
      `"${String(e.vendor_name || '').replace(/"/g, '""')}"`,
      Number(e.amount || 0).toFixed(2),
      Number(e.paid_amount || 0).toFixed(2),
      e.approval_status,
      e.payment_status
    ]);
    const csv = [header.join(','), ...rows.map((r) => r.join(','))].join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `expenses-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {error && <Alert variant="danger" onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* Sub-navigation */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          {[
            { id: 'dashboard', label: 'Expense Dashboard' },
            { id: 'categories', label: 'Categories & Policies' },
            { id: 'approvals', label: `Pending Approvals (${pendingApprovals.length})` },
            { id: 'recurring', label: 'Recurring Schedules' },
            { id: 'reports', label: 'Daily & Monthly Reports' }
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
        <div style={{ display: 'flex', gap: '8px' }}>
          <Button variant="outline" size="sm" onClick={exportCsv}>Export CSV</Button>
          <Button variant="primary" size="sm" onClick={openAddExpense}>+ Add Expense</Button>
        </div>
      </div>

      {/* KPI Cards */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(175px, 1fr))', gap: '12px' }}>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">Today&apos;s Expenses</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{fmtCurrency(summary.todayApprovedTotal)}</div>
        </div>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">This Month (MTD)</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{fmtCurrency(summary.monthApprovedTotal)}</div>
        </div>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">Unpaid / Payable</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px', color: 'var(--color-warning, #b45309)' }}>
            {fmtCurrency(summary.outstandingLiability)}
          </div>
        </div>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">Pending Approval</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{summary.pendingApprovalCount || 0}</div>
        </div>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">Total Paid (Approved)</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{fmtCurrency(summary.totalPaidApproved)}</div>
        </div>
        <div className="saas-card" style={{ padding: '14px' }}>
          <div className="text-xs text-muted">Supplier Payments (Separate)</div>
          <div style={{ fontSize: '1.25rem', fontWeight: 700, marginTop: '4px' }}>{fmtCurrency(summary.supplierPaymentsMonthTotal)}</div>
        </div>
      </div>

      {/* 1. DASHBOARD */}
      {subTab === 'dashboard' && (
        <div className="saas-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
            <input
              type="text"
              className="ui-input"
              placeholder="Search title, # or vendor..."
              value={filters.search}
              onChange={(e) => setFilters((f) => ({ ...f, search: e.target.value }))}
            />
            <input
              type="date"
              className="ui-input"
              value={filters.startDate}
              onChange={(e) => setFilters((f) => ({ ...f, startDate: e.target.value }))}
            />
            <input
              type="date"
              className="ui-input"
              value={filters.endDate}
              onChange={(e) => setFilters((f) => ({ ...f, endDate: e.target.value }))}
            />
            <select
              className="ui-input"
              value={filters.categoryId}
              onChange={(e) => setFilters((f) => ({ ...f, categoryId: e.target.value }))}
            >
              <option value="">All Categories</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
            <select
              className="ui-input"
              value={filters.approvalStatus}
              onChange={(e) => setFilters((f) => ({ ...f, approvalStatus: e.target.value }))}
            >
              <option value="">All Approvals</option>
              <option value="AUTO_APPROVED">Auto-Approved</option>
              <option value="APPROVED">Approved</option>
              <option value="PENDING_APPROVAL">Pending Approval</option>
              <option value="REJECTED">Rejected</option>
            </select>
            <select
              className="ui-input"
              value={filters.paymentStatus}
              onChange={(e) => setFilters((f) => ({ ...f, paymentStatus: e.target.value }))}
            >
              <option value="">All Payment Statuses</option>
              <option value="PAID">Paid</option>
              <option value="PARTIALLY_PAID">Partially Paid</option>
              <option value="UNPAID">Unpaid</option>
            </select>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="saas-table">
              <thead>
                <tr>
                  <th>Expense #</th>
                  <th>Date</th>
                  <th>Title / Vendor</th>
                  <th>Category</th>
                  <th>Amount</th>
                  <th>Paid</th>
                  <th>Approval</th>
                  <th>Payment</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {loading && expenses.length === 0 ? (
                  <tr><td colSpan="9" className="text-center text-muted">Loading expenses...</td></tr>
                ) : expenses.length === 0 ? (
                  <tr><td colSpan="9" className="text-center text-muted">No expenses found.</td></tr>
                ) : (
                  expenses.map((exp) => {
                    const remaining = Math.max(0, Number(exp.amount || 0) - Number(exp.paid_amount || 0));
                    return (
                      <tr key={exp.id}>
                        <td><strong>{exp.expense_number}</strong></td>
                        <td>{String(exp.incurred_date || exp.expense_date || '').slice(0, 10)}</td>
                        <td>
                          <div>{exp.description || exp.title}</div>
                          {(exp.vendor_payee || exp.vendor_name) && <div className="text-xs text-muted">{exp.vendor_payee || exp.vendor_name}</div>}
                        </td>
                        <td>{exp.category_name_snapshot || exp.category_name}</td>
                        <td><strong>{fmtCurrency(exp.amount)}</strong></td>
                        <td>
                          {fmtCurrency(exp.paid_amount)}
                          {remaining > 0 && <div className="text-xs text-muted">Due: {fmtCurrency(remaining)}</div>}
                        </td>
                        <td>
                          <span className={APPROVAL_BADGE[exp.approval_status] || 'ui-badge'}>
                            {exp.approval_status}
                          </span>
                        </td>
                        <td>
                          <span className={PAYMENT_BADGE[exp.payment_status] || 'ui-badge'}>
                            {exp.payment_status}
                          </span>
                        </td>
                        <td style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                          {remaining > 0 && exp.approval_status !== 'REJECTED' && (
                            <Button variant="primary" size="sm" onClick={() => openPaymentModal(exp)}>Pay</Button>
                          )}
                          <Button variant="outline" size="sm" onClick={() => openEditExpense(exp)}>Edit</Button>
                          {exp.attachment_path && (
                            <Button variant="outline" size="sm" onClick={() => handleDownloadAttachment(exp)}>Receipt</Button>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 2. CATEGORIES & POLICIES */}
      {subTab === 'categories' && (
        <div className="saas-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Expense Categories &amp; Policies</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>
                Configure categories, subcategories, cashier permissions, approval limits, and receipt rules.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button variant="outline" size="sm" onClick={handleSeedStarter}>Import Starter Categories</Button>
              <Button variant="primary" size="sm" onClick={openAddCategory}>+ Add Category</Button>
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="saas-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Type</th>
                  <th>Cashier Allowed</th>
                  <th>Approval Rule</th>
                  <th>Receipt Required</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {categories.length === 0 ? (
                  <tr>
                    <td colSpan="7" className="text-center text-muted">
                      No categories configured yet. Click &quot;Import Starter Categories&quot; or &quot;+ Add Category&quot;.
                    </td>
                  </tr>
                ) : (
                  categories.map((c) => (
                    <tr key={c.id}>
                      <td>
                        <strong>{c.name}</strong>
                        {c.description && <div className="text-xs text-muted">{c.description}</div>}
                      </td>
                      <td>{c.expense_class}</td>
                      <td>{c.cashier_allowed ? 'Yes' : 'Admin Only'}</td>
                      <td>
                        {c.requires_approval
                          ? c.auto_approve_limit != null
                            ? `Auto ≤ ${fmtCurrency(c.auto_approve_limit)}`
                            : 'Always Required'
                          : 'Auto-Approved'}
                      </td>
                      <td>{c.requires_receipt ? 'Yes' : 'Optional'}</td>
                      <td>
                        <span className={`ui-badge ${c.is_active ? 'ui-badge--success' : 'ui-badge--neutral'}`}>
                          {c.is_active ? 'Active' : 'Inactive'}
                        </span>
                      </td>
                      <td>
                        <Button variant="outline" size="sm" onClick={() => openEditCategory(c)}>Edit</Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 3. PENDING APPROVALS */}
      {subTab === 'approvals' && (
        <div className="saas-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Pending Expense Approvals</h3>
          <div style={{ overflowX: 'auto' }}>
            <table className="saas-table">
              <thead>
                <tr>
                  <th>Expense #</th>
                  <th>Date</th>
                  <th>Title / Vendor</th>
                  <th>Category</th>
                  <th>Amount</th>
                  <th>Submitted By</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {pendingApprovals.length === 0 ? (
                  <tr><td colSpan="7" className="text-center text-muted">No pending approvals.</td></tr>
                ) : (
                  pendingApprovals.map((exp) => (
                    <tr key={exp.id}>
                      <td><strong>{exp.expense_number}</strong></td>
                      <td>{fmtDateTime(exp.created_at)}</td>
                      <td>{exp.description || exp.title} {(exp.vendor_payee || exp.vendor_name) ? `(${exp.vendor_payee || exp.vendor_name})` : ''}</td>
                      <td>{exp.category_name_snapshot || exp.category_name}</td>
                      <td><strong>{fmtCurrency(exp.amount)}</strong></td>
                      <td>{exp.recorded_by_name || 'Staff'}</td>
                      <td style={{ display: 'flex', gap: '6px' }}>
                        <Button variant="primary" size="sm" onClick={() => handleReviewExpense(exp, 'APPROVE')}>Approve</Button>
                        <Button variant="danger" size="sm" onClick={() => handleReviewExpense(exp, 'REJECT')}>Reject</Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 4. RECURRING SCHEDULES */}
      {subTab === 'recurring' && (
        <div className="saas-card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1rem', fontWeight: 700 }}>Recurring Expense Schedules</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>
                Rent, electricity, internet, and fixed monthly obligations.
              </p>
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <Button variant="outline" size="sm" onClick={handleGenerateDue}>Generate Due Drafts</Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setRecForm({
                    categoryId: activeCategories[0]?.id || '',
                    title: '',
                    amount: '',
                    frequency: 'MONTHLY',
                    nextDueDate: new Date().toISOString().slice(0, 10),
                    vendorName: '',
                    notes: ''
                  });
                  setRecModalOpen(true);
                }}
              >
                + New Schedule
              </Button>
            </div>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="saas-table">
              <thead>
                <tr>
                  <th>Title</th>
                  <th>Category</th>
                  <th>Amount</th>
                  <th>Frequency</th>
                  <th>Next Due Date</th>
                  <th>Vendor</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {schedules.length === 0 ? (
                  <tr><td colSpan="7" className="text-center text-muted">No recurring schedules configured.</td></tr>
                ) : (
                  schedules.map((s) => (
                    <tr key={s.id}>
                      <td><strong>{s.title}</strong></td>
                      <td>{s.category_name}</td>
                      <td>{fmtCurrency(s.amount)}</td>
                      <td>{s.frequency}</td>
                      <td>{String(s.next_due_date || '').slice(0, 10)}</td>
                      <td>{s.vendor_name || '—'}</td>
                      <td>
                        <span className={`ui-badge ${s.is_active ? 'ui-badge--success' : 'ui-badge--neutral'}`}>
                          {s.is_active ? 'Active' : 'Paused'}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* 5. DAILY & MONTHLY REPORTS */}
      {subTab === 'reports' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '16px' }}>
          <div className="saas-card" style={{ padding: '16px' }}>
            <h4 style={{ margin: '0 0 10px', fontSize: '0.95rem', fontWeight: 700 }}>Category-Wise Breakdown</h4>
            <table className="saas-table">
              <thead>
                <tr><th>Category</th><th>Count</th><th>Total</th></tr>
              </thead>
              <tbody>
                {(dashboard?.byCategory || []).length === 0 ? (
                  <tr><td colSpan="3" className="text-center text-muted">No data.</td></tr>
                ) : (
                  dashboard.byCategory.map((r, i) => (
                    <tr key={i}>
                      <td>{r.category_name}</td>
                      <td>{r.count}</td>
                      <td>{fmtCurrency(r.total_amount)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="saas-card" style={{ padding: '16px' }}>
            <h4 style={{ margin: '0 0 10px', fontSize: '0.95rem', fontWeight: 700 }}>Payment Mode Breakdown</h4>
            <table className="saas-table">
              <thead>
                <tr><th>Payment Mode</th><th>Source</th><th>Payments</th><th>Total Paid</th></tr>
              </thead>
              <tbody>
                {(dashboard?.byPaymentMethod || []).length === 0 ? (
                  <tr><td colSpan="4" className="text-center text-muted">No payments recorded.</td></tr>
                ) : (
                  dashboard.byPaymentMethod.map((r, i) => (
                    <tr key={i}>
                      <td>{r.payment_method}</td>
                      <td>{r.payment_source}</td>
                      <td>{r.count}</td>
                      <td>{fmtCurrency(r.total_paid)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          <div className="saas-card" style={{ padding: '16px', gridColumn: '1 / -1' }}>
            <h4 style={{ margin: '0 0 10px', fontSize: '0.95rem', fontWeight: 700 }}>Outlet-Wise Breakdown</h4>
            <table className="saas-table">
              <thead>
                <tr><th>Outlet</th><th>Entries</th><th>Total Expense</th></tr>
              </thead>
              <tbody>
                {(dashboard?.byOutlet || []).length === 0 ? (
                  <tr><td colSpan="3" className="text-center text-muted">No outlet breakdown data.</td></tr>
                ) : (
                  dashboard.byOutlet.map((r, i) => (
                    <tr key={i}>
                      <td>{r.outlet_name}</td>
                      <td>{r.count}</td>
                      <td>{fmtCurrency(r.total_amount)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ADD / EDIT EXPENSE MODAL */}
      <Modal
        isOpen={expenseModalOpen}
        onClose={() => setExpenseModalOpen(false)}
        title={editingExpense ? `Edit Expense: ${editingExpense.expense_number}` : 'Add Restaurant Expense'}
        footer={
          <>
            <Button variant="outline" onClick={() => setExpenseModalOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={handleSaveExpense} loading={savingExpense}>
              {editingExpense ? 'Save Correction' : 'Save Expense'}
            </Button>
          </>
        }
      >
        <form onSubmit={handleSaveExpense} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label className="ui-label">Category *</label>
            <select
              className="ui-input"
              required
              value={expenseForm.categoryId}
              onChange={(e) => setExpenseForm((f) => ({ ...f, categoryId: e.target.value }))}
            >
              <option value="">Select category...</option>
              {activeCategories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="ui-label">Title / Description *</label>
            <input
              type="text"
              className="ui-input"
              required
              placeholder="e.g. Milk & Ice Delivery, Monthly Shop Rent"
              value={expenseForm.title}
              onChange={(e) => setExpenseForm((f) => ({ ...f, title: e.target.value }))}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                className="ui-input"
                required
                value={expenseForm.amount}
                onChange={(e) => setExpenseForm((f) => ({ ...f, amount: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Expense Date *</label>
              <input
                type="date"
                className="ui-input"
                required
                value={expenseForm.expenseDate}
                onChange={(e) => setExpenseForm((f) => ({ ...f, expenseDate: e.target.value }))}
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label className="ui-label">Vendor / Payee</label>
              <input
                type="text"
                className="ui-input"
                value={expenseForm.vendorName}
                onChange={(e) => setExpenseForm((f) => ({ ...f, vendorName: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Bill / Invoice Ref</label>
              <input
                type="text"
                className="ui-input"
                value={expenseForm.invoiceReference}
                onChange={(e) => setExpenseForm((f) => ({ ...f, invoiceReference: e.target.value }))}
              />
            </div>
          </div>
          {!editingExpense && (
            <div style={{ padding: '10px', borderRadius: '8px', background: 'var(--color-bg-subtle, #f8fafc)', display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '8px', fontSize: '0.875rem', fontWeight: 600 }}>
                <input
                  type="checkbox"
                  checked={expenseForm.payNow}
                  onChange={(e) => setExpenseForm((f) => ({ ...f, payNow: e.target.checked }))}
                />
                Record payment immediately (uncheck to save as Unpaid / Pay Later)
              </label>
              {expenseForm.payNow && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
                  <div>
                    <label className="ui-label">Payment Mode</label>
                    <select
                      className="ui-input"
                      value={expenseForm.paymentMode}
                      onChange={(e) => setExpenseForm((f) => ({ ...f, paymentMode: e.target.value }))}
                    >
                      {[
                        { value: 'POS_CASH_DRAWER', label: 'POS Cash Drawer' },
                        { value: 'PETTY_CASH', label: 'Petty Cash' },
                        { value: 'UPI', label: 'UPI' },
                        { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
                        { value: 'CARD', label: 'Card' }
                      ].map((m) => (
                        <option key={m.value} value={m.value}>{m.label}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="ui-label">Paid Amount (blank = full)</label>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      className="ui-input"
                      placeholder={expenseForm.amount || '0.00'}
                      value={expenseForm.paidAmount}
                      onChange={(e) => setExpenseForm((f) => ({ ...f, paidAmount: e.target.value }))}
                    />
                  </div>
                </div>
              )}
            </div>
          )}
          <div>
            <label className="ui-label">Notes</label>
            <textarea
              className="ui-input"
              rows={2}
              value={expenseForm.notes}
              onChange={(e) => setExpenseForm((f) => ({ ...f, notes: e.target.value }))}
            />
          </div>
          <div>
            <label className="ui-label">Receipt / Bill Attachment (Optional)</label>
            <input
              type="file"
              accept="image/*,.pdf"
              onChange={(e) => setExpenseForm((f) => ({ ...f, attachmentFile: e.target.files?.[0] || null }))}
            />
          </div>
        </form>
      </Modal>

      {/* PARTIAL / RECORD PAYMENT MODAL */}
      <Modal
        isOpen={Boolean(paymentModalExpense)}
        onClose={() => setPaymentModalExpense(null)}
        title={paymentModalExpense ? `Record Payment — ${paymentModalExpense.expense_number}` : 'Record Payment'}
        footer={
          <>
            <Button variant="outline" onClick={() => setPaymentModalExpense(null)}>Cancel</Button>
            <Button variant="primary" onClick={handleRecordPayment} loading={savingPayment}>Record Payment</Button>
          </>
        }
      >
        {paymentModalExpense && (
          <form onSubmit={handleRecordPayment} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ padding: '10px', borderRadius: '8px', background: 'var(--color-bg-subtle, #f8fafc)', fontSize: '0.875rem' }}>
              <div><strong>{paymentModalExpense.title}</strong></div>
              <div>
                Total: {fmtCurrency(paymentModalExpense.amount)} &bull; Paid: {fmtCurrency(paymentModalExpense.paid_amount)} &bull;{' '}
                Remaining: <strong>{fmtCurrency(Math.max(0, Number(paymentModalExpense.amount || 0) - Number(paymentModalExpense.paid_amount || 0)))}</strong>
              </div>
            </div>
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
              <label className="ui-label">Reference / UTR / Voucher #</label>
              <input
                type="text"
                className="ui-input"
                value={paymentForm.referenceNumber}
                onChange={(e) => setPaymentForm((f) => ({ ...f, referenceNumber: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Notes</label>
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

      {/* CATEGORY MODAL */}
      <Modal
        isOpen={catModalOpen}
        onClose={() => setCatModalOpen(false)}
        title={editingCat ? `Edit Category: ${editingCat.name}` : 'Add Expense Category'}
        footer={
          <>
            <Button variant="outline" onClick={() => setCatModalOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={handleSaveCategory}>Save Category</Button>
          </>
        }
      >
        <form onSubmit={handleSaveCategory} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label className="ui-label">Category Name *</label>
              <input
                type="text"
                className="ui-input"
                required
                value={catForm.name}
                onChange={(e) => setCatForm((f) => ({ ...f, name: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Code (auto if blank)</label>
              <input
                type="text"
                className="ui-input"
                placeholder="e.g. KITCHEN_SUPPLIES"
                value={catForm.code}
                onChange={(e) => setCatForm((f) => ({ ...f, code: e.target.value }))}
              />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div>
              <label className="ui-label">Expense Class</label>
              <select
                className="ui-input"
                value={catForm.expenseClass}
                onChange={(e) => setCatForm((f) => ({ ...f, expenseClass: e.target.value }))}
              >
                {EXPENSE_CLASSES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="ui-label">Auto-Approve Limit (₹)</label>
              <input
                type="number"
                step="0.01"
                min="0"
                className="ui-input"
                placeholder="Optional"
                value={catForm.autoApproveLimit}
                onChange={(e) => setCatForm((f) => ({ ...f, autoApproveLimit: e.target.value }))}
              />
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.875rem' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                checked={catForm.cashierAllowed}
                onChange={(e) => setCatForm((f) => ({ ...f, cashierAllowed: e.target.checked }))}
              />
              Allow Cashier to record expenses in this category
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                checked={catForm.requiresApproval}
                onChange={(e) => setCatForm((f) => ({ ...f, requiresApproval: e.target.checked }))}
              />
              Require Admin Approval (above auto-approve limit)
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                checked={catForm.requiresReceipt}
                onChange={(e) => setCatForm((f) => ({ ...f, requiresReceipt: e.target.checked }))}
              />
              Require Receipt Attachment
            </label>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <input
                type="checkbox"
                checked={catForm.isActive}
                onChange={(e) => setCatForm((f) => ({ ...f, isActive: e.target.checked }))}
              />
              Active
            </label>
          </div>
        </form>
      </Modal>

      {/* RECURRING MODAL */}
      <Modal
        isOpen={recModalOpen}
        onClose={() => setRecModalOpen(false)}
        title="New Recurring Expense Schedule"
        footer={
          <>
            <Button variant="outline" onClick={() => setRecModalOpen(false)}>Cancel</Button>
            <Button variant="primary" onClick={handleSaveRecurring}>Create Schedule</Button>
          </>
        }
      >
        <form onSubmit={handleSaveRecurring} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div>
            <label className="ui-label">Category *</label>
            <select
              className="ui-input"
              required
              value={recForm.categoryId}
              onChange={(e) => setRecForm((f) => ({ ...f, categoryId: e.target.value }))}
            >
              <option value="">Select category...</option>
              {activeCategories.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="ui-label">Title *</label>
            <input
              type="text"
              className="ui-input"
              required
              value={recForm.title}
              onChange={(e) => setRecForm((f) => ({ ...f, title: e.target.value }))}
            />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input
                type="number"
                step="0.01"
                min="0.01"
                className="ui-input"
                required
                value={recForm.amount}
                onChange={(e) => setRecForm((f) => ({ ...f, amount: e.target.value }))}
              />
            </div>
            <div>
              <label className="ui-label">Frequency</label>
              <select
                className="ui-input"
                value={recForm.frequency}
                onChange={(e) => setRecForm((f) => ({ ...f, frequency: e.target.value }))}
              >
                <option value="DAILY">Daily</option>
                <option value="WEEKLY">Weekly</option>
                <option value="MONTHLY">Monthly</option>
              </select>
            </div>
            <div>
              <label className="ui-label">Next Due Date</label>
              <input
                type="date"
                className="ui-input"
                required
                value={recForm.nextDueDate}
                onChange={(e) => setRecForm((f) => ({ ...f, nextDueDate: e.target.value }))}
              />
            </div>
          </div>
          <div>
            <label className="ui-label">Vendor</label>
            <input
              type="text"
              className="ui-input"
              value={recForm.vendorName}
              onChange={(e) => setRecForm((f) => ({ ...f, vendorName: e.target.value }))}
            />
          </div>
        </form>
      </Modal>
    </div>
  );
}
