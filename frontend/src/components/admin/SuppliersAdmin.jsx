import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { api } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const SUPPLIER_CATEGORIES = [
  'Dairy products',
  'Coffee and beverages',
  'Bakery ingredients',
  'Vegetables and groceries',
  'Packaging materials',
  'Cleaning supplies',
  'Equipment and maintenance',
  'Other service vendors'
];

const PAYMENT_MODE_MAP = {
  POS_CASH_DRAWER: { paymentMethod: 'CASH', paymentSource: 'POS_CASH_DRAWER' },
  CASH_OUTSIDE: { paymentMethod: 'CASH', paymentSource: 'OWNER_CASH' },
  UPI: { paymentMethod: 'UPI', paymentSource: 'BUSINESS_BANK' },
  BANK_TRANSFER: { paymentMethod: 'BANK_TRANSFER', paymentSource: 'BUSINESS_BANK' },
  CARD: { paymentMethod: 'CARD', paymentSource: 'BUSINESS_BANK' }
};

const PAYMENT_MODES = [
  { value: 'UPI', label: 'UPI' },
  { value: 'BANK_TRANSFER', label: 'Bank Transfer' },
  { value: 'POS_CASH_DRAWER', label: 'POS Cash Drawer' },
  { value: 'CASH_OUTSIDE', label: 'Cash Outside Drawer' },
  { value: 'CARD', label: 'Card' }
];

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'suppliers', label: 'All Suppliers' },
  { id: 'add', label: 'Add Supplier' },
  { id: 'purchases', label: 'Purchase History' },
  { id: 'payables', label: 'Outstanding Payables' },
  { id: 'settlements', label: 'Settlements' },
  { id: 'statements', label: 'Supplier Statements' }
];

const emptySupplierForm = () => ({
  id: null,
  name: '',
  supplierCategory: 'Dairy products',
  customCategory: '',
  contactPerson: '',
  phone: '',
  email: '',
  address: '',
  gstin: '',
  goodsSupplied: '',
  paymentTerms: 'Net 15 Days',
  openingBalance: '0',
  openingBalanceDate: new Date().toISOString().slice(0, 10),
  notes: '',
  isActive: true
});

export function SuppliersAdmin() {
  const { subscribe: subscribeRealtime } = useRealtime() || {};
  const [tab, setTab] = useState('overview');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  const [data, setData] = useState({
    overview: {
      totalActiveSuppliers: 0,
      totalSuppliers: 0,
      totalPurchases: '0.00',
      totalExpenses: '0.00',
      totalPaid: '0.00',
      totalOutstanding: '0.00',
      overdueAmount: '0.00',
      upcomingDues: []
    },
    suppliers: [],
    purchases: [],
    expenses: [],
    payables: [],
    settlements: []
  });

  // Filters
  const [search, setSearch] = useState('');
  const [filterSupplierId, setFilterSupplierId] = useState('');
  const [filterPaymentStatus, setFilterPaymentStatus] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  // Add/Edit Supplier
  const [supForm, setSupForm] = useState(emptySupplierForm);
  const [savingSup, setSavingSup] = useState(false);

  // Ledger / Statement
  const [ledgerSupplierId, setLedgerSupplierId] = useState('');
  const [ledgerData, setLedgerData] = useState(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);

  // Settlement Modal
  const [settleTarget, setSettleTarget] = useState(null); // { supplierId, supplierName, purchaseId, expenseId, reference, outstanding }
  const [settleForm, setSettleForm] = useState({ amount: '', paymentMode: 'UPI', referenceNumber: '', notes: '' });
  const [settling, setSettling] = useState(false);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = {};
      if (search.trim()) params.search = search.trim();
      if (filterSupplierId) params.supplierId = filterSupplierId;
      if (filterPaymentStatus) params.paymentStatus = filterPaymentStatus;
      if (startDate) params.startDate = startDate;
      if (endDate) params.endDate = endDate;
      const res = await api.inventory.getSupplierOverview(params);
      const payload = res?.data || {};
      setData((prev) => ({ ...prev, ...payload }));
      if (!ledgerSupplierId && payload.suppliers?.[0]?.id) {
        setLedgerSupplierId(payload.suppliers[0].id);
      }
    } catch (err) {
      setError(err.message || 'Failed to load supplier overview');
    } finally {
      setLoading(false);
    }
  }, [search, filterSupplierId, filterPaymentStatus, startDate, endDate, ledgerSupplierId]);

  const loadLedger = useCallback(async (supId) => {
    if (!supId) return;
    setLedgerLoading(true);
    try {
      const params = {};
      if (startDate) params.startDate = startDate;
      if (endDate) params.endDate = endDate;
      const res = await api.inventory.getSupplierLedger(supId, params);
      setLedgerData(res?.data || null);
    } catch (err) {
      setError(err.message || 'Failed to load supplier ledger');
    } finally {
      setLedgerLoading(false);
    }
  }, [startDate, endDate]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  useEffect(() => {
    if (tab === 'statements' && ledgerSupplierId) {
      loadLedger(ledgerSupplierId);
    }
  }, [tab, ledgerSupplierId, loadLedger]);

  useEffect(() => {
    if (!subscribeRealtime) return undefined;
    return subscribeRealtime(['inventory.updated', 'expense.updated'], () => {
      loadOverview();
      if (tab === 'statements' && ledgerSupplierId) loadLedger(ledgerSupplierId);
    });
  }, [subscribeRealtime, loadOverview, loadLedger, tab, ledgerSupplierId]);

  const handleSaveSupplier = async (e) => {
    e.preventDefault();
    if (!supForm.name.trim()) {
      setError('Supplier name is required.');
      return;
    }
    setSavingSup(true);
    setError(null);
    setNotice(null);
    try {
      const cat = supForm.supplierCategory === '__CUSTOM__' ? supForm.customCategory.trim() : supForm.supplierCategory;
      const payload = {
        name: supForm.name.trim(),
        supplierCategory: cat || undefined,
        contactPerson: supForm.contactPerson.trim() || undefined,
        phone: supForm.phone.trim() || undefined,
        email: supForm.email.trim() || undefined,
        address: supForm.address.trim() || undefined,
        gstin: supForm.gstin.trim() || undefined,
        goodsSupplied: supForm.goodsSupplied.trim() || undefined,
        paymentTerms: supForm.paymentTerms.trim() || undefined,
        openingBalance: Number(supForm.openingBalance || 0),
        openingBalanceDate: supForm.openingBalanceDate || undefined,
        notes: supForm.notes.trim() || undefined,
        isActive: supForm.isActive
      };
      if (supForm.id) {
        await api.inventory.updateSupplier(supForm.id, payload);
        setNotice(`Supplier "${payload.name}" updated.`);
      } else {
        await api.inventory.createSupplier(payload);
        setNotice(`Supplier "${payload.name}" added and synced to Cashier.`);
      }
      setSupForm(emptySupplierForm());
      setTab('suppliers');
      await loadOverview();
    } catch (err) {
      setError(err.message || 'Failed to save supplier');
    } finally {
      setSavingSup(false);
    }
  };

  const handleToggleActive = async (sup) => {
    try {
      await api.inventory.updateSupplier(sup.id, { isActive: !sup.is_active });
      setNotice(`Supplier "${sup.name}" ${sup.is_active ? 'archived' : 'reactivated'}.`);
      await loadOverview();
    } catch (err) {
      setError(err.message || 'Failed to update supplier status');
    }
  };

  const handleSettle = async (e) => {
    e.preventDefault();
    if (!settleTarget || !settleForm.amount || Number(settleForm.amount) <= 0) return;
    setSettling(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[settleForm.paymentMode] || PAYMENT_MODE_MAP.UPI;
      await api.inventory.recordSupplierPayment(settleTarget.supplierId, {
        purchaseId: settleTarget.purchaseId || undefined,
        expenseId: settleTarget.expenseId || undefined,
        amount: Number(settleForm.amount),
        paymentMethod: modeCfg.paymentMethod,
        paymentSource: modeCfg.paymentSource,
        referenceNumber: settleForm.referenceNumber || undefined,
        notes: settleForm.notes || undefined
      });
      setNotice(`Recorded ${fmtCurrency(settleForm.amount)} settlement for ${settleTarget.supplierName}.`);
      setSettleTarget(null);
      setSettleForm({ amount: '', paymentMode: 'UPI', referenceNumber: '', notes: '' });
      await loadOverview();
      if (ledgerSupplierId === settleTarget.supplierId) await loadLedger(ledgerSupplierId);
    } catch (err) {
      setError(err.message || 'Failed to record supplier settlement');
    } finally {
      setSettling(false);
    }
  };

  const exportStatementCsv = () => {
    if (!ledgerData) return;
    const rows = [
      ['Date', 'Type', 'Reference', 'Description', 'Payable (+)', 'Paid (-)', 'Balance', 'Staff'],
      ...(ledgerData.ledger || []).map((r) => [
        String(r.date || '').slice(0, 10),
        r.entryType,
        r.reference || '',
        `"${String(r.description || '').replace(/"/g, '""')}"`,
        Number(r.debitPayable || 0).toFixed(2),
        Number(r.creditPaid || 0).toFixed(2),
        Number(r.runningBalance || 0).toFixed(2),
        r.recordedBy || ''
      ])
    ];
    const csv = rows.map((r) => r.join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `supplier-statement-${ledgerData.supplier?.name || 'ledger'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const ov = data.overview || {};
  const filteredSuppliers = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return data.suppliers || [];
    return (data.suppliers || []).filter(
      (s) =>
        String(s.name || '').toLowerCase().includes(q) ||
        String(s.supplier_category || '').toLowerCase().includes(q) ||
        String(s.phone || '').toLowerCase().includes(q)
    );
  }, [data.suppliers, search]);

  return (
    <div style={{ width: '100%', padding: '16px 20px 64px', boxSizing: 'border-box' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h2 style={{ margin: 0, color: '#174D38', fontSize: '1.35rem', fontWeight: 700 }}>Suppliers &amp; Payables</h2>
          <div style={{ fontSize: '0.84rem', color: '#5E6B64' }}>
            Unified vendor master, stock purchases, credit expenses, settlements &amp; account statements
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <Button variant="primary" size="sm" onClick={() => { setSupForm(emptySupplierForm()); setTab('add'); }}>+ Add Supplier</Button>
          <Button variant="secondary" size="sm" onClick={loadOverview} disabled={loading}>{loading ? 'Refreshing...' : 'Refresh'}</Button>
        </div>
      </div>

      {error && <Alert variant="danger" style={{ marginBottom: '12px' }} onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" style={{ marginBottom: '12px' }} onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* Sub-navigation */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '16px', borderBottom: '1px solid #E2E8E4', paddingBottom: '10px' }}>
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              style={{
                padding: '8px 14px',
                borderRadius: '10px',
                border: active ? '1px solid #174D38' : '1px solid #D5DDD8',
                background: active ? '#174D38' : '#FFFFFF',
                color: active ? '#FFFFFF' : '#1F2937',
                fontWeight: 600,
                fontSize: '0.85rem',
                cursor: 'pointer'
              }}
            >
              {t.label}
              {t.id === 'payables' && (data.payables || []).length > 0 ? ` (${data.payables.length})` : ''}
            </button>
          );
        })}
      </div>

      {/* OVERVIEW */}
      {tab === 'overview' && (
        <div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '18px' }}>
            <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px' }}>
              <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600 }}>ACTIVE SUPPLIERS</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{ov.totalActiveSuppliers}</div>
            </div>
            <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px' }}>
              <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600 }}>TOTAL PURCHASES</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{fmtCurrency(ov.totalPurchases)}</div>
            </div>
            <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px' }}>
              <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600 }}>TOTAL PAID</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{fmtCurrency(ov.totalPaid)}</div>
            </div>
            <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px' }}>
              <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600 }}>OUTSTANDING CREDIT</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: Number(ov.totalOutstanding) > 0 ? '#B91C1C' : '#174D38', marginTop: '4px' }}>{fmtCurrency(ov.totalOutstanding)}</div>
            </div>
            <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px' }}>
              <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600 }}>OVERDUE PAYMENTS</div>
              <div style={{ fontSize: '1.35rem', fontWeight: 700, color: Number(ov.overdueAmount) > 0 ? '#B91C1C' : '#174D38', marginTop: '4px' }}>{fmtCurrency(ov.overdueAmount)}</div>
            </div>
          </div>

          <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
            <h3 style={{ margin: '0 0 12px', color: '#174D38', fontSize: '1.05rem' }}>Upcoming Payment Due Dates</h3>
            {(ov.upcomingDues || []).length === 0 ? (
              <div style={{ color: '#5E6B64', padding: '12px 0' }}>No upcoming scheduled supplier due dates.</div>
            ) : (
              <TableScrollContainer>
                <table className="ui-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Supplier</th>
                      <th>Category</th>
                      <th>Next Due Date</th>
                      <th>Outstanding</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ov.upcomingDues.map((s) => (
                      <tr key={s.id}>
                        <td><strong>{s.name}</strong></td>
                        <td>{s.supplier_category || '—'}</td>
                        <td>{String(s.next_due_date).slice(0, 10)}</td>
                        <td><strong style={{ color: '#B91C1C' }}>{fmtCurrency(s.outstanding_payable)}</strong></td>
                        <td>
                          <Button size="sm" variant="primary" onClick={() => {
                            setSettleTarget({ supplierId: s.id, supplierName: s.name, reference: 'Account Settlement', outstanding: Number(s.outstanding_payable) });
                            setSettleForm({ amount: Number(s.outstanding_payable).toFixed(2), paymentMode: 'UPI', referenceNumber: '', notes: '' });
                          }}>Pay Now</Button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScrollContainer>
            )}
          </div>
        </div>
      )}

      {/* ALL SUPPLIERS */}
      {tab === 'suppliers' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '12px', gap: '10px', flexWrap: 'wrap' }}>
            <input className="ui-input" style={{ maxWidth: '320px' }} placeholder="Search name, category, phone..." value={search} onChange={(e) => setSearch(e.target.value)} />
          </div>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th>Category</th>
                  <th>Phone / Contact</th>
                  <th>Purchases</th>
                  <th>Credit Expenses</th>
                  <th>Paid</th>
                  <th>Outstanding</th>
                  <th>Status</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {filteredSuppliers.map((s) => (
                  <tr key={s.id}>
                    <td><strong>{s.name}</strong></td>
                    <td>{s.supplier_category || '—'}</td>
                    <td>{s.phone || s.contact_person || '—'}</td>
                    <td>{fmtCurrency(s.total_purchased)}</td>
                    <td>{fmtCurrency(s.total_expenses)}</td>
                    <td>{fmtCurrency(s.total_paid)}</td>
                    <td><strong style={{ color: Number(s.outstanding_payable) > 0 ? '#B91C1C' : '#174D38' }}>{fmtCurrency(s.outstanding_payable)}</strong></td>
                    <td><Badge variant={s.is_active ? 'success' : 'neutral'}>{s.is_active ? 'Active' : 'Archived'}</Badge></td>
                    <td style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                      <Button size="sm" variant="secondary" onClick={() => { setLedgerSupplierId(s.id); setTab('statements'); }}>Ledger</Button>
                      {Number(s.outstanding_payable) > 0 && (
                        <Button size="sm" variant="primary" onClick={() => {
                          setSettleTarget({ supplierId: s.id, supplierName: s.name, reference: 'Account Settlement', outstanding: Number(s.outstanding_payable) });
                          setSettleForm({ amount: Number(s.outstanding_payable).toFixed(2), paymentMode: 'UPI', referenceNumber: '', notes: '' });
                        }}>Settle</Button>
                      )}
                      <Button size="sm" variant="secondary" onClick={() => {
                        const isPreset = SUPPLIER_CATEGORIES.includes(s.supplier_category);
                        setSupForm({
                          id: s.id,
                          name: s.name || '',
                          supplierCategory: isPreset ? s.supplier_category : (s.supplier_category ? '__CUSTOM__' : 'Dairy products'),
                          customCategory: isPreset ? '' : (s.supplier_category || ''),
                          contactPerson: s.contact_person || '',
                          phone: s.phone || '',
                          email: s.email || '',
                          address: s.address || '',
                          gstin: s.gstin || '',
                          goodsSupplied: s.goods_supplied || '',
                          paymentTerms: s.payment_terms || '',
                          openingBalance: String(Number(s.opening_balance || 0)),
                          openingBalanceDate: s.opening_balance_date ? String(s.opening_balance_date).slice(0, 10) : '',
                          notes: s.notes || '',
                          isActive: s.is_active
                        });
                        setTab('add');
                      }}>Edit</Button>
                      <Button size="sm" variant="secondary" onClick={() => handleToggleActive(s)}>
                        {s.is_active ? 'Archive' : 'Activate'}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* ADD / EDIT SUPPLIER */}
      {tab === 'add' && (
        <form onSubmit={handleSaveSupplier} style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '20px' }}>
          <h3 style={{ margin: '0 0 14px', color: '#174D38' }}>{supForm.id ? 'Edit Supplier' : 'Add New Supplier'}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '16px' }}>
            <div>
              <label className="ui-label">Supplier / Business Name *</label>
              <input className="ui-input" required value={supForm.name} onChange={(e) => setSupForm({ ...supForm, name: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Supplier Category</label>
              <select className="ui-input" value={supForm.supplierCategory} onChange={(e) => setSupForm({ ...supForm, supplierCategory: e.target.value })}>
                {SUPPLIER_CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
                <option value="__CUSTOM__">+ Custom Category</option>
              </select>
            </div>
            {supForm.supplierCategory === '__CUSTOM__' && (
              <div>
                <label className="ui-label">Custom Category Name *</label>
                <input className="ui-input" required value={supForm.customCategory} onChange={(e) => setSupForm({ ...supForm, customCategory: e.target.value })} />
              </div>
            )}
            <div>
              <label className="ui-label">Contact Person</label>
              <input className="ui-input" value={supForm.contactPerson} onChange={(e) => setSupForm({ ...supForm, contactPerson: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Phone Number</label>
              <input className="ui-input" value={supForm.phone} onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Email (Optional)</label>
              <input type="email" className="ui-input" value={supForm.email} onChange={(e) => setSupForm({ ...supForm, email: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">GSTIN (Optional)</label>
              <input className="ui-input" value={supForm.gstin} onChange={(e) => setSupForm({ ...supForm, gstin: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Goods / Services Supplied</label>
              <input className="ui-input" placeholder="e.g., Fresh milk, cream, butter" value={supForm.goodsSupplied} onChange={(e) => setSupForm({ ...supForm, goodsSupplied: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Payment Terms</label>
              <input className="ui-input" placeholder="e.g., Net 15 Days / COD" value={supForm.paymentTerms} onChange={(e) => setSupForm({ ...supForm, paymentTerms: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Opening Balance (₹)</label>
              <input type="number" step="0.01" min="0" className="ui-input" value={supForm.openingBalance} onChange={(e) => setSupForm({ ...supForm, openingBalance: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Opening Balance Date</label>
              <input type="date" className="ui-input" value={supForm.openingBalanceDate} onChange={(e) => setSupForm({ ...supForm, openingBalanceDate: e.target.value })} />
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '14px', marginBottom: '16px' }}>
            <div>
              <label className="ui-label">Address (Optional)</label>
              <input className="ui-input" value={supForm.address} onChange={(e) => setSupForm({ ...supForm, address: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" value={supForm.notes} onChange={(e) => setSupForm({ ...supForm, notes: e.target.value })} />
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
            {supForm.id && <Button type="button" variant="secondary" onClick={() => { setSupForm(emptySupplierForm()); setTab('suppliers'); }}>Cancel Edit</Button>}
            <Button type="submit" variant="primary" disabled={savingSup}>{savingSup ? 'Saving...' : (supForm.id ? 'Update Supplier' : 'Create Supplier')}</Button>
          </div>
        </form>
      )}

      {/* PURCHASE HISTORY */}
      {tab === 'purchases' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <select className="ui-input" style={{ maxWidth: '220px' }} value={filterSupplierId} onChange={(e) => setFilterSupplierId(e.target.value)}>
              <option value="">All Suppliers</option>
              {(data.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <select className="ui-input" style={{ maxWidth: '180px' }} value={filterPaymentStatus} onChange={(e) => setFilterPaymentStatus(e.target.value)}>
              <option value="">All Payment Statuses</option>
              <option value="PAID">Paid</option>
              <option value="PARTIAL">Partial</option>
              <option value="UNPAID">Unpaid</option>
            </select>
            <input type="date" className="ui-input" style={{ maxWidth: '160px' }} value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            <input type="date" className="ui-input" style={{ maxWidth: '160px' }} value={endDate} onChange={(e) => setEndDate(e.target.value)} />
          </div>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Purchase #</th>
                  <th>Supplier</th>
                  <th>Invoice Ref</th>
                  <th>Total</th>
                  <th>Paid</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {(data.purchases || []).map((p) => (
                  <tr key={p.id}>
                    <td>{String(p.purchase_date || '').slice(0, 10)}</td>
                    <td><strong>{p.purchase_number}</strong></td>
                    <td>{p.supplier_name || 'Walk-in'}</td>
                    <td>{p.invoice_reference || '—'}</td>
                    <td>{fmtCurrency(p.total_amount)}</td>
                    <td>{fmtCurrency(p.paid_amount)}</td>
                    <td><Badge variant={p.payment_status === 'PAID' ? 'success' : p.payment_status === 'PARTIAL' ? 'warning' : 'danger'}>{p.payment_status}</Badge></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* OUTSTANDING PAYABLES */}
      {tab === 'payables' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          {(data.payables || []).length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: '#174D38', fontWeight: 600 }}>All supplier payables are settled.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Supplier</th>
                    <th>Reference</th>
                    <th>Date</th>
                    <th>Due Date</th>
                    <th>Total</th>
                    <th>Paid</th>
                    <th>Outstanding</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.payables.map((p) => (
                    <tr key={`${p.payableType}-${p.id}`}>
                      <td><Badge variant={p.payableType === 'PURCHASE' ? 'neutral' : 'warning'}>{p.payableType}</Badge></td>
                      <td><strong>{p.supplierName}</strong></td>
                      <td>{p.reference}</td>
                      <td>{String(p.date || '').slice(0, 10)}</td>
                      <td>{p.dueDate ? String(p.dueDate).slice(0, 10) : '—'}</td>
                      <td>{fmtCurrency(p.totalAmount)}</td>
                      <td>{fmtCurrency(p.paidAmount)}</td>
                      <td><strong style={{ color: '#B91C1C' }}>{fmtCurrency(p.outstanding)}</strong></td>
                      <td>
                        {p.supplierId && (
                          <Button size="sm" variant="primary" onClick={() => {
                            setSettleTarget({
                              supplierId: p.supplierId,
                              supplierName: p.supplierName,
                              purchaseId: p.payableType === 'PURCHASE' ? p.id : null,
                              expenseId: p.payableType === 'EXPENSE' ? p.id : null,
                              reference: p.reference,
                              outstanding: p.outstanding
                            });
                            setSettleForm({ amount: p.outstanding.toFixed(2), paymentMode: 'UPI', referenceNumber: '', notes: '' });
                          }}>Record Payment</Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </div>
      )}

      {/* SETTLEMENTS */}
      {tab === 'settlements' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Supplier</th>
                  <th>Amount</th>
                  <th>Method</th>
                  <th>Source</th>
                  <th>Reference</th>
                  <th>Recorded By</th>
                </tr>
              </thead>
              <tbody>
                {(data.settlements || []).map((s) => (
                  <tr key={s.id}>
                    <td>{String(s.payment_date || '').slice(0, 10)}</td>
                    <td><strong>{s.supplier_name}</strong></td>
                    <td><strong style={{ color: '#174D38' }}>{fmtCurrency(s.amount)}</strong></td>
                    <td>{s.payment_method}</td>
                    <td>{s.payment_source || '—'}</td>
                    <td>{s.reference_number || '—'}</td>
                    <td>{s.recorded_by_name || 'Staff'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* SUPPLIER STATEMENTS / LEDGER */}
      {tab === 'statements' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'end', marginBottom: '14px' }}>
            <div>
              <label className="ui-label">Supplier</label>
              <select className="ui-input" value={ledgerSupplierId} onChange={(e) => setLedgerSupplierId(e.target.value)}>
                {(data.suppliers || []).map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
            <div>
              <label className="ui-label">From</label>
              <input type="date" className="ui-input" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
            </div>
            <div>
              <label className="ui-label">To</label>
              <input type="date" className="ui-input" value={endDate} onChange={(e) => setEndDate(e.target.value)} />
            </div>
            <Button variant="secondary" size="sm" onClick={() => loadLedger(ledgerSupplierId)} disabled={ledgerLoading}>
              {ledgerLoading ? 'Loading...' : 'Load Statement'}
            </Button>
            {ledgerData && <Button variant="primary" size="sm" onClick={exportStatementCsv}>Export CSV</Button>}
          </div>

          {ledgerData && (
            <div>
              <div style={{ padding: '10px 14px', borderRadius: '10px', background: '#F4F7F5', marginBottom: '12px', display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                <div><strong>{ledgerData.supplier?.name}</strong> · {ledgerData.supplier?.supplier_category || 'Supplier'}</div>
                <div>Current Balance: <strong style={{ color: ledgerData.currentBalance > 0 ? '#B91C1C' : '#174D38' }}>{fmtCurrency(ledgerData.currentBalance)}</strong></div>
              </div>
              <TableScrollContainer>
                <table className="ui-table" style={{ width: '100%' }}>
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Type</th>
                      <th>Reference</th>
                      <th>Description</th>
                      <th>Payable (+)</th>
                      <th>Paid (-)</th>
                      <th>Running Balance</th>
                      <th>Staff</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(ledgerData.ledger || []).map((row, idx) => (
                      <tr key={idx}>
                        <td>{String(row.date || '').slice(0, 10)}</td>
                        <td><Badge variant={row.entryType === 'PAYMENT' ? 'success' : 'neutral'}>{row.entryType}</Badge></td>
                        <td>{row.reference}</td>
                        <td>{row.description}</td>
                        <td>{row.debitPayable > 0 ? fmtCurrency(row.debitPayable) : '—'}</td>
                        <td style={{ color: '#174D38' }}>{row.creditPaid > 0 ? fmtCurrency(row.creditPaid) : '—'}</td>
                        <td><strong>{fmtCurrency(row.runningBalance)}</strong></td>
                        <td>{row.recordedBy}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </TableScrollContainer>
            </div>
          )}
        </div>
      )}

      {/* SETTLE MODAL */}
      {settleTarget && (
        <Modal isOpen onClose={() => setSettleTarget(null)} title={`Record Supplier Payment — ${settleTarget.supplierName}`}>
          <form onSubmit={handleSettle} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#F4F7F5' }}>
              {settleTarget.reference} · Outstanding: <strong>{fmtCurrency(settleTarget.outstanding)}</strong>
            </div>
            <div>
              <label className="ui-label">Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" max={settleTarget.outstanding} required className="ui-input" value={settleForm.amount} onChange={(e) => setSettleForm({ ...settleForm, amount: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Payment Method *</label>
              <select className="ui-input" value={settleForm.paymentMode} onChange={(e) => setSettleForm({ ...settleForm, paymentMode: e.target.value })}>
                {PAYMENT_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
              </select>
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input className="ui-input" placeholder="UTR / UPI / Receipt #" value={settleForm.referenceNumber} onChange={(e) => setSettleForm({ ...settleForm, referenceNumber: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" value={settleForm.notes} onChange={(e) => setSettleForm({ ...settleForm, notes: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setSettleTarget(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={settling}>{settling ? 'Recording...' : 'Confirm Payment'}</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

export default SuppliersAdmin;
