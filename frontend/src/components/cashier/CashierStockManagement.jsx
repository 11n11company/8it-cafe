import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../common/Button';
import { Badge } from '../common/Badge';
import { Alert } from '../common/Alert';
import { TableScrollContainer } from '../common/PagePrimitives';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';

const TABS = [
  { id: 'receive', label: 'Add Stock' },
  { id: 'current', label: 'Current Stock' },
  { id: 'count', label: 'Daily Stock Check' },
  { id: 'wastage', label: 'Record Wastage' },
  { id: 'alerts', label: 'Low-Stock Alerts' }
];

export function CashierStockManagement() {
  const { subscribe: subscribeRealtime } = useRealtime();
  const [tab, setTab] = useState('receive');
  const [ctx, setCtx] = useState({ items: [], uoms: [], locations: [], suppliers: [], lowStockAlerts: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // Stock Received form
  const [rcvForm, setRcvForm] = useState({
    supplierId: '',
    locationId: '',
    invoiceReference: '',
    inventoryItemId: '',
    quantity: '',
    uomId: '',
    notes: ''
  });

  // Physical Stock Count form
  const [countForm, setCountForm] = useState({
    locationId: '',
    inventoryItemId: '',
    countedQuantity: '',
    uomId: '',
    reason: ''
  });

  // Wastage form
  const [wasteForm, setWasteForm] = useState({
    locationId: '',
    inventoryItemId: '',
    quantity: '',
    uomId: '',
    reason: 'SPOILED',
    notes: ''
  });

  const loadContext = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.inventory.getCashierContext();
      const data = res?.data || { items: [], uoms: [], locations: [], suppliers: [], lowStockAlerts: [] };
      setCtx(data);
      const defLoc = data.locations?.[0]?.id || '';
      setRcvForm((f) => ({ ...f, locationId: f.locationId || defLoc }));
      setCountForm((f) => ({ ...f, locationId: f.locationId || defLoc }));
      setWasteForm((f) => ({ ...f, locationId: f.locationId || defLoc }));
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

  const handleReceiveStock = async (e) => {
    e.preventDefault();
    if (!rcvForm.inventoryItemId || !rcvForm.quantity) {
      setError('Select an ingredient and enter received quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.createPurchase({
        supplierId: rcvForm.supplierId || undefined,
        locationId: rcvForm.locationId || undefined,
        invoiceReference: rcvForm.invoiceReference || undefined,
        status: 'RECEIVED',
        notes: rcvForm.notes || undefined,
        items: [{ inventoryItemId: rcvForm.inventoryItemId, quantity: Number(rcvForm.quantity), uomId: rcvForm.uomId || undefined }]
      });
      setNotice('Stock receipt recorded and synchronized with admin inventory.');
      setRcvForm((f) => ({ ...f, invoiceReference: '', inventoryItemId: '', quantity: '', notes: '' }));
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to record stock receipt');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitCount = async (e) => {
    e.preventDefault();
    if (!countForm.inventoryItemId || countForm.countedQuantity === '') {
      setError('Select an ingredient and enter counted quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.submitStockCount({
        locationId: countForm.locationId || undefined,
        countType: 'DAILY',
        lines: [{
          inventoryItemId: countForm.inventoryItemId,
          countedQuantity: Number(countForm.countedQuantity),
          uomId: countForm.uomId || undefined,
          reason: countForm.reason || 'Daily physical count'
        }]
      });
      setNotice('Physical stock count submitted for admin review.');
      setCountForm((f) => ({ ...f, inventoryItemId: '', countedQuantity: '', reason: '' }));
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to submit physical count');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRecordWastage = async (e) => {
    e.preventDefault();
    if (!wasteForm.inventoryItemId || !wasteForm.quantity) {
      setError('Select an ingredient and enter wasted quantity.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.inventory.submitWastageAdjustment({
        locationId: wasteForm.locationId || undefined,
        adjustmentType: 'WASTAGE',
        reason: wasteForm.reason,
        notes: wasteForm.notes || undefined,
        items: [{ inventoryItemId: wasteForm.inventoryItemId, quantity: Number(wasteForm.quantity), uomId: wasteForm.uomId || undefined }]
      });
      setNotice('Wastage recorded in stock ledger.');
      setWasteForm((f) => ({ ...f, inventoryItemId: '', quantity: '', notes: '' }));
      await loadContext();
    } catch (err) {
      setError(err.message || 'Failed to record wastage');
    } finally {
      setSubmitting(false);
    }
  };

  const selectedCountItem = ctx.items.find((i) => i.id === countForm.inventoryItemId);
  const countExpected = Number(selectedCountItem?.total_on_hand || 0);
  const countHasVal = countForm.countedQuantity !== '' && countForm.countedQuantity !== null;
  const countDiff = countHasVal ? Number(countForm.countedQuantity) - countExpected : null;
  const isOffline = typeof navigator !== 'undefined' && !navigator.onLine;

  return (
    <div style={{ padding: '20px', maxWidth: '1100px', margin: '0 auto', display: 'flex', flexDirection: 'column', gap: '16px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px' }}>
        <div>
          <h2 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700 }}>Stock Management</h2>
          <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>Add purchased stock, check physical quantities, record wastage, and view low-stock alerts.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <Badge variant={isOffline ? 'warning' : 'success'}>
            {isOffline ? 'Saved locally — awaiting sync' : 'Synced'}
          </Badge>
          <Button size="sm" variant="secondary" onClick={loadContext} disabled={loading}>Refresh</Button>
        </div>
      </div>

      {error && <Alert type="danger" message={error} onClose={() => setError(null)} />}
      {notice && <Alert type="success" message={notice} onClose={() => setNotice(null)} />}

      <div className="ui-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`ui-tab ${tab === t.id ? 'active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.id === 'alerts' && ctx.lowStockAlerts.length > 0 && ` (${ctx.lowStockAlerts.length})`}
          </button>
        ))}
      </div>

      {tab === 'receive' && (
        <div className="card" style={{ padding: '20px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '1rem', fontWeight: 700 }}>Receive Incoming Stock</h3>
          <form onSubmit={handleReceiveStock} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
            <select className="input" value={rcvForm.supplierId} onChange={(e) => setRcvForm({ ...rcvForm, supplierId: e.target.value })}>
              <option value="">Select Supplier (Optional)</option>
              {ctx.suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
            <input className="input" placeholder="Delivery / Invoice Ref" value={rcvForm.invoiceReference} onChange={(e) => setRcvForm({ ...rcvForm, invoiceReference: e.target.value })} />
            <select className="input" value={rcvForm.inventoryItemId} onChange={(e) => {
              const it = ctx.items.find((x) => x.id === e.target.value);
              setRcvForm({ ...rcvForm, inventoryItemId: e.target.value, uomId: it?.purchase_uom_id || it?.uom_id || '' });
            }} required>
              <option value="">Select Ingredient *</option>
              {ctx.items.map((it) => <option key={it.id} value={it.id}>{it.name} ({it.sku})</option>)}
            </select>
            <input className="input" type="number" step="0.01" placeholder="Quantity Received *" value={rcvForm.quantity} onChange={(e) => setRcvForm({ ...rcvForm, quantity: e.target.value })} required />
            <select className="input" value={rcvForm.uomId} onChange={(e) => setRcvForm({ ...rcvForm, uomId: e.target.value })}>
              <option value="">Unit</option>
              {ctx.uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
            <Button type="submit" variant="primary" disabled={submitting}>Confirm Goods Receipt</Button>
          </form>
        </div>
      )}

      {tab === 'current' && (
        <div className="card" style={{ padding: '20px' }}>
          <TableScrollContainer>
            <table className="table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Ingredient</th>
                  <th>Physical Stock</th>
                  <th>Reserved</th>
                  <th>Available Stock</th>
                  <th>Min Level</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {ctx.items.map((it) => {
                  const onHand = Number(it.total_on_hand || 0);
                  const reserved = Number(it.total_reserved || 0);
                  const available = Math.max(onHand - reserved, 0);
                  const min = Number(it.minimum_stock || 0);
                  return (
                    <tr key={it.id}>
                      <td><code>{it.sku}</code></td>
                      <td style={{ fontWeight: 600 }}>{it.name}</td>
                      <td className="mono">{onHand.toFixed(2)} {it.uom_code}</td>
                      <td className="mono text-muted">{reserved.toFixed(2)} {it.uom_code}</td>
                      <td className="mono" style={{ fontWeight: 700 }}>{available.toFixed(2)} {it.uom_code}</td>
                      <td className="text-xs">{min} {it.uom_code}</td>
                      <td>
                        <Badge variant={available <= 0 ? 'danger' : (available <= min ? 'warning' : 'success')}>
                          {available <= 0 ? 'Out of Stock' : (available <= min ? 'Low Stock' : 'In Stock')}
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

      {tab === 'count' && (
        <div className="card" style={{ padding: '20px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '1rem', fontWeight: 700 }}>Daily Physical Stock Count</h3>
          <form onSubmit={handleSubmitCount} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
            <select className="input" value={countForm.inventoryItemId} onChange={(e) => {
              const it = ctx.items.find((x) => x.id === e.target.value);
              setCountForm({ ...countForm, inventoryItemId: e.target.value, uomId: it?.uom_id || '' });
            }} required>
              <option value="">Select Ingredient *</option>
              {ctx.items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
            </select>
            <div className="input" style={{ display: 'flex', alignItems: 'center', background: 'var(--bg-subtle, #f9fafb)' }}>
              Expected: <strong style={{ marginLeft: '6px' }}>{selectedCountItem ? `${countExpected.toFixed(2)} ${selectedCountItem.uom_code || ''}` : '—'}</strong>
              {countDiff !== null && (
                <span style={{ marginLeft: '10px', fontWeight: 700, color: countDiff < 0 ? 'var(--color-danger)' : (countDiff > 0 ? 'var(--color-success)' : 'inherit') }}>
                  ({countDiff > 0 ? '+' : ''}{countDiff.toFixed(2)})
                </span>
              )}
            </div>
            <input className="input" type="number" step="0.01" placeholder="Actual Counted Qty *" value={countForm.countedQuantity} onChange={(e) => setCountForm({ ...countForm, countedQuantity: e.target.value })} required />
            <input className="input" placeholder="Variance Reason *" value={countForm.reason} onChange={(e) => setCountForm({ ...countForm, reason: e.target.value })} required />
            <Button type="submit" variant="primary" disabled={submitting}>Submit Count</Button>
          </form>
        </div>
      )}

      {tab === 'wastage' && (
        <div className="card" style={{ padding: '20px' }}>
          <h3 style={{ margin: '0 0 12px', fontSize: '1rem', fontWeight: 700 }}>Record Wastage / Spoilage</h3>
          <form onSubmit={handleRecordWastage} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: '12px' }}>
            <select className="input" value={wasteForm.inventoryItemId} onChange={(e) => {
              const it = ctx.items.find((x) => x.id === e.target.value);
              setWasteForm({ ...wasteForm, inventoryItemId: e.target.value, uomId: it?.uom_id || '' });
            }} required>
              <option value="">Select Ingredient *</option>
              {ctx.items.map((it) => <option key={it.id} value={it.id}>{it.name}</option>)}
            </select>
            <input className="input" type="number" step="0.01" placeholder="Wasted Qty *" value={wasteForm.quantity} onChange={(e) => setWasteForm({ ...wasteForm, quantity: e.target.value })} required />
            <select className="input" value={wasteForm.uomId} onChange={(e) => setWasteForm({ ...wasteForm, uomId: e.target.value })}>
              <option value="">Unit</option>
              {ctx.uoms.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.code})</option>)}
            </select>
            <select className="input" value={wasteForm.reason} onChange={(e) => setWasteForm({ ...wasteForm, reason: e.target.value })}>
              <option value="SPOILED">Spoiled Ingredients</option>
              <option value="EXPIRED">Expired Stock</option>
              <option value="DAMAGED_PACKAGING">Damaged Packaging</option>
              <option value="INCORRECT_PREPARATION">Incorrectly Prepared Food</option>
              <option value="STAFF_CONSUMPTION">Staff Consumption</option>
              <option value="COMPLIMENTARY">Complimentary Food</option>
            </select>
            <Button type="submit" variant="primary" disabled={submitting}>Record Wastage</Button>
          </form>
        </div>
      )}

      {tab === 'alerts' && (
        <div className="card" style={{ padding: '20px' }}>
          {ctx.lowStockAlerts.length === 0 ? (
            <div className="text-muted text-center">All ingredients are above minimum stock levels.</div>
          ) : (
            <TableScrollContainer>
              <table className="table">
                <thead>
                  <tr>
                    <th>Ingredient</th>
                    <th>On Hand</th>
                    <th>Reorder Level</th>
                  </tr>
                </thead>
                <tbody>
                  {ctx.lowStockAlerts.map((al) => (
                    <tr key={al.id}>
                      <td style={{ fontWeight: 600 }}>{al.name}</td>
                      <td className="mono" style={{ color: 'var(--color-danger)' }}>{Number(al.total_on_hand || 0).toFixed(2)} {al.uom_code}</td>
                      <td className="text-xs">{Number(al.reorder_level || 0)} {al.uom_code}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScrollContainer>
          )}
        </div>
      )}
    </div>
  );
}
