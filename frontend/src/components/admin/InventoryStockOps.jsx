import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { ChevronDown, ChevronUp, Plus, Trash2 } from 'lucide-react';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';

export function InventoryStockOps({ activeSection = 'suppliers', preselectedItemId = '', onStockUpdated } = {}) {
  const { subscribe: subscribeRealtime } = useRealtime() || {};
  const [shortagePolicy, setShortagePolicy] = useState('WARNING_ONLY');
  const [locations, setLocations] = useState([]);
  const [selectedLocation, setSelectedLocation] = useState('');
  const [items, setItems] = useState([]);
  const [uoms, setUoms] = useState([]);
  const [suppliers, setSuppliers] = useState([]);
  const [purchases, setPurchases] = useState([]);
  const [stockCounts, setStockCounts] = useState([]);
  const [dashboard, setDashboard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // Simplified inline Add Stock (Daily Purchase) form
  const [showAddDetails, setShowAddDetails] = useState(false);
  const [quickSupplierOpen, setQuickSupplierOpen] = useState(false);
  const [quickSupName, setQuickSupName] = useState('');
  const [quickSupPhone, setQuickSupPhone] = useState('');
  const [poForm, setPoForm] = useState({
    supplierId: '',
    locationId: '',
    invoiceReference: '',
    purchaseDate: new Date().toISOString().slice(0, 10),
    status: 'RECEIVED',
    paymentStatus: 'UNPAID',
    notes: '',
    lines: [{ inventoryItemId: preselectedItemId || '', quantity: '', uomId: '', totalCost: '', expiryDate: '' }]
  });

  // Inline Daily Stock Check state (keyed by item.id -> { actual: '', reason: '' })
  const [checkEntries, setCheckEntries] = useState({});
  const [checkNotes, setCheckNotes] = useState('');

  // Opening Stock form (kept for legacy section='opening' callers)
  const [openingForm, setOpeningForm] = useState({
    inventoryItemId: '',
    locationId: '',
    quantity: '',
    uomId: '',
    unitCost: '',
    effectiveDate: new Date().toISOString().slice(0, 10),
    notes: ''
  });

  // Supplier modal
  const [supModal, setSupModal] = useState({ open: false, editing: null });
  const [supForm, setSupForm] = useState({ name: '', contactPerson: '', phone: '', email: '', gstin: '', paymentTerms: '' });
  const [payModal, setPayModal] = useState({ open: false, supplier: null });
  const [payForm, setPayForm] = useState({ amount: '', paymentMethod: 'BANK_TRANSFER', referenceNumber: '', notes: '' });

  // Complete Costing modal
  const [costModal, setCostModal] = useState({ open: false, purchase: null, lineCosts: {} });

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [locRes, itemRes, uomRes, supRes, purRes, cntRes, dashRes, polRes] = await Promise.all([
        api.inventory.listLocations().catch(() => ({ data: [] })),
        api.inventory.listItems({ limit: 200 }).catch(() => ({ data: [] })),
        api.inventory.listUoms().catch(() => ({ data: [] })),
        api.inventory.listSuppliers().catch(() => ({ data: [] })),
        api.inventory.listPurchases(selectedLocation ? { locationId: selectedLocation } : {}).catch(() => ({ data: [] })),
        api.inventory.listStockCounts(selectedLocation ? { locationId: selectedLocation } : {}).catch(() => ({ data: [] })),
        api.inventory.getDashboard(selectedLocation).catch(() => ({ data: null })),
        api.inventory.getShortagePolicy(selectedLocation).catch(() => ({ data: null }))
      ]);
      const locs = locRes?.data || [];
      setLocations(locs);
      const itemList = itemRes?.data || [];
      setItems(itemList);
      setUoms(uomRes?.data || []);
      setSuppliers(supRes?.data || []);
      setPurchases(purRes?.data || []);
      setStockCounts(cntRes?.data || []);
      setDashboard(dashRes?.data || null);
      if (polRes?.data?.policy) setShortagePolicy(polRes.data.policy);
      setPoForm((prev) => ({
        ...prev,
        locationId: prev.locationId || locs[0]?.id || ''
      }));
    } catch (err) {
      setError(err.message || 'Failed to load stock operations');
    } finally {
      setLoading(false);
    }
  }, [selectedLocation]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (preselectedItemId && items.length > 0) {
      const it = items.find((x) => x.id === preselectedItemId);
      setPoForm((prev) => ({
        ...prev,
        lines: [{
          inventoryItemId: preselectedItemId,
          quantity: prev.lines[0]?.quantity || '',
          uomId: it?.purchase_uom_id || it?.uom_id || '',
          totalCost: prev.lines[0]?.totalCost || '',
          expiryDate: ''
        }]
      }));
    }
  }, [preselectedItemId, items]);

  useEffect(() => {
    if (!subscribeRealtime) return undefined;
    return subscribeRealtime(['inventory.updated'], () => loadData());
  }, [subscribeRealtime, loadData]);

  const handlePolicyChange = async (nextPolicy) => {
    try {
      await api.inventory.updateShortagePolicy({ policy: nextPolicy, locationId: selectedLocation || null });
      setShortagePolicy(nextPolicy);
      setNotice(`Stock shortage policy updated to ${nextPolicy}.`);
    } catch (err) {
      setError(err.message || 'Failed to update stock shortage policy');
    }
  };

  const handleInitOpeningStock = async (e) => {
    e.preventDefault();
    if (!openingForm.inventoryItemId || !openingForm.quantity) {
      setError('Ingredient and quantity are required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.initializeOpeningStock({
        ...openingForm,
        locationId: openingForm.locationId || selectedLocation || undefined
      });
      setNotice('Opening stock recorded in stock ledger.');
      setOpeningForm({
        inventoryItemId: '',
        locationId: '',
        quantity: '',
        uomId: '',
        unitCost: '',
        effectiveDate: new Date().toISOString().slice(0, 10),
        notes: ''
      });
      await loadData();
      if (onStockUpdated) onStockUpdated();
    } catch (err) {
      setError(err.message || 'Failed to initialize opening stock');
    } finally {
      setSubmitting(false);
    }
  };

  const handleQuickCreateSupplier = async () => {
    if (!quickSupName.trim()) return;
    try {
      const res = await api.inventory.createSupplier({
        name: quickSupName.trim(),
        phone: quickSupPhone.trim() || undefined
      });
      await loadData();
      if (res?.data?.id) {
        setPoForm((p) => ({ ...p, supplierId: res.data.id }));
      }
      setQuickSupName('');
      setQuickSupPhone('');
      setQuickSupplierOpen(false);
    } catch (err) {
      setError(err.message || 'Failed to add supplier');
    }
  };

  const handleSaveSupplier = async () => {
    if (!supForm.name.trim()) {
      setError('Supplier name is required.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      if (supModal.editing) {
        await api.inventory.updateSupplier(supModal.editing.id, supForm);
      } else {
        await api.inventory.createSupplier(supForm);
      }
      setSupModal({ open: false, editing: null });
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to save supplier');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordSupplierPayment = async () => {
    if (!payModal.supplier || !payForm.amount) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.recordSupplierPayment(payModal.supplier.id, payForm);
      setPayModal({ open: false, supplier: null });
      setNotice('Supplier payment recorded (stock unchanged).');
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to record supplier payment');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCreatePurchase = async (e) => {
    if (e) e.preventDefault();
    const validLines = poForm.lines.filter((l) => l.inventoryItemId && Number(l.quantity) > 0);
    if (validLines.length === 0 || validLines.length !== poForm.lines.length) {
      setError('Every item row must have an ingredient and a positive quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      const mappedItems = validLines.map((ln) => {
        const qty = Number(ln.quantity);
        const total = Number(ln.totalCost || 0);
        const unitCost = qty > 0 && total > 0 ? (total / qty).toFixed(4) : '';
        return {
          inventoryItemId: ln.inventoryItemId,
          quantity: ln.quantity,
          uomId: ln.uomId || undefined,
          unitCost,
          expiryDate: ln.expiryDate || undefined
        };
      });

      await api.inventory.createPurchase({
        supplierId: poForm.supplierId || undefined,
        locationId: poForm.locationId || selectedLocation || locations[0]?.id || undefined,
        invoiceReference: poForm.invoiceReference || undefined,
        purchaseDate: poForm.purchaseDate,
        status: poForm.status,
        paymentStatus: poForm.paymentStatus,
        notes: poForm.notes || undefined,
        items: mappedItems
      });

      setNotice(
        poForm.status === 'RECEIVED'
          ? 'Stock added and inventory updated.'
          : 'Purchase order saved (stock will increase when goods are received).'
      );
      setPoForm((prev) => ({
        ...prev,
        invoiceReference: '',
        notes: '',
        lines: [{ inventoryItemId: '', quantity: '', uomId: '', totalCost: '', expiryDate: '' }]
      }));
      await loadData();
      if (onStockUpdated) onStockUpdated();
    } catch (err) {
      setError(err.message || 'Failed to save stock purchase');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReceivePo = async (id) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.receivePurchase(id);
      setNotice('Goods received and stock updated.');
      await loadData();
      if (onStockUpdated) onStockUpdated();
    } catch (err) {
      setError(err.message || 'Failed to receive purchase order');
    } finally {
      setSubmitting(false);
    }
  };

  const openCostCompletion = async (po) => {
    try {
      const res = await api.inventory.getPurchase(po.id);
      const detail = res?.data;
      const costs = {};
      (detail?.items || []).forEach((it) => {
        costs[it.id] = it.unit_cost !== null ? String(it.unit_cost) : '';
      });
      setCostModal({ open: true, purchase: detail, lineCosts: costs });
    } catch (err) {
      setError(err.message || 'Failed to load purchase details');
    }
  };

  const handleCompleteCosting = async () => {
    if (!costModal.purchase) return;
    const payload = (costModal.purchase.items || [])
      .filter((it) => costModal.lineCosts[it.id] !== '' && costModal.lineCosts[it.id] !== undefined)
      .map((it) => ({ purchaseItemId: it.id, unitCost: Number(costModal.lineCosts[it.id]) }));
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.completePurchaseCosting(costModal.purchase.id, payload);
      setCostModal({ open: false, purchase: null, lineCosts: {} });
      setNotice('Purchase costing completed.');
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to complete purchase costing');
    } finally {
      setSubmitting(false);
    }
  };

  // Daily Stock Check Submit (only submits rows where user actually entered a quantity — never treats blank as zero!)
  const filledCheckLines = useMemo(() => {
    return items
      .filter((it) => {
        const entry = checkEntries[it.id];
        return entry && entry.actual !== '' && entry.actual !== null && entry.actual !== undefined;
      })
      .map((it) => {
        const entry = checkEntries[it.id];
        const expected = Number(it.total_on_hand || 0);
        const actual = Number(entry.actual);
        const diff = actual - expected;
        return {
          item: it,
          expected,
          actual,
          diff,
          reason: entry.reason || ''
        };
      });
  }, [items, checkEntries]);

  const handleSubmitInlineStockCheck = async (e) => {
    e.preventDefault();
    if (filledCheckLines.length === 0) {
      setError('Enter the actual physical quantity for at least one ingredient.');
      return;
    }
    const missingReason = filledCheckLines.find((l) => Math.abs(l.diff) > 0.0001 && !l.reason.trim());
    if (missingReason) {
      setError(`Please enter a short reason for the difference on "${missingReason.item.name}".`);
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.submitStockCount({
        locationId: selectedLocation || locations[0]?.id || undefined,
        countType: 'DAILY',
        notes: checkNotes || 'Daily physical stock check',
        lines: filledCheckLines.map((l) => ({
          inventoryItemId: l.item.id,
          countedQuantity: l.actual,
          uomId: l.item.uom_id || undefined,
          reason: l.reason.trim() || 'Matched expected stock'
        }))
      });
      setNotice(`Daily stock check submitted for ${filledCheckLines.length} ingredient(s).`);
      setCheckEntries({});
      setCheckNotes('');
      await loadData();
      if (onStockUpdated) onStockUpdated();
    } catch (err) {
      setError(err.message || 'Failed to submit stock check');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReviewCount = async (sessionId, decision) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.reviewStockCount(sessionId, { decision });
      setNotice(`Stock check ${decision === 'APPROVED' ? 'approved and applied' : 'rejected'}.`);
      await loadData();
      if (onStockUpdated) onStockUpdated();
    } catch (err) {
      setError(err.message || 'Failed to review stock check');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* DASHBOARD SHORTAGE POLICY & RESERVATIONS */}
      {activeSection === 'dashboard' && dashboard && (
        <div className="card" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
            <strong>Stock Shortage Policy</strong>
            <select className="input" style={{ width: 'auto' }} value={shortagePolicy} onChange={(e) => handlePolicyChange(e.target.value)}>
              <option value="WARNING_ONLY">Warning Only (Non-Blocking)</option>
              <option value="ALLOW_NEGATIVE">Allow Negative Stock</option>
              <option value="BLOCK_WHEN_OUT">Block When Out of Stock</option>
            </select>
          </div>
          <div className="text-xs text-muted">
            Active Reservations: <strong>{dashboard.activeReservations?.length || 0}</strong>
          </div>
        </div>
      )}

      {/* OPENING STOCK (legacy direct access) */}
      {activeSection === 'opening' && (
        <div className="card" style={{ padding: '20px' }}>
          <h3 style={{ margin: '0 0 6px', fontSize: '1.05rem', fontWeight: 700 }}>Opening Stock Initialization</h3>
          <form onSubmit={handleInitOpeningStock} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px', marginTop: '12px' }}>
            <select className="input" value={openingForm.inventoryItemId} onChange={(e) => {
              const it = items.find((x) => x.id === e.target.value);
              setOpeningForm({ ...openingForm, inventoryItemId: e.target.value, uomId: it?.uom_id || '' });
            }} required>
              <option value="">Select Ingredient *</option>
              {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
            </select>
            <input className="input" type="number" step="0.01" placeholder="Opening Qty *" value={openingForm.quantity} onChange={(e) => setOpeningForm({ ...openingForm, quantity: e.target.value })} required />
            <select className="input" value={openingForm.uomId} onChange={(e) => setOpeningForm({ ...openingForm, uomId: e.target.value })}>
              <option value="">Unit</option>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
            <input className="input" type="number" step="0.01" placeholder="Unit Cost (₹)" value={openingForm.unitCost} onChange={(e) => setOpeningForm({ ...openingForm, unitCost: e.target.value })} />
            <Button type="submit" variant="primary" disabled={submitting}>Save Opening Stock</Button>
          </form>
        </div>
      )}

      {/* SUPPLIERS */}
      {activeSection === 'suppliers' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Supplier Management</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Manage suppliers, phone numbers, purchase history, and outstanding payments.</p>
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setSupForm({ name: '', contactPerson: '', phone: '', email: '', gstin: '', paymentTerms: '' });
                setSupModal({ open: true, editing: null });
              }}
            >
              + Add Supplier
            </Button>
          </div>
          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th>Phone</th>
                  <th>Purchases</th>
                  <th>Outstanding</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.length === 0 ? (
                  <tr><td colSpan="6" className="text-muted text-center">No suppliers added yet.</td></tr>
                ) : suppliers.map((s) => (
                  <tr key={s.id}>
                    <td style={{ fontWeight: 600 }}>{s.name}</td>
                    <td className="text-xs">{s.phone || s.contact_person || '—'}</td>
                    <td className="text-xs">{s.purchases_count || 0} (₹{Number(s.total_purchased || 0).toFixed(2)})</td>
                    <td className="mono" style={{ fontWeight: 600 }}>₹{Number(s.outstanding_payable || 0).toFixed(2)}</td>
                    <td><Badge variant={s.is_active ? 'success' : 'secondary'}>{s.is_active ? 'Active' : 'Inactive'}</Badge></td>
                    <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                      <Button size="sm" variant="secondary" onClick={() => {
                        setPayForm({ amount: String(Number(s.outstanding_payable || 0) || ''), paymentMethod: 'BANK_TRANSFER', referenceNumber: '', notes: '' });
                        setPayModal({ open: true, supplier: s });
                      }}>Pay</Button>
                      <Button size="sm" variant="secondary" onClick={() => {
                        setSupForm({ name: s.name, contactPerson: s.contact_person || '', phone: s.phone || '', email: s.email || '', gstin: s.gstin || '', paymentTerms: s.payment_terms || '' });
                        setSupModal({ open: true, editing: s });
                      }}>Edit</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollContainer>
        </div>
      )}

      {/* ADD STOCK — SIMPLIFIED DAILY PURCHASE WORKFLOW */}
      {activeSection === 'purchases' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="card" style={{ padding: '20px' }}>
            <h3 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 700 }}>Add Stock (Daily Purchase)</h3>
            <p className="text-xs text-muted" style={{ margin: '0 0 14px' }}>
              Select the ingredient, quantity purchased, unit, and total cost. Stock updates immediately when received.
            </p>

            <form onSubmit={handleCreatePurchase} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              {poForm.lines.map((ln, idx) => {
                const it = items.find((x) => x.id === ln.inventoryItemId);
                const currentQty = Number(it?.total_on_hand || 0);
                const addQty = Number(ln.quantity || 0);
                const totalCost = Number(ln.totalCost || 0);
                const unitCost = addQty > 0 && totalCost > 0 ? (totalCost / addQty).toFixed(2) : null;
                const unitLabel = uoms.find((u) => u.id === ln.uomId)?.code || it?.uom_code || '';
                return (
                  <div key={idx} style={{ padding: '12px', border: '1px solid var(--color-border)', borderRadius: '10px', background: '#fafafa' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px', alignItems: 'end' }}>
                      <div>
                        <label className="text-xs font-bold">1. Ingredient *</label>
                        <select
                          className="input"
                          value={ln.inventoryItemId}
                          onChange={(e) => {
                            const picked = items.find((x) => x.id === e.target.value);
                            const next = [...poForm.lines];
                            next[idx] = {
                              ...next[idx],
                              inventoryItemId: e.target.value,
                              uomId: picked?.purchase_uom_id || picked?.uom_id || next[idx].uomId
                            };
                            setPoForm({ ...poForm, lines: next });
                          }}
                          required
                        >
                          <option value="">Select ingredient...</option>
                          {items.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="text-xs font-bold">2. Quantity Purchased *</label>
                        <input
                          className="input"
                          type="number"
                          step="0.01"
                          min="0.01"
                          placeholder="e.g. 5"
                          value={ln.quantity}
                          onChange={(e) => {
                            const next = [...poForm.lines];
                            next[idx].quantity = e.target.value;
                            setPoForm({ ...poForm, lines: next });
                          }}
                          required
                        />
                      </div>
                      <div>
                        <label className="text-xs font-bold">3. Measurement Unit</label>
                        <select
                          className="input"
                          value={ln.uomId}
                          onChange={(e) => {
                            const next = [...poForm.lines];
                            next[idx].uomId = e.target.value;
                            setPoForm({ ...poForm, lines: next });
                          }}
                        >
                          <option value="">Default unit</option>
                          {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
                        </select>
                      </div>
                      <div>
                        <label className="text-xs font-bold">4. Total Cost (₹)</label>
                        <input
                          className="input"
                          type="number"
                          step="0.01"
                          min="0"
                          placeholder="e.g. 390"
                          value={ln.totalCost}
                          onChange={(e) => {
                            const next = [...poForm.lines];
                            next[idx].totalCost = e.target.value;
                            setPoForm({ ...poForm, lines: next });
                          }}
                        />
                      </div>
                      {poForm.lines.length > 1 && (
                        <div>
                          <Button
                            type="button"
                            size="sm"
                            variant="danger"
                            onClick={() => setPoForm({ ...poForm, lines: poForm.lines.filter((_, i) => i !== idx) })}
                          >
                            <Trash2 size={14} />
                          </Button>
                        </div>
                      )}
                    </div>

                    {it && addQty > 0 && (
                      <div style={{ marginTop: '8px', fontSize: '0.82rem', color: '#065f46', background: '#ecfdf5', padding: '6px 10px', borderRadius: '6px' }}>
                        Current stock: <strong>{currentQty.toFixed(2)} {it.uom_code || ''}</strong> · Adding: <strong>{addQty} {unitLabel}</strong> · New stock: <strong>{(currentQty + addQty).toFixed(2)} {it.uom_code || ''}</strong>
                        {unitCost && <> · Unit cost: <strong>₹{unitCost}/{unitLabel || 'unit'}</strong></>}
                      </div>
                    )}
                  </div>
                );
              })}

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() => setPoForm({
                    ...poForm,
                    lines: [...poForm.lines, { inventoryItemId: '', quantity: '', uomId: '', totalCost: '', expiryDate: '' }]
                  })}
                >
                  <Plus size={14} style={{ marginRight: '4px' }} /> Add Another Item
                </Button>

                <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexWrap: 'wrap' }}>
                  <select className="input" style={{ width: 'auto', minWidth: '180px' }} value={poForm.supplierId} onChange={(e) => setPoForm({ ...poForm, supplierId: e.target.value })}>
                    <option value="">Supplier (Optional)</option>
                    {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  <button
                    type="button"
                    onClick={() => setQuickSupplierOpen((v) => !v)}
                    style={{ background: 'none', border: 'none', color: 'var(--color-primary, #16a34a)', fontSize: '0.8rem', fontWeight: 700, cursor: 'pointer' }}
                  >
                    + Quick Supplier
                  </button>
                  <Button type="submit" variant="primary" disabled={submitting}>
                    {submitting ? 'Saving...' : '5. Save Stock'}
                  </Button>
                </div>
              </div>

              {quickSupplierOpen && (
                <div style={{ display: 'flex', gap: '8px', padding: '10px', background: '#f9fafb', borderRadius: '8px', flexWrap: 'wrap' }}>
                  <input className="input" style={{ flex: '1 1 180px' }} placeholder="Supplier name *" value={quickSupName} onChange={(e) => setQuickSupName(e.target.value)} />
                  <input className="input" style={{ flex: '1 1 150px' }} placeholder="Phone (optional)" value={quickSupPhone} onChange={(e) => setQuickSupPhone(e.target.value)} />
                  <Button type="button" size="sm" variant="primary" onClick={handleQuickCreateSupplier}>Save Supplier</Button>
                </div>
              )}

              {/* Expandable Additional Details */}
              <button
                type="button"
                onClick={() => setShowAddDetails((v) => !v)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '8px 12px',
                  borderRadius: '8px',
                  border: '1px solid var(--color-border)',
                  background: '#ffffff',
                  cursor: 'pointer',
                  fontSize: '0.84rem',
                  fontWeight: 600
                }}
              >
                <span>Additional Details (Purchase Order mode, Bill #, Date, Payment, Notes)</span>
                {showAddDetails ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>

              {showAddDetails && (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px', padding: '12px', border: '1px solid var(--color-border)', borderRadius: '8px' }}>
                  <div>
                    <label className="text-xs font-bold">Receiving Stage</label>
                    <select className="input" value={poForm.status} onChange={(e) => setPoForm({ ...poForm, status: e.target.value })}>
                      <option value="RECEIVED">Goods Received Now (Increases Stock)</option>
                      <option value="ORDERED">Purchase Order Only (Receive Later)</option>
                    </select>
                  </div>
                  <div>
                    <label className="text-xs font-bold">Supplier Invoice / Bill #</label>
                    <input className="input" placeholder="e.g. INV-441" value={poForm.invoiceReference} onChange={(e) => setPoForm({ ...poForm, invoiceReference: e.target.value })} />
                  </div>
                  <div>
                    <label className="text-xs font-bold">Purchase Date</label>
                    <input className="input" type="date" value={poForm.purchaseDate} onChange={(e) => setPoForm({ ...poForm, purchaseDate: e.target.value })} />
                  </div>
                  <div>
                    <label className="text-xs font-bold">Payment Status</label>
                    <select className="input" value={poForm.paymentStatus} onChange={(e) => setPoForm({ ...poForm, paymentStatus: e.target.value })}>
                      <option value="UNPAID">Unpaid / Credit</option>
                      <option value="PAID">Paid</option>
                    </select>
                  </div>
                  <div style={{ gridColumn: '1 / -1' }}>
                    <label className="text-xs font-bold">Notes</label>
                    <input className="input" placeholder="Optional notes..." value={poForm.notes} onChange={(e) => setPoForm({ ...poForm, notes: e.target.value })} />
                  </div>
                </div>
              )}
            </form>
          </div>

          <div className="card" style={{ padding: '20px' }}>
            <h4 style={{ margin: '0 0 12px', fontSize: '0.95rem', fontWeight: 700 }}>Recent Purchases &amp; Goods Receipts</h4>
            <TableScrollContainer>
              <table className="table">
                <thead>
                  <tr>
                    <th>PO #</th>
                    <th>Supplier</th>
                    <th>Bill Ref</th>
                    <th>Date</th>
                    <th>Status</th>
                    <th>Costing</th>
                    <th>Total</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {purchases.length === 0 ? (
                    <tr><td colSpan="8" className="text-muted text-center">No stock purchases recorded yet.</td></tr>
                  ) : purchases.map((p) => (
                    <tr key={p.id}>
                      <td><code>{p.purchase_number}</code></td>
                      <td>{p.supplier_name || 'Direct Purchase'}</td>
                      <td className="text-xs">{p.invoice_reference || '—'}</td>
                      <td className="text-xs">{String(p.purchase_date).slice(0, 10)}</td>
                      <td><Badge variant={p.status === 'RECEIVED' ? 'success' : 'warning'}>{p.status}</Badge></td>
                      <td>{p.costing_incomplete ? <Badge variant="warning">Cost Missing</Badge> : <Badge variant="success">Complete</Badge>}</td>
                      <td className="mono">₹{Number(p.total_amount || 0).toFixed(2)}</td>
                      <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                        {p.status === 'ORDERED' && (
                          <Button size="sm" variant="primary" disabled={submitting} onClick={() => handleReceivePo(p.id)}>Receive Goods</Button>
                        )}
                        {p.costing_incomplete && (
                          <Button size="sm" variant="secondary" onClick={() => openCostCompletion(p)}>Complete Costing</Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          </div>
        </div>
      )}

      {/* DAILY STOCK CHECK — SIMPLE EXPECTED / ACTUAL / DIFFERENCE TABLE */}
      {activeSection === 'counts' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div className="card" style={{ padding: '20px' }}>
            <h3 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 700 }}>Daily Stock Check</h3>
            <p className="text-xs text-muted" style={{ margin: '0 0 14px' }}>
              Enter the actual quantity physically available. Blank rows are skipped and never treated as zero.
            </p>
            <form onSubmit={handleSubmitInlineStockCheck} style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
              <TableScrollContainer>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Ingredient</th>
                      <th className="text-right">Expected Stock</th>
                      <th style={{ width: '150px' }}>Actual Stock</th>
                      <th className="text-right">Difference</th>
                      <th>Reason (if different)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.length === 0 ? (
                      <tr><td colSpan="5" className="text-muted text-center">No ingredients available to count.</td></tr>
                    ) : items.map((it) => {
                      const entry = checkEntries[it.id] || { actual: '', reason: '' };
                      const expected = Number(it.total_on_hand || 0);
                      const hasVal = entry.actual !== '' && entry.actual !== null && entry.actual !== undefined;
                      const diff = hasVal ? Number(entry.actual) - expected : null;
                      return (
                        <tr key={it.id}>
                          <td style={{ fontWeight: 600 }}>{it.name}</td>
                          <td className="text-right mono">{expected.toFixed(2)} {it.uom_code || ''}</td>
                          <td>
                            <input
                              className="input"
                              type="number"
                              step="0.01"
                              min="0"
                              placeholder="Enter qty..."
                              value={entry.actual}
                              onChange={(e) => setCheckEntries((prev) => ({
                                ...prev,
                                [it.id]: { ...entry, actual: e.target.value }
                              }))}
                            />
                          </td>
                          <td className="text-right mono" style={{ fontWeight: 700, color: diff === null ? 'var(--color-text-muted)' : (diff < 0 ? 'var(--color-danger)' : (diff > 0 ? 'var(--color-success)' : 'inherit')) }}>
                            {diff === null ? '—' : `${diff > 0 ? '+' : ''}${diff.toFixed(2)} ${it.uom_code || ''}`}
                          </td>
                          <td>
                            {diff !== null && Math.abs(diff) > 0.0001 ? (
                              <input
                                className="input"
                                placeholder="Why is it different? *"
                                value={entry.reason}
                                onChange={(e) => setCheckEntries((prev) => ({
                                  ...prev,
                                  [it.id]: { ...entry, reason: e.target.value }
                                }))}
                                required
                              />
                            ) : (
                              <span className="text-xs text-muted">{diff === 0 ? 'Matched' : 'Leave blank to skip'}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </TableScrollContainer>

              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
                <input
                  className="input"
                  style={{ flex: '1 1 240px', maxWidth: '400px' }}
                  placeholder="Optional check notes..."
                  value={checkNotes}
                  onChange={(e) => setCheckNotes(e.target.value)}
                />
                <Button type="submit" variant="primary" disabled={submitting || filledCheckLines.length === 0}>
                  {submitting ? 'Submitting...' : `Submit Stock Check (${filledCheckLines.length})`}
                </Button>
              </div>
            </form>
          </div>

          <div className="card" style={{ padding: '20px' }}>
            <h4 style={{ margin: '0 0 12px', fontSize: '0.95rem', fontWeight: 700 }}>Stock Check History &amp; Approvals</h4>
            <TableScrollContainer>
              <table className="table">
                <thead>
                  <tr>
                    <th>Session</th>
                    <th>Type</th>
                    <th>Items Checked</th>
                    <th>Total Variance</th>
                    <th>Status</th>
                    <th style={{ textAlign: 'right' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {stockCounts.length === 0 ? (
                    <tr><td colSpan="6" className="text-muted text-center">No stock checks recorded yet.</td></tr>
                  ) : stockCounts.map((sc) => (
                    <tr key={sc.id}>
                      <td><code>{sc.session_code}</code></td>
                      <td className="text-xs">{sc.count_type}</td>
                      <td>{sc.lines_count}</td>
                      <td className="mono">{Number(sc.total_abs_variance || 0).toFixed(2)}</td>
                      <td>
                        <Badge variant={sc.approval_status === 'PENDING_APPROVAL' ? 'warning' : (sc.approval_status === 'REJECTED' ? 'danger' : 'success')}>
                          {sc.approval_status}
                        </Badge>
                      </td>
                      <td style={{ textAlign: 'right', display: 'flex', gap: '6px', justifyContent: 'flex-end' }}>
                        {sc.approval_status === 'PENDING_APPROVAL' && (
                          <>
                            <Button size="sm" variant="primary" disabled={submitting} onClick={() => handleReviewCount(sc.id, 'APPROVED')}>Approve</Button>
                            <Button size="sm" variant="secondary" disabled={submitting} onClick={() => handleReviewCount(sc.id, 'REJECTED')}>Reject</Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          </div>
        </div>
      )}

      {/* SUPPLIER MODAL */}
      <Modal
        isOpen={supModal.open}
        onClose={() => setSupModal({ open: false, editing: null })}
        title={supModal.editing ? 'Edit Supplier' : 'Add Supplier'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setSupModal({ open: false, editing: null })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSaveSupplier}>Save Supplier</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <input className="input" placeholder="Supplier Name *" value={supForm.name} onChange={(e) => setSupForm({ ...supForm, name: e.target.value })} />
          <input className="input" placeholder="Contact Person" value={supForm.contactPerson} onChange={(e) => setSupForm({ ...supForm, contactPerson: e.target.value })} />
          <input className="input" placeholder="Phone Number" value={supForm.phone} onChange={(e) => setSupForm({ ...supForm, phone: e.target.value })} />
          <input className="input" placeholder="Email" value={supForm.email} onChange={(e) => setSupForm({ ...supForm, email: e.target.value })} />
          <input className="input" placeholder="GSTIN" value={supForm.gstin} onChange={(e) => setSupForm({ ...supForm, gstin: e.target.value })} />
          <input className="input" placeholder="Payment Terms (e.g. Net 15)" value={supForm.paymentTerms} onChange={(e) => setSupForm({ ...supForm, paymentTerms: e.target.value })} />
        </div>
      </Modal>

      {/* SUPPLIER PAYMENT MODAL */}
      <Modal
        isOpen={payModal.open}
        onClose={() => setPayModal({ open: false, supplier: null })}
        title={payModal.supplier ? `Record Payment — ${payModal.supplier.name}` : 'Record Payment'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setPayModal({ open: false, supplier: null })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleRecordSupplierPayment}>Record Payment</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <input className="input" type="number" step="0.01" placeholder="Amount (₹) *" value={payForm.amount} onChange={(e) => setPayForm({ ...payForm, amount: e.target.value })} />
          <select className="input" value={payForm.paymentMethod} onChange={(e) => setPayForm({ ...payForm, paymentMethod: e.target.value })}>
            <option value="CASH">Cash</option>
            <option value="UPI">UPI</option>
            <option value="BANK_TRANSFER">Bank Transfer</option>
          </select>
          <input className="input" placeholder="Reference / UTR" value={payForm.referenceNumber} onChange={(e) => setPayForm({ ...payForm, referenceNumber: e.target.value })} />
          <input className="input" placeholder="Notes" value={payForm.notes} onChange={(e) => setPayForm({ ...payForm, notes: e.target.value })} />
        </div>
      </Modal>

      {/* COMPLETE COSTING MODAL */}
      <Modal
        isOpen={costModal.open}
        onClose={() => setCostModal({ open: false, purchase: null, lineCosts: {} })}
        title={costModal.purchase ? `Complete Costing — ${costModal.purchase.purchase_number}` : 'Complete Costing'}
        footer={
          <>
            <Button variant="secondary" onClick={() => setCostModal({ open: false, purchase: null, lineCosts: {} })}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleCompleteCosting}>Save Costs</Button>
          </>
        }
      >
        {costModal.purchase && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {(costModal.purchase.items || []).map((it) => (
              <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                <span className="text-xs"><strong>{it.ingredient_name}</strong> ({Number(it.input_quantity)} {it.input_uom_code || it.base_uom_code})</span>
                <input
                  className="input"
                  style={{ width: '120px' }}
                  type="number"
                  step="0.01"
                  placeholder="Unit Cost (₹)"
                  value={costModal.lineCosts[it.id] || ''}
                  onChange={(e) => setCostModal({ ...costModal, lineCosts: { ...costModal.lineCosts, [it.id]: e.target.value } })}
                />
              </div>
            ))}
          </div>
        )}
      </Modal>
    </div>
  );
}
