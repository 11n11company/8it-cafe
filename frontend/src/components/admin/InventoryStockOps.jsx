import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../common/Button';
import { Modal } from '../common/Modal';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';

export function InventoryStockOps({ activeSection = 'suppliers' }) {
  const { subscribe: subscribeRealtime } = useRealtime();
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

  // Opening Stock form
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

  // Purchase modal
  const [poModalOpen, setPoModalOpen] = useState(false);
  const [poForm, setPoForm] = useState({
    supplierId: '',
    locationId: '',
    invoiceReference: '',
    purchaseDate: new Date().toISOString().slice(0, 10),
    status: 'RECEIVED',
    paymentStatus: 'UNPAID',
    notes: '',
    lines: [{ inventoryItemId: '', quantity: '', uomId: '', unitCost: '', expiryDate: '' }]
  });

  // Complete Costing modal
  const [costModal, setCostModal] = useState({ open: false, purchase: null, lineCosts: {} });

  // Stock count modal
  const [cntModalOpen, setCntModalOpen] = useState(false);
  const [cntForm, setCntForm] = useState({
    locationId: '',
    countType: 'PERIODIC',
    notes: '',
    lines: [{ inventoryItemId: '', countedQuantity: '', uomId: '', reason: '' }]
  });

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [locRes, itemRes, uomRes, supRes, purRes, cntRes, dashRes, polRes] = await Promise.all([
        api.inventory.listLocations().catch(() => ({ data: [] })),
        api.inventory.listItems({ limit: 100 }).catch(() => ({ data: [] })),
        api.inventory.listUoms().catch(() => ({ data: [] })),
        api.inventory.listSuppliers().catch(() => ({ data: [] })),
        api.inventory.listPurchases(selectedLocation ? { locationId: selectedLocation } : {}).catch(() => ({ data: [] })),
        api.inventory.listStockCounts(selectedLocation ? { locationId: selectedLocation } : {}).catch(() => ({ data: [] })),
        api.inventory.getDashboard(selectedLocation).catch(() => ({ data: null })),
        api.inventory.getShortagePolicy(selectedLocation).catch(() => ({ data: null }))
      ]);
      const locs = locRes?.data || [];
      setLocations(locs);
      setItems(itemRes?.data || []);
      setUoms(uomRes?.data || []);
      setSuppliers(supRes?.data || []);
      setPurchases(purRes?.data || []);
      setStockCounts(cntRes?.data || []);
      setDashboard(dashRes?.data || null);
      if (polRes?.data?.policy) setShortagePolicy(polRes.data.policy);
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

  // Opening Stock Handler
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
    } catch (err) {
      setError(err.message || 'Failed to initialize opening stock');
    } finally {
      setSubmitting(false);
    }
  };

  // Supplier Handlers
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

  // Purchase Handlers
  const handleCreatePurchase = async () => {
    if (poForm.lines.some((l) => !l.inventoryItemId || !l.quantity)) {
      setError('Every purchase line requires an ingredient and quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.createPurchase({
        ...poForm,
        locationId: poForm.locationId || selectedLocation || undefined,
        supplierId: poForm.supplierId || undefined,
        items: poForm.lines
      });
      setPoModalOpen(false);
      setNotice(poForm.status === 'RECEIVED' ? 'Goods received and stock updated.' : 'Purchase order created (stock unchanged until received).');
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to save purchase');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReceivePo = async (id) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.receivePurchase(id);
      setNotice('Purchase order marked as received and stock updated.');
      await loadData();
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

  // Stock Count Handlers
  const handleSubmitCount = async () => {
    if (cntForm.lines.some((l) => !l.inventoryItemId || l.countedQuantity === '')) {
      setError('Each count line requires an ingredient and counted quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.submitStockCount({
        ...cntForm,
        locationId: cntForm.locationId || selectedLocation || undefined
      });
      setCntModalOpen(false);
      setNotice('Physical stock count submitted.');
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to submit stock count');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReviewCount = async (sessionId, decision) => {
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.reviewStockCount(sessionId, { decision });
      setNotice(`Stock count ${decision.toLowerCase()}.`);
      await loadData();
    } catch (err) {
      setError(err.message || 'Failed to review stock count');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      {/* Outlet Filter Bar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span className="text-xs font-bold">Outlet / Location:</span>
          <select
            className="input"
            style={{ width: 'auto', padding: '6px 10px' }}
            value={selectedLocation}
            onChange={(e) => setSelectedLocation(e.target.value)}
          >
            <option value="">All Outlets (Consolidated)</option>
            {locations.map((l) => (
              <option key={l.id} value={l.id}>{l.name}</option>
            ))}
          </select>
        </div>
        {loading && <span className="text-xs text-muted">Refreshing...</span>}
      </div>

      {/* OUTLET DASHBOARD */}
      {activeSection === 'dashboard' && dashboard && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          <div className="stat-card-row">
            <div className="stat-card">
              <span className="stat-card-title">Inventory Valuation</span>
              <span className="stat-card-val mono">₹{dashboard.totalValuation}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Opening Stock Value</span>
              <span className="stat-card-val mono">₹{dashboard.openingStockValue}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Received Stock Value</span>
              <span className="stat-card-val mono">₹{dashboard.receivedStockValue}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Consumed (Sales)</span>
              <span className="stat-card-val mono">₹{dashboard.consumedStockValue}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Wastage</span>
              <span className="stat-card-val mono" style={{ color: 'var(--color-danger)' }}>₹{dashboard.wastageValue}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Pending Count Reviews</span>
              <span className="stat-card-val mono">{dashboard.pendingCountReviews}</span>
            </div>
            <div className="stat-card">
              <span className="stat-card-title">Active Reservations</span>
              <span className="stat-card-val mono">{dashboard.activeReservationsCount ?? 0}</span>
            </div>
          </div>
          <div className="card" style={{ padding: '14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
            <div>
              <strong className="text-xs">Stock Shortage Policy</strong>
              <div className="text-xs text-muted">Controls order acceptance when available stock is insufficient.</div>
            </div>
            <select className="input" style={{ width: 'auto', padding: '6px 10px' }} value={shortagePolicy} onChange={(e) => handlePolicyChange(e.target.value)}>
              <option value="WARNING_ONLY">Warning Only (Recommended)</option>
              <option value="BLOCK_ORDER">Block New Orders on Shortage</option>
              <option value="DISABLED">Tracking Disabled</option>
            </select>
          </div>
          {dashboard.incompleteCostingReceipts > 0 && (
            <Alert
              type="warning"
              message={`${dashboard.incompleteCostingReceipts} goods receipt(s) are missing cost information. Review them in Stock Purchases to complete valuation.`}
            />
          )}
        </div>
      )}

      {/* OPENING STOCK */}
      {activeSection === 'opening' && (
        <div className="card" style={{ padding: '20px' }}>
          <h3 style={{ margin: '0 0 4px', fontSize: '1.05rem', fontWeight: 700 }}>Opening Stock Initialization</h3>
          <p className="text-xs text-muted" style={{ marginBottom: '14px' }}>
            Enter initial ingredient quantities and opening costs once per outlet. Recorded via the stock ledger without creating an expense.
          </p>
          <form onSubmit={handleInitOpeningStock} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
            <select
              className="input"
              value={openingForm.inventoryItemId}
              onChange={(e) => {
                const it = items.find((x) => x.id === e.target.value);
                setOpeningForm({ ...openingForm, inventoryItemId: e.target.value, uomId: it?.uom_id || '' });
              }}
              required
            >
              <option value="">Select Ingredient *</option>
              {items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}
            </select>
            <select className="input" value={openingForm.locationId} onChange={(e) => setOpeningForm({ ...openingForm, locationId: e.target.value })}>
              <option value="">Default Outlet</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
            <input className="input" type="number" step="0.0001" placeholder="Opening Qty *" value={openingForm.quantity} onChange={(e) => setOpeningForm({ ...openingForm, quantity: e.target.value })} required />
            <select className="input" value={openingForm.uomId} onChange={(e) => setOpeningForm({ ...openingForm, uomId: e.target.value })}>
              <option value="">Base Unit</option>
              {uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
            <input className="input" type="number" step="0.01" placeholder="Unit Cost (₹)" value={openingForm.unitCost} onChange={(e) => setOpeningForm({ ...openingForm, unitCost: e.target.value })} />
            <input className="input" type="date" value={openingForm.effectiveDate} onChange={(e) => setOpeningForm({ ...openingForm, effectiveDate: e.target.value })} />
            <Button type="submit" variant="primary" disabled={submitting}>Initialize Opening Stock</Button>
          </form>
        </div>
      )}

      {/* SUPPLIERS */}
      {activeSection === 'suppliers' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Supplier Management</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Manage suppliers, payment terms, purchase history, and outstanding balances.</p>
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
                  <th>Contact</th>
                  <th>Terms</th>
                  <th>Purchases</th>
                  <th>Outstanding</th>
                  <th>Status</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.length === 0 ? (
                  <tr><td colSpan="7" className="text-muted text-center">No suppliers added yet.</td></tr>
                ) : suppliers.map((s) => (
                  <tr key={s.id}>
                    <td style={{ fontWeight: 600 }}>{s.name}</td>
                    <td className="text-xs">{s.contact_person || '—'} {s.phone ? `(${s.phone})` : ''}</td>
                    <td className="text-xs">{s.payment_terms || '—'}</td>
                    <td className="text-xs">{s.purchases_count} (₹{Number(s.total_purchased || 0).toFixed(2)})</td>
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

      {/* STOCK PURCHASES & RECEIVING */}
      {activeSection === 'purchases' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Stock Purchases &amp; Goods Receipts</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Record supplier purchases, receive incoming goods with unit conversions, and complete missing costs.</p>
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setPoForm({
                  supplierId: suppliers[0]?.id || '',
                  locationId: selectedLocation || locations[0]?.id || '',
                  invoiceReference: '',
                  purchaseDate: new Date().toISOString().slice(0, 10),
                  status: 'RECEIVED',
                  paymentStatus: 'UNPAID',
                  notes: '',
                  lines: [{ inventoryItemId: items[0]?.id || '', quantity: '1', uomId: items[0]?.purchase_uom_id || items[0]?.uom_id || '', unitCost: '', expiryDate: '' }]
                });
                setPoModalOpen(true);
              }}
            >
              + New Purchase / Receipt
            </Button>
          </div>
          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>PO #</th>
                  <th>Supplier</th>
                  <th>Invoice Ref</th>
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
                    <td>{p.supplier_name || 'Direct / Cash'}</td>
                    <td className="text-xs">{p.invoice_reference || '—'}</td>
                    <td className="text-xs">{String(p.purchase_date).slice(0, 10)}</td>
                    <td><Badge variant={p.status === 'RECEIVED' ? 'success' : 'warning'}>{p.status}</Badge></td>
                    <td>
                      {p.costing_incomplete ? <Badge variant="warning">Cost Missing</Badge> : <Badge variant="success">Complete</Badge>}
                    </td>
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
      )}

      {/* PHYSICAL STOCK COUNTS & ADMIN APPROVAL */}
      {activeSection === 'counts' && (
        <div className="card" style={{ padding: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700 }}>Physical Stock Counts &amp; Reconciliation</h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Review cashier-submitted stock counts or run a periodic physical count.</p>
            </div>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                setCntForm({
                  locationId: selectedLocation || locations[0]?.id || '',
                  countType: 'PERIODIC',
                  notes: '',
                  lines: [{ inventoryItemId: items[0]?.id || '', countedQuantity: '', uomId: items[0]?.uom_id || '', reason: '' }]
                });
                setCntModalOpen(true);
              }}
            >
              + New Stock Count
            </Button>
          </div>
          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Outlet</th>
                  <th>Type</th>
                  <th>Lines</th>
                  <th>Total Variance</th>
                  <th>Approval</th>
                  <th style={{ textAlign: 'right' }}>Actions</th>
                </tr>
              </thead>
              <tbody>
                {stockCounts.length === 0 ? (
                  <tr><td colSpan="7" className="text-muted text-center">No stock count sessions recorded yet.</td></tr>
                ) : stockCounts.map((sc) => (
                  <tr key={sc.id}>
                    <td><code>{sc.session_code}</code></td>
                    <td>{sc.location_name}</td>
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

      {/* NEW PURCHASE MODAL */}
      <Modal
        isOpen={poModalOpen}
        onClose={() => setPoModalOpen(false)}
        title="New Stock Purchase / Goods Receipt"
        footer={
          <>
            <Button variant="secondary" onClick={() => setPoModalOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleCreatePurchase}>Save Purchase</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
            <select className="input" value={poForm.supplierId} onChange={(e) => setPoForm({ ...poForm, supplierId: e.target.value })}>
              <option value="">Direct Purchase (No Supplier)</option>
              {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <input className="input" placeholder="Supplier Invoice Ref" value={poForm.invoiceReference} onChange={(e) => setPoForm({ ...poForm, invoiceReference: e.target.value })} />
            <select className="input" value={poForm.status} onChange={(e) => setPoForm({ ...poForm, status: e.target.value })}>
              <option value="RECEIVED">Goods Received Now</option>
              <option value="ORDERED">Purchase Order (Unreceived)</option>
            </select>
            <input className="input" type="date" value={poForm.purchaseDate} onChange={(e) => setPoForm({ ...poForm, purchaseDate: e.target.value })} />
          </div>
          {poForm.lines.map((ln, idx) => (
            <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 1fr', gap: '6px' }}>
              <select className="input" value={ln.inventoryItemId} onChange={(e) => {
                const next = [...poForm.lines];
                next[idx].inventoryItemId = e.target.value;
                setPoForm({ ...poForm, lines: next });
              }}>
                <option value="">Ingredient...</option>
                {items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
              </select>
              <input className="input" type="number" step="0.01" placeholder="Qty" value={ln.quantity} onChange={(e) => {
                const next = [...poForm.lines];
                next[idx].quantity = e.target.value;
                setPoForm({ ...poForm, lines: next });
              }} />
              <select className="input" value={ln.uomId} onChange={(e) => {
                const next = [...poForm.lines];
                next[idx].uomId = e.target.value;
                setPoForm({ ...poForm, lines: next });
              }}>
                <option value="">Unit</option>
                {uoms.map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}
              </select>
              <input className="input" type="number" step="0.01" placeholder="Cost (₹)" value={ln.unitCost} onChange={(e) => {
                const next = [...poForm.lines];
                next[idx].unitCost = e.target.value;
                setPoForm({ ...poForm, lines: next });
              }} />
            </div>
          ))}
          <Button size="sm" variant="secondary" onClick={() => setPoForm({ ...poForm, lines: [...poForm.lines, { inventoryItemId: '', quantity: '1', uomId: '', unitCost: '', expiryDate: '' }] })}>
            + Add Line
          </Button>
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

      {/* STOCK COUNT MODAL */}
      <Modal
        isOpen={cntModalOpen}
        onClose={() => setCntModalOpen(false)}
        title="Submit Physical Stock Count"
        footer={
          <>
            <Button variant="secondary" onClick={() => setCntModalOpen(false)}>Cancel</Button>
            <Button variant="primary" disabled={submitting} onClick={handleSubmitCount}>Submit Count</Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {cntForm.lines.map((ln, idx) => (
            <div key={idx} style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1fr 2fr', gap: '6px' }}>
              <select className="input" value={ln.inventoryItemId} onChange={(e) => {
                const next = [...cntForm.lines];
                next[idx].inventoryItemId = e.target.value;
                setCntForm({ ...cntForm, lines: next });
              }}>
                <option value="">Ingredient...</option>
                {items.map((it) => <option key={it.id} value={it.id}>{it.name} (Exp: {Number(it.total_on_hand || 0)} {it.uom_code})</option>)}
              </select>
              <input className="input" type="number" step="0.01" placeholder="Counted" value={ln.countedQuantity} onChange={(e) => {
                const next = [...cntForm.lines];
                next[idx].countedQuantity = e.target.value;
                setCntForm({ ...cntForm, lines: next });
              }} />
              <select className="input" value={ln.uomId} onChange={(e) => {
                const next = [...cntForm.lines];
                next[idx].uomId = e.target.value;
                setCntForm({ ...cntForm, lines: next });
              }}>
                <option value="">Unit</option>
                {uoms.map((u) => <option key={u.id} value={u.id}>{u.code}</option>)}
              </select>
              <input className="input" placeholder="Reason" value={ln.reason} onChange={(e) => {
                const next = [...cntForm.lines];
                next[idx].reason = e.target.value;
                setCntForm({ ...cntForm, lines: next });
              }} />
            </div>
          ))}
          <Button size="sm" variant="secondary" onClick={() => setCntForm({ ...cntForm, lines: [...cntForm.lines, { inventoryItemId: '', countedQuantity: '', uomId: '', reason: '' }] })}>
            + Add Ingredient
          </Button>
        </div>
      </Modal>
    </div>
  );
}
