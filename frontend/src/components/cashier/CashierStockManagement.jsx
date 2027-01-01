import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { Modal } from '../common/Modal';
import { TableScrollContainer } from '../common/PagePrimitives';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';

const fmtCurrency = (v) =>
  `₹${Number(v || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const TABS = [
  { id: 'receive', label: 'Add Stock / Purchase' },
  { id: 'current', label: 'Current Stock' },
  { id: 'count', label: 'Daily Stock Check' },
  { id: 'wastage', label: 'Record Wastage' },
  { id: 'credits', label: 'Supplier Credits' },
  { id: 'alerts', label: 'Low-Stock Alerts' }
];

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

const emptyLine = () => ({
  inventoryItemId: '',
  quantity: '',
  uomId: '',
  conversionId: '',
  unitCost: ''
});

export function CashierStockManagement() {
  const { subscribe: subscribeRealtime } = useRealtime();
  const [tab, setTab] = useState('receive');
  const [ctx, setCtx] = useState({
    items: [],
    categories: [],
    uoms: [],
    uomConversions: [],
    locations: [],
    suppliers: [],
    lowStockAlerts: [],
    purchases: [],
    stockCounts: []
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Multi-line Stock Purchase form
  const [rcvForm, setRcvForm] = useState({
    supplierId: '',
    locationId: '',
    purchaseDate: new Date().toISOString().slice(0, 10),
    invoiceReference: '',
    paymentStatus: 'PAID',
    paymentMode: 'POS_CASH_DRAWER',
    paidAmount: '',
    dueDate: '',
    notes: '',
    lines: [emptyLine()]
  });

  // Daily Stock Check (batch or individual rows)
  const [countLocId, setCountLocId] = useState('');
  const [countNotes, setCountNotes] = useState('');
  const [countInputs, setCountInputs] = useState({}); // { [itemId]: { countedQuantity, reason } }

  // Wastage form
  const [wasteForm, setWasteForm] = useState({
    locationId: '',
    inventoryItemId: '',
    quantity: '',
    uomId: '',
    reason: 'SPOILED',
    notes: ''
  });

  // Inline creation modals
  const [newSupplierOpen, setNewSupplierOpen] = useState(false);
  const [newSupplierForm, setNewSupplierForm] = useState({ name: '', phone: '', gstin: '' });
  const [newCategoryOpen, setNewCategoryOpen] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [newItemOpen, setNewItemOpen] = useState(false);
  const [newItemForm, setNewItemForm] = useState({ name: '', categoryId: '', uomId: '', minimumStock: '0', currentCost: '' });

  // Supplier credit settlement modal
  const [settleTarget, setSettleTarget] = useState(null); // { supplierId, supplierName, purchaseId, purchaseNumber, outstanding }
  const [settleForm, setSettleForm] = useState({
    amount: '',
    paymentMode: 'UPI',
    referenceNumber: '',
    notes: ''
  });

  const loadContext = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.inventory.getCashierContext();
      const data = res?.data || {};
      const nextCtx = {
        items: data.items || [],
        categories: data.categories || [],
        uoms: data.uoms || [],
        uomConversions: data.uomConversions || [],
        locations: data.locations || [],
        suppliers: data.suppliers || [],
        lowStockAlerts: data.lowStockAlerts || [],
        purchases: data.purchases || [],
        stockCounts: data.stockCounts || []
      };
      setCtx(nextCtx);
      const defLoc = nextCtx.locations?.[0]?.id || '';
      setRcvForm((f) => ({ ...f, locationId: f.locationId || defLoc }));
      setCountLocId((prev) => prev || defLoc);
      setWasteForm((f) => ({ ...f, locationId: f.locationId || defLoc }));
      setNewItemForm((f) => ({
        ...f,
        categoryId: f.categoryId || nextCtx.categories?.[0]?.id || '',
        uomId: f.uomId || nextCtx.uoms?.[0]?.id || ''
      }));
    } catch (err) {
      setError(err.message || 'Failed to load stock context');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadContext();
  }, [loadContext]);

  useEffect(() => {
    if (!subscribeRealtime) return undefined;
    return subscribeRealtime(['inventory.updated'], () => loadContext());
  }, [subscribeRealtime, loadContext]);

  const itemsById = useMemo(() => {
    const map = {};
    for (const it of ctx.items) map[it.id] = it;
    return map;
  }, [ctx.items]);

  const conversionsByItem = useMemo(() => {
    const map = {};
    for (const c of ctx.uomConversions || []) {
      if (!map[c.inventory_item_id]) map[c.inventory_item_id] = [];
      map[c.inventory_item_id].push(c);
    }
    return map;
  }, [ctx.uomConversions]);

  const getLineUnitOptions = (inventoryItemId) => {
    const item = itemsById[inventoryItemId];
    if (!item) return [];
    const opts = [
      {
        key: `uom:${item.uom_id}`,
        uomId: item.uom_id,
        conversionId: '',
        factor: 1,
        label: `${item.uom_code || item.uom_name || 'Base'} (Base)`
      }
    ];
    for (const c of conversionsByItem[inventoryItemId] || []) {
      opts.push({
        key: `conv:${c.id}`,
        uomId: c.from_uom_id,
        conversionId: c.id,
        factor: Number(c.factor || 1),
        label: `${c.from_uom_name || c.from_uom_code} (${Number(c.factor)} ${item.uom_code || ''})`
      });
    }
    return opts;
  };

  const purchaseTotal = useMemo(() => {
    return rcvForm.lines.reduce((sum, ln) => {
      const q = Number(ln.quantity || 0);
      const c = Number(ln.unitCost || 0);
      return sum + (q > 0 && c >= 0 ? q * c : 0);
    }, 0);
  }, [rcvForm.lines]);

  const effectivePaidAmount = useMemo(() => {
    if (rcvForm.paymentStatus === 'PAID') return purchaseTotal;
    if (rcvForm.paymentStatus === 'UNPAID') return 0;
    return Math.min(Math.max(Number(rcvForm.paidAmount || 0), 0), purchaseTotal);
  }, [rcvForm.paymentStatus, rcvForm.paidAmount, purchaseTotal]);

  const outstandingCredit = Math.max(0, purchaseTotal - effectivePaidAmount);

  const totalValuation = useMemo(() => {
    return ctx.items.reduce(
      (sum, it) => sum + Number(it.total_on_hand ?? it.current_stock ?? 0) * Number(it.current_cost || 0),
      0
    );
  }, [ctx.items]);

  const unpaidPurchases = useMemo(() => {
    return (ctx.purchases || []).filter((p) => Number(p.total_amount || 0) - Number(p.paid_amount || 0) > 0.009);
  }, [ctx.purchases]);

  const totalSupplierDues = useMemo(() => {
    return unpaidPurchases.reduce(
      (sum, p) => sum + Math.max(0, Number(p.total_amount || 0) - Number(p.paid_amount || 0)),
      0
    );
  }, [unpaidPurchases]);

  const updateLine = (idx, patch) => {
    setRcvForm((prev) => {
      const next = [...prev.lines];
      const merged = { ...next[idx], ...patch };
      if (patch.inventoryItemId !== undefined) {
        const it = itemsById[patch.inventoryItemId];
        merged.uomId = it?.uom_id || '';
        merged.conversionId = '';
        if (!merged.unitCost && it && Number(it.current_cost || 0) > 0) {
          merged.unitCost = String(Number(it.current_cost));
        }
      }
      next[idx] = merged;
      return { ...prev, lines: next };
    });
  };

  const handleReceiveStock = async (e) => {
    e.preventDefault();
    const validLines = rcvForm.lines.filter((ln) => ln.inventoryItemId && Number(ln.quantity) > 0);
    if (validLines.length === 0) {
      setError('Add at least one ingredient with a positive quantity.');
      return;
    }
    if (rcvForm.paymentStatus !== 'PAID' && !rcvForm.supplierId) {
      setError('Select a supplier when recording a partial or credit purchase.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[rcvForm.paymentMode] || PAYMENT_MODE_MAP.POS_CASH_DRAWER;
      await api.inventory.createPurchase({
        supplierId: rcvForm.supplierId || undefined,
        locationId: rcvForm.locationId || undefined,
        purchaseDate: rcvForm.purchaseDate || undefined,
        invoiceReference: rcvForm.invoiceReference || undefined,
        status: 'RECEIVED',
        paymentStatus: rcvForm.paymentStatus,
        paymentMethod: effectivePaidAmount > 0 ? modeCfg.paymentMethod : undefined,
        paymentSource: effectivePaidAmount > 0 ? modeCfg.paymentSource : undefined,
        paidAmount: effectivePaidAmount,
        dueDate: rcvForm.paymentStatus !== 'PAID' && rcvForm.dueDate ? rcvForm.dueDate : undefined,
        notes: rcvForm.notes || undefined,
        items: validLines.map((ln) => ({
          inventoryItemId: ln.inventoryItemId,
          quantity: Number(ln.quantity),
          uomId: ln.uomId || undefined,
          conversionId: ln.conversionId || undefined,
          unitCost: ln.unitCost !== '' ? Number(ln.unitCost) : undefined
        }))
      });
      setNotice('Stock purchase recorded, inventory & valuation updated, and synced with Admin.');
      setRcvForm((f) => ({
        ...f,
        invoiceReference: '',
        paidAmount: '',
        dueDate: '',
        notes: '',
        lines: [emptyLine()]
      }));
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to record stock purchase');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitBatchCount = async (e) => {
    e.preventDefault();
    const lines = Object.entries(countInputs)
      .filter(([, val]) => val.countedQuantity !== '' && val.countedQuantity !== undefined)
      .map(([inventoryItemId, val]) => ({
        inventoryItemId,
        countedQuantity: Number(val.countedQuantity),
        uomId: itemsById[inventoryItemId]?.uom_id || undefined,
        reason: val.reason || undefined
      }));
    if (lines.length === 0) {
      setError('Enter actual physical quantity for at least one ingredient.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await api.inventory.submitStockCount({
        locationId: countLocId || undefined,
        countType: 'DAILY',
        notes: countNotes || undefined,
        lines
      });
      setNotice(`Daily stock check submitted for ${lines.length} ingredient(s) and reconciled.`);
      setCountInputs({});
      setCountNotes('');
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to submit daily stock check');
    } finally {
      setSubmitting(false);
    }
  };

  const handleWastage = async (e) => {
    e.preventDefault();
    if (!wasteForm.inventoryItemId || !wasteForm.quantity) {
      setError('Select an ingredient and enter wastage quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      await api.inventory.submitWastageAdjustment({
        locationId: wasteForm.locationId || undefined,
        inventoryItemId: wasteForm.inventoryItemId,
        quantity: Number(wasteForm.quantity),
        uomId: wasteForm.uomId || undefined,
        reason: wasteForm.reason,
        notes: wasteForm.notes || undefined
      });
      setNotice('Wastage recorded and stock valuation updated.');
      setWasteForm((f) => ({ ...f, inventoryItemId: '', quantity: '', uomId: '', notes: '' }));
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to record wastage');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreateSupplier = async (e) => {
    e.preventDefault();
    if (!newSupplierForm.name.trim()) return;
    try {
      const res = await api.inventory.createSupplier({
        name: newSupplierForm.name.trim(),
        phone: newSupplierForm.phone.trim() || undefined,
        gstin: newSupplierForm.gstin.trim() || undefined
      });
      const created = res?.data;
      setNewSupplierOpen(false);
      setNewSupplierForm({ name: '', phone: '', gstin: '' });
      await loadContext();
      if (created?.id) setRcvForm((f) => ({ ...f, supplierId: created.id }));
      setNotice(`Supplier "${created?.name}" added and synced with Admin.`);
    } catch (err) {
      setError(err.message || 'Failed to create supplier');
    }
  };

  const handleCreateCategory = async (e) => {
    e.preventDefault();
    if (!newCategoryName.trim()) return;
    try {
      const catCode = newCategoryName.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 32) || `ICAT_${Date.now().toString(36).toUpperCase()}`;
      const res = await api.inventory.createCategory({ name: newCategoryName.trim(), code: catCode });
      const created = res?.data;
      setNewCategoryOpen(false);
      setNewCategoryName('');
      await loadContext();
      if (created?.id) setNewItemForm((f) => ({ ...f, categoryId: created.id }));
      setNotice(`Ingredient category "${created?.name}" added and synced with Admin.`);
    } catch (err) {
      setError(err.message || 'Failed to create ingredient category');
    }
  };

  const handleCreateItem = async (e) => {
    e.preventDefault();
    if (!newItemForm.name.trim() || !newItemForm.uomId) return;
    try {
      const autoSku = `ING-${newItemForm.name.trim().toUpperCase().replace(/[^A-Z0-9]+/g, '').slice(0, 8)}-${Date.now().toString(36).toUpperCase().slice(-4)}`;
      const res = await api.inventory.createItem({
        sku: autoSku,
        name: newItemForm.name.trim(),
        itemType: 'RAW_MATERIAL',
        categoryId: newItemForm.categoryId || undefined,
        uomId: newItemForm.uomId,
        minimumStock: Number(newItemForm.minimumStock || 0),
        currentCost: newItemForm.currentCost !== '' ? Number(newItemForm.currentCost) : 0
      });
      const created = res?.data;
      setNewItemOpen(false);
      setNewItemForm((f) => ({ ...f, name: '', minimumStock: '0', currentCost: '' }));
      await loadContext();
      if (created?.id) {
        setRcvForm((f) => {
          const lines = [...f.lines];
          const emptyIdx = lines.findIndex((l) => !l.inventoryItemId);
          const idx = emptyIdx >= 0 ? emptyIdx : 0;
          lines[idx] = {
            ...lines[idx],
            inventoryItemId: created.id,
            uomId: created.uom_id || '',
            unitCost: created.current_cost ? String(Number(created.current_cost)) : ''
          };
          return { ...f, lines };
        });
      }
      setNotice(`Ingredient "${created?.name}" created and synced with Admin.`);
    } catch (err) {
      setError(err.message || 'Failed to create ingredient');
    }
  };

  const handleSettleSupplier = async (e) => {
    e.preventDefault();
    if (!settleTarget || !settleForm.amount || Number(settleForm.amount) <= 0) return;
    setSubmitting(true);
    setError(null);
    try {
      const modeCfg = PAYMENT_MODE_MAP[settleForm.paymentMode] || PAYMENT_MODE_MAP.UPI;
      await api.inventory.recordSupplierPayment(settleTarget.supplierId, {
        purchaseId: settleTarget.purchaseId || undefined,
        amount: Number(settleForm.amount),
        paymentMethod: modeCfg.paymentMethod,
        paymentSource: modeCfg.paymentSource,
        referenceNumber: settleForm.referenceNumber || undefined,
        notes: settleForm.notes || undefined
      });
      setNotice(`Settled ${fmtCurrency(settleForm.amount)} for ${settleTarget.supplierName}.`);
      setSettleTarget(null);
      setSettleForm({ amount: '', paymentMode: 'UPI', referenceNumber: '', notes: '' });
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to record supplier settlement');
    } finally {
      setSubmitting(false);
    }
  };

  const filteredItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return ctx.items;
    return ctx.items.filter(
      (it) =>
        String(it.name || '').toLowerCase().includes(q) ||
        String(it.category_name || '').toLowerCase().includes(q)
    );
  }, [ctx.items, searchQuery]);

  return (
    <div className="cashier-scroll-viewport" style={{ padding: '16px 20px 32px', background: '#F7F6F4' }}>
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h2 style={{ margin: 0, color: '#111D18', fontSize: '1.4rem', fontWeight: 700 }}>Stock &amp; Purchase Management</h2>
          <div style={{ fontSize: '0.85rem', color: '#5A6B62', marginTop: '2px' }}>
            Real-time shared inventory, multi-line purchases, daily counts, wastage &amp; supplier credits
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <Button variant="secondary" size="sm" onClick={() => setNewItemOpen(true)}>+ Ingredient</Button>
          <Button variant="secondary" size="sm" onClick={() => setNewSupplierOpen(true)}>+ Supplier</Button>
          <Button variant="secondary" size="sm" onClick={loadContext} disabled={loading}>
            {loading ? 'Syncing...' : 'Refresh'}
          </Button>
        </div>
      </div>

      {/* KPI Summary Strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '12px', marginBottom: '16px' }}>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Ingredients</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{ctx.items.length}</div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Stock Valuation</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: '#174D38', marginTop: '4px' }}>{fmtCurrency(totalValuation)}</div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Low-Stock Alerts</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: ctx.lowStockAlerts.length > 0 ? '#B45309' : '#174D38', marginTop: '4px' }}>
            {ctx.lowStockAlerts.length}
          </div>
        </div>
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px 16px' }}>
          <div style={{ fontSize: '0.75rem', color: '#5E6B64', fontWeight: 600, textTransform: 'uppercase' }}>Supplier Credits Due</div>
          <div style={{ fontSize: '1.35rem', fontWeight: 700, color: totalSupplierDues > 0 ? '#B91C1C' : '#174D38', marginTop: '4px' }}>
            {fmtCurrency(totalSupplierDues)}
          </div>
        </div>
      </div>

      {error && <Alert variant="danger" style={{ marginBottom: '12px' }} onClose={() => setError(null)}>{error}</Alert>}
      {notice && <Alert variant="success" style={{ marginBottom: '12px' }} onClose={() => setNotice(null)}>{notice}</Alert>}

      {/* Tab Navigation */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '16px', borderBottom: '1px solid #E2E8E4', paddingBottom: '10px' }}>
        {TABS.map((t) => {
          const active = tab === t.id;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              style={{
                padding: '9px 16px',
                borderRadius: '10px',
                border: active ? '1px solid #125C32' : '1px solid #E6EAE4',
                background: active ? '#125C32' : '#FFFFFF',
                color: active ? '#FFFFFF' : '#111D18',
                fontWeight: 600,
                fontSize: '0.88rem',
                cursor: 'pointer'
              }}
            >
              {t.label}
              {t.id === 'alerts' && ctx.lowStockAlerts.length > 0 ? ` (${ctx.lowStockAlerts.length})` : ''}
              {t.id === 'credits' && unpaidPurchases.length > 0 ? ` (${unpaidPurchases.length})` : ''}
            </button>
          );
        })}
      </div>

      {/* TAB 1: ADD STOCK / PURCHASE */}
      {tab === 'receive' && (
        <form onSubmit={handleReceiveStock} style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '20px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '14px', marginBottom: '18px' }}>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <label className="ui-label" style={{ margin: 0 }}>Supplier</label>
                <button type="button" onClick={() => setNewSupplierOpen(true)} style={{ background: 'none', border: 'none', color: '#174D38', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}>+ Add Supplier</button>
              </div>
              <select className="ui-input" value={rcvForm.supplierId} onChange={(e) => setRcvForm({ ...rcvForm, supplierId: e.target.value })}>
                <option value="">Walk-in / Cash Purchase</option>
                {ctx.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="ui-label">Purchase Date</label>
              <input type="date" className="ui-input" value={rcvForm.purchaseDate} onChange={(e) => setRcvForm({ ...rcvForm, purchaseDate: e.target.value })} />
            </div>

            <div>
              <label className="ui-label">Location</label>
              <select className="ui-input" value={rcvForm.locationId} onChange={(e) => setRcvForm({ ...rcvForm, locationId: e.target.value })}>
                {ctx.locations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>

            <div>
              <label className="ui-label">Supplier Invoice / Ref</label>
              <input className="ui-input" placeholder="e.g., INV-4421" value={rcvForm.invoiceReference} onChange={(e) => setRcvForm({ ...rcvForm, invoiceReference: e.target.value })} />
            </div>
          </div>

          {/* Purchase Lines */}
          <div style={{ border: '1px solid #E2E8E4', borderRadius: '12px', padding: '14px', background: '#FBF8F3', marginBottom: '18px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', flexWrap: 'wrap', gap: '8px' }}>
              <strong style={{ color: '#174D38', fontSize: '0.95rem' }}>Purchased Ingredients</strong>
              <div style={{ display: 'flex', gap: '8px' }}>
                <Button type="button" variant="secondary" size="sm" onClick={() => setNewItemOpen(true)}>+ New Ingredient</Button>
                <Button type="button" variant="secondary" size="sm" onClick={() => setRcvForm((f) => ({ ...f, lines: [...f.lines, emptyLine()] }))}>+ Add Line</Button>
              </div>
            </div>

            {rcvForm.lines.map((ln, idx) => {
              const unitOpts = getLineUnitOptions(ln.inventoryItemId);
              const selectedOpt = unitOpts.find((o) =>
                ln.conversionId ? o.conversionId === ln.conversionId : o.uomId === ln.uomId && !o.conversionId
              ) || unitOpts[0];
              const baseQty = Number(ln.quantity || 0) * Number(selectedOpt?.factor || 1);
              const lineTotal = Number(ln.quantity || 0) * Number(ln.unitCost || 0);
              return (
                <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1.4fr 1fr 1fr 1fr auto', gap: '10px', alignItems: 'end', marginBottom: '10px', background: '#FFFFFF', padding: '10px', borderRadius: '10px', border: '1px solid #E6ECE8' }}>
                  <div>
                    <label className="ui-label">Ingredient</label>
                    <select className="ui-input" value={ln.inventoryItemId} onChange={(e) => updateLine(idx, { inventoryItemId: e.target.value })}>
                      <option value="">Select ingredient...</option>
                      {ctx.items.map((it) => (
                        <option key={it.id} value={it.id}>{it.name} ({it.uom_code})</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="ui-label">Unit / Pack</label>
                    <select
                      className="ui-input"
                      value={selectedOpt?.key || ''}
                      onChange={(e) => {
                        const chosen = unitOpts.find((o) => o.key === e.target.value);
                        if (chosen) updateLine(idx, { uomId: chosen.uomId, conversionId: chosen.conversionId });
                      }}
                    >
                      {unitOpts.length === 0 && <option value="">Select item first</option>}
                      {unitOpts.map((o) => (
                        <option key={o.key} value={o.key}>{o.label}</option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="ui-label">Qty {baseQty > 0 && selectedOpt?.factor > 1 ? `(= ${baseQty.toFixed(2)} ${itemsById[ln.inventoryItemId]?.uom_code || ''})` : ''}</label>
                    <input type="number" step="0.001" min="0" className="ui-input" placeholder="0" value={ln.quantity} onChange={(e) => updateLine(idx, { quantity: e.target.value })} />
                  </div>

                  <div>
                    <label className="ui-label">Price / Unit (₹)</label>
                    <input type="number" step="0.01" min="0" className="ui-input" placeholder="0.00" value={ln.unitCost} onChange={(e) => updateLine(idx, { unitCost: e.target.value })} />
                  </div>

                  <div>
                    <label className="ui-label">Line Total</label>
                    <div style={{ padding: '10px 12px', background: '#F3F6F4', borderRadius: '8px', fontWeight: 700, color: '#174D38' }}>
                      {fmtCurrency(lineTotal)}
                    </div>
                  </div>

                  <div>
                    {rcvForm.lines.length > 1 && (
                      <Button type="button" variant="secondary" size="sm" onClick={() => setRcvForm((f) => ({ ...f, lines: f.lines.filter((_, i) => i !== idx) }))}>
                        Remove
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Payment Status & Method */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '14px', marginBottom: '16px', padding: '14px', borderRadius: '12px', background: '#F4F7F5', border: '1px solid #DCE5DF' }}>
            <div>
              <label className="ui-label">Total Purchase Amount</label>
              <div style={{ fontSize: '1.25rem', fontWeight: 700, color: '#174D38', padding: '6px 0' }}>{fmtCurrency(purchaseTotal)}</div>
            </div>

            <div>
              <label className="ui-label">Payment Status</label>
              <select className="ui-input" value={rcvForm.paymentStatus} onChange={(e) => setRcvForm({ ...rcvForm, paymentStatus: e.target.value })}>
                {PAYMENT_STATUS_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>

            {rcvForm.paymentStatus === 'PARTIAL' && (
              <div>
                <label className="ui-label">Paid Now (₹)</label>
                <input type="number" step="0.01" min="0" max={purchaseTotal} className="ui-input" value={rcvForm.paidAmount} onChange={(e) => setRcvForm({ ...rcvForm, paidAmount: e.target.value })} />
              </div>
            )}

            {rcvForm.paymentStatus !== 'UNPAID' && (
              <div>
                <label className="ui-label">Payment Method</label>
                <select className="ui-input" value={rcvForm.paymentMode} onChange={(e) => setRcvForm({ ...rcvForm, paymentMode: e.target.value })}>
                  {PAYMENT_MODES.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </div>
            )}

            {rcvForm.paymentStatus !== 'PAID' && (
              <div>
                <label className="ui-label">Payment Due Date (Optional)</label>
                <input type="date" className="ui-input" value={rcvForm.dueDate} onChange={(e) => setRcvForm({ ...rcvForm, dueDate: e.target.value })} />
              </div>
            )}

            <div>
              <label className="ui-label">Credit / Outstanding</label>
              <div style={{ fontSize: '1.1rem', fontWeight: 700, color: outstandingCredit > 0 ? '#B91C1C' : '#174D38', padding: '8px 0' }}>
                {fmtCurrency(outstandingCredit)}
              </div>
            </div>
          </div>

          <div style={{ marginBottom: '12px' }}>
            <label className="ui-label">Notes</label>
            <input className="ui-input" placeholder="Optional delivery or quality notes" value={rcvForm.notes} onChange={(e) => setRcvForm({ ...rcvForm, notes: e.target.value })} />
          </div>

          <div className="cashier-sticky-bar">
            <div style={{ display: 'flex', gap: '16px', flexWrap: 'wrap', alignItems: 'center', fontSize: '0.88rem' }}>
              <span>Total: <strong style={{ color: '#174D38' }}>{fmtCurrency(purchaseTotal)}</strong></span>
              <span>Paid: <strong style={{ color: '#174D38' }}>{fmtCurrency(effectivePaidAmount)}</strong></span>
              <span>Credit: <strong style={{ color: outstandingCredit > 0 ? '#B91C1C' : '#174D38' }}>{fmtCurrency(outstandingCredit)}</strong></span>
            </div>
            <Button type="submit" variant="primary" disabled={submitting} style={{ minHeight: '44px' }}>
              {submitting ? 'Recording Purchase...' : 'Save Stock Purchase'}
            </Button>
          </div>
        </form>
      )}

      {/* TAB 2: CURRENT STOCK */}
      {tab === 'current' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px', gap: '10px', flexWrap: 'wrap' }}>
            <input
              className="ui-input"
              style={{ maxWidth: '340px' }}
              placeholder="Search ingredients or categories..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            <span style={{ fontSize: '0.85rem', color: '#5E6B64' }}>Showing {filteredItems.length} ingredients</span>
          </div>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Ingredient</th>
                  <th>Category</th>
                  <th>Physical Stock</th>
                  <th>Reserved</th>
                  <th>Available Stock</th>
                  <th>Reorder Level</th>
                  <th>Rate / Unit</th>
                  <th>Stock Value</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((it) => {
                  const physical = Number(it.total_on_hand ?? it.current_stock ?? 0);
                  const reserved = Number(it.total_reserved ?? 0);
                  const stock = Math.max(0, physical - reserved);
                  const min = Number(it.minimum_stock || 0);
                  const rate = Number(it.current_cost || 0);
                  const isOut = stock <= 0;
                  const isLow = stock > 0 && min > 0 && stock <= min;
                  return (
                    <tr key={it.id}>
                      <td><strong>{it.name}</strong></td>
                      <td>{it.category_name || '—'}</td>
                      <td>{physical.toFixed(2)} {it.uom_code}</td>
                      <td>{reserved.toFixed(2)} {it.uom_code}</td>
                      <td><strong>{stock.toFixed(2)} {it.uom_code}</strong></td>
                      <td>{min.toFixed(2)} {it.uom_code}</td>
                      <td>{fmtCurrency(rate)}</td>
                      <td><strong>{fmtCurrency(physical * rate)}</strong></td>
                      <td>
                        <Badge variant={isOut ? 'danger' : isLow ? 'warning' : 'success'}>
                          {isOut ? 'Out of Stock' : isLow ? 'Low Stock' : 'In Stock'}
                        </Badge>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* TAB 3: DAILY STOCK CHECK */}
      {tab === 'count' && (
        <form onSubmit={handleSubmitBatchCount} style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'end', gap: '12px', flexWrap: 'wrap', marginBottom: '12px' }}>
            <div>
              <label className="ui-label">Location</label>
              <select className="ui-input" value={countLocId} onChange={(e) => setCountLocId(e.target.value)}>
                {ctx.locations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>
            <div style={{ flex: 1, minWidth: '220px' }}>
              <label className="ui-label">Count Notes</label>
              <input className="ui-input" placeholder="e.g., Closing shift count" value={countNotes} onChange={(e) => setCountNotes(e.target.value)} />
            </div>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? 'Submitting...' : 'Submit Daily Stock Check'}
            </Button>
          </div>
          <TableScrollContainer>
            <table className="ui-table" style={{ width: '100%' }}>
              <thead>
                <tr>
                  <th>Ingredient</th>
                  <th>Unit</th>
                  <th>Expected Qty</th>
                  <th>Actual Physical Qty</th>
                  <th>Variance</th>
                  <th>Valuation Rate</th>
                  <th>Est. Stock Value</th>
                  <th>Variance Reason</th>
                </tr>
              </thead>
              <tbody>
                {ctx.items.map((it) => {
                  const expected = Number(it.current_stock || 0);
                  const entry = countInputs[it.id] || {};
                  const hasActual = entry.countedQuantity !== '' && entry.countedQuantity !== undefined;
                  const actual = hasActual ? Number(entry.countedQuantity) : expected;
                  const variance = hasActual ? actual - expected : 0;
                  const rate = Number(it.current_cost || 0);
                  return (
                    <tr key={it.id}>
                      <td><strong>{it.name}</strong></td>
                      <td>{it.uom_code}</td>
                      <td>{expected.toFixed(2)}</td>
                      <td style={{ minWidth: '120px' }}>
                        <input
                          type="number"
                          step="0.001"
                          min="0"
                          className="ui-input"
                          placeholder={expected.toFixed(2)}
                          value={entry.countedQuantity ?? ''}
                          onChange={(e) =>
                            setCountInputs((prev) => ({
                              ...prev,
                              [it.id]: { ...prev[it.id], countedQuantity: e.target.value }
                            }))
                          }
                        />
                      </td>
                      <td style={{ fontWeight: 700, color: variance < 0 ? '#B91C1C' : variance > 0 ? '#174D38' : '#5E6B64' }}>
                        {hasActual ? `${variance >= 0 ? '+' : ''}${variance.toFixed(2)}` : '—'}
                      </td>
                      <td>{fmtCurrency(rate)}</td>
                      <td>{fmtCurrency(actual * rate)}</td>
                      <td style={{ minWidth: '150px' }}>
                        <input
                          className="ui-input"
                          placeholder="Reason if variance"
                          value={entry.reason ?? ''}
                          onChange={(e) =>
                            setCountInputs((prev) => ({
                              ...prev,
                              [it.id]: { ...prev[it.id], reason: e.target.value }
                            }))
                          }
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </TableScrollContainer>
        </form>
      )}

      {/* TAB 4: RECORD WASTAGE */}
      {tab === 'wastage' && (
        <form onSubmit={handleWastage} style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '20px', maxWidth: '820px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px', marginBottom: '16px' }}>
            <div>
              <label className="ui-label">Ingredient</label>
              <select
                className="ui-input"
                value={wasteForm.inventoryItemId}
                onChange={(e) => {
                  const it = itemsById[e.target.value];
                  setWasteForm({ ...wasteForm, inventoryItemId: e.target.value, uomId: it?.uom_id || '' });
                }}
              >
                <option value="">Select ingredient...</option>
                {ctx.items.map((it) => (
                  <option key={it.id} value={it.id}>{it.name} ({Number(it.total_on_hand ?? it.current_stock ?? 0).toFixed(2)} {it.uom_code})</option>
                ))}
              </select>
            </div>

            <div>
              <label className="ui-label">Wastage Quantity</label>
              <input type="number" step="0.001" min="0" className="ui-input" value={wasteForm.quantity} onChange={(e) => setWasteForm({ ...wasteForm, quantity: e.target.value })} />
            </div>

            <div>
              <label className="ui-label">Reason</label>
              <select className="ui-input" value={wasteForm.reason} onChange={(e) => setWasteForm({ ...wasteForm, reason: e.target.value })}>
                <option value="SPOILED">Spoiled</option>
                <option value="DAMAGED">Damaged</option>
                <option value="EXPIRED">Expired</option>
                <option value="SPILLAGE">Spillage</option>
                <option value="PREP_LOSS">Prep Loss</option>
              </select>
            </div>

            <div>
              <label className="ui-label">Location</label>
              <select className="ui-input" value={wasteForm.locationId} onChange={(e) => setWasteForm({ ...wasteForm, locationId: e.target.value })}>
                {ctx.locations.map((l) => (
                  <option key={l.id} value={l.id}>{l.name}</option>
                ))}
              </select>
            </div>
          </div>

          <div style={{ marginBottom: '16px' }}>
            <label className="ui-label">Notes</label>
            <input className="ui-input" placeholder="Optional details" value={wasteForm.notes} onChange={(e) => setWasteForm({ ...wasteForm, notes: e.target.value })} />
          </div>

          <Button type="submit" variant="primary" disabled={submitting}>
            {submitting ? 'Recording...' : 'Record Wastage'}
          </Button>
        </form>
      )}

      {/* TAB 5: SUPPLIER CREDITS & SETTLEMENTS */}
      {tab === 'credits' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          <h3 style={{ margin: '0 0 12px', color: '#174D38', fontSize: '1.05rem' }}>Outstanding Stock Supplier Credits</h3>
          {unpaidPurchases.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: '#5E6B64' }}>No unpaid or partial stock purchase credits.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Purchase #</th>
                    <th>Supplier</th>
                    <th>Date</th>
                    <th>Due Date</th>
                    <th>Total</th>
                    <th>Paid</th>
                    <th>Outstanding</th>
                    <th>Status</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {unpaidPurchases.map((p) => {
                    const out = Math.max(0, Number(p.total_amount || 0) - Number(p.paid_amount || 0));
                    return (
                      <tr key={p.id}>
                        <td><strong>{p.purchase_number}</strong></td>
                        <td>{p.supplier_name || 'Walk-in'}</td>
                        <td>{String(p.purchase_date || '').slice(0, 10)}</td>
                        <td>{p.due_date ? String(p.due_date).slice(0, 10) : '—'}</td>
                        <td>{fmtCurrency(p.total_amount)}</td>
                        <td>{fmtCurrency(p.paid_amount)}</td>
                        <td><strong style={{ color: '#B91C1C' }}>{fmtCurrency(out)}</strong></td>
                        <td><Badge variant="warning">{p.payment_status}</Badge></td>
                        <td>
                          {p.supplier_id && (
                            <Button
                              size="sm"
                              variant="primary"
                              onClick={() => {
                                setSettleTarget({
                                  supplierId: p.supplier_id,
                                  supplierName: p.supplier_name || 'Supplier',
                                  purchaseId: p.id,
                                  purchaseNumber: p.purchase_number,
                                  outstanding: out
                                });
                                setSettleForm({ amount: out.toFixed(2), paymentMode: 'UPI', referenceNumber: '', notes: '' });
                              }}
                            >
                              Settle Due
                            </Button>
                          )}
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

      {/* TAB 6: LOW-STOCK ALERTS */}
      {tab === 'alerts' && (
        <div style={{ background: '#FFFFFF', border: '1px solid #E2E8E4', borderRadius: '14px', padding: '16px' }}>
          {ctx.lowStockAlerts.length === 0 ? (
            <div style={{ padding: '24px', textAlign: 'center', color: '#174D38', fontWeight: 600 }}>All ingredients are above minimum stock levels.</div>
          ) : (
            <TableScrollContainer>
              <table className="ui-table" style={{ width: '100%' }}>
                <thead>
                  <tr>
                    <th>Ingredient</th>
                    <th>Current Stock</th>
                    <th>Minimum Stock</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {ctx.lowStockAlerts.map((a) => (
                    <tr key={a.id}>
                      <td><strong>{a.name}</strong></td>
                      <td style={{ color: '#B91C1C', fontWeight: 700 }}>{Number(a.current_stock || 0).toFixed(2)} {a.uom_code}</td>
                      <td>{Number(a.minimum_stock || 0).toFixed(2)} {a.uom_code}</td>
                      <td>
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => {
                            setRcvForm((f) => ({
                              ...f,
                              lines: [{ inventoryItemId: a.id, quantity: '', uomId: a.uom_id || '', conversionId: '', unitCost: a.current_cost ? String(Number(a.current_cost)) : '' }]
                            }));
                            setTab('receive');
                          }}
                        >
                          Restock Now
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

      {/* Inline + Supplier Modal */}
      {newSupplierOpen && (
        <Modal isOpen onClose={() => setNewSupplierOpen(false)} title="Add New Supplier">
          <form onSubmit={handleCreateSupplier} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label className="ui-label">Supplier Name *</label>
              <input className="ui-input" required value={newSupplierForm.name} onChange={(e) => setNewSupplierForm({ ...newSupplierForm, name: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Phone</label>
              <input className="ui-input" value={newSupplierForm.phone} onChange={(e) => setNewSupplierForm({ ...newSupplierForm, phone: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">GSTIN</label>
              <input className="ui-input" value={newSupplierForm.gstin} onChange={(e) => setNewSupplierForm({ ...newSupplierForm, gstin: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setNewSupplierOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Save Supplier</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Inline + Ingredient Category Modal */}
      {newCategoryOpen && (
        <Modal isOpen onClose={() => setNewCategoryOpen(false)} title="Add Ingredient Category">
          <form onSubmit={handleCreateCategory} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label className="ui-label">Category Name *</label>
              <input className="ui-input" required value={newCategoryName} onChange={(e) => setNewCategoryName(e.target.value)} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setNewCategoryOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Save Category</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Inline + Ingredient Modal */}
      {newItemOpen && (
        <Modal isOpen onClose={() => setNewItemOpen(false)} title="Add New Ingredient">
          <form onSubmit={handleCreateItem} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div>
              <label className="ui-label">Ingredient Name *</label>
              <input className="ui-input" required value={newItemForm.name} onChange={(e) => setNewItemForm({ ...newItemForm, name: e.target.value })} />
            </div>
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <label className="ui-label">Category</label>
                <button type="button" onClick={() => setNewCategoryOpen(true)} style={{ background: 'none', border: 'none', color: '#174D38', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer' }}>+ New Category</button>
              </div>
              <select className="ui-input" value={newItemForm.categoryId} onChange={(e) => setNewItemForm({ ...newItemForm, categoryId: e.target.value })}>
                <option value="">Uncategorized</option>
                {ctx.categories.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="ui-label">Base Unit *</label>
              <select className="ui-input" required value={newItemForm.uomId} onChange={(e) => setNewItemForm({ ...newItemForm, uomId: e.target.value })}>
                {ctx.uoms.map((u) => (
                  <option key={u.id} value={u.id}>{u.name} ({u.code})</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
              <div>
                <label className="ui-label">Min Stock</label>
                <input type="number" step="0.01" min="0" className="ui-input" value={newItemForm.minimumStock} onChange={(e) => setNewItemForm({ ...newItemForm, minimumStock: e.target.value })} />
              </div>
              <div>
                <label className="ui-label">Default Cost / Unit (₹)</label>
                <input type="number" step="0.01" min="0" className="ui-input" value={newItemForm.currentCost} onChange={(e) => setNewItemForm({ ...newItemForm, currentCost: e.target.value })} />
              </div>
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setNewItemOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary">Create Ingredient</Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Supplier Settlement Modal */}
      {settleTarget && (
        <Modal isOpen onClose={() => setSettleTarget(null)} title={`Settle Credit — ${settleTarget.supplierName}`}>
          <form onSubmit={handleSettleSupplier} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#F4F7F5', fontSize: '0.88rem' }}>
              Purchase <strong>{settleTarget.purchaseNumber}</strong> · Outstanding: <strong>{fmtCurrency(settleTarget.outstanding)}</strong>
            </div>
            <div>
              <label className="ui-label">Settlement Amount (₹) *</label>
              <input type="number" step="0.01" min="0.01" max={settleTarget.outstanding} required className="ui-input" value={settleForm.amount} onChange={(e) => setSettleForm({ ...settleForm, amount: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Payment Method *</label>
              <select className="ui-input" value={settleForm.paymentMode} onChange={(e) => setSettleForm({ ...settleForm, paymentMode: e.target.value })}>
                {PAYMENT_MODES.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="ui-label">Reference #</label>
              <input className="ui-input" placeholder="UPI Ref / UTR / Receipt #" value={settleForm.referenceNumber} onChange={(e) => setSettleForm({ ...settleForm, referenceNumber: e.target.value })} />
            </div>
            <div>
              <label className="ui-label">Notes</label>
              <input className="ui-input" value={settleForm.notes} onChange={(e) => setSettleForm({ ...settleForm, notes: e.target.value })} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button type="button" variant="secondary" onClick={() => setSettleTarget(null)}>Cancel</Button>
              <Button type="submit" variant="primary" disabled={submitting}>
                {submitting ? 'Settling...' : 'Confirm Settlement'}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

export default CashierStockManagement;
