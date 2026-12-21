import React, { useState, useEffect } from 'react';
import { api } from '../../services/api';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';
import { X, Check, Edit3, XCircle, QrCode, Clock } from 'lucide-react';

export function WaiterIncomingOrdersModal({
  isOpen,
  onClose,
  orders = [],
  tables = [],
  onRefreshOrders,
  onOrderApproved
}) {
  const [selectedGroups, setSelectedGroups] = useState({}); // requestId -> billingGroupId
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Edit Order state
  const [editingOrder, setEditingOrder] = useState(null);
  const [editItems, setEditItems] = useState([]);
  const [waiterNotes, setWaiterNotes] = useState('');

  // Reject Order state
  const [rejectingOrderId, setRejectingOrderId] = useState(null);
  const [rejectReason, setRejectReason] = useState('');

  useEffect(() => {
    const defaults = {};
    for (const o of orders) {
      if (o.requestedBillingGroupId) {
        defaults[o.id] = o.requestedBillingGroupId;
      } else {
        const tbl = tables.find((t) => t.id === o.tableId);
        if (tbl && Number(tbl.billingGroupCount || 1) === 1 && tbl.billingGroups?.[0]) {
          defaults[o.id] = tbl.billingGroups[0].id;
        }
      }
    }
    setSelectedGroups((prev) => ({ ...defaults, ...prev }));
  }, [orders, tables]);

  if (!isOpen) return null;

  const handleApprove = async (ord) => {
    setBusyId(ord.id);
    setError(null);
    setNotice(null);
    try {
      const tbl = tables.find((t) => t.id === ord.tableId);
      const billingGroupId = selectedGroups[ord.id] || ord.requestedBillingGroupId || null;
      if (tbl && Number(tbl.billingGroupCount || 1) > 1 && !billingGroupId) {
        setError(`Please select a billing group for Table ${ord.tableNumber} before approving.`);
        setBusyId(null);
        return;
      }
      const res = await api.digitalMenu.approveOrder(ord.id, { billingGroupId });
      setNotice(`Approved Table ${ord.tableNumber} order — KOT ${res?.data?.kot?.kotNumber || ''} sent to kitchen.`);
      if (onRefreshOrders) await onRefreshOrders();
      if (onOrderApproved) await onOrderApproved();
    } catch (err) {
      setError(err.message || 'Failed to approve order.');
    } finally {
      setBusyId(null);
    }
  };

  const openEdit = (ord) => {
    setEditingOrder(ord);
    setEditItems(ord.items.map((it) => ({ ...it })));
    setWaiterNotes(ord.waiterNotes || '');
    setError(null);
  };

  const handleSaveRevision = async () => {
    if (!editingOrder) return;
    const validItems = editItems.filter((i) => Number(i.quantity) > 0);
    if (validItems.length === 0) {
      setError('At least one item must remain. Use Reject Order to cancel the entire request.');
      return;
    }
    setBusyId(editingOrder.id);
    setError(null);
    try {
      await api.digitalMenu.reviseOrder(editingOrder.id, {
        items: validItems.map((i) => ({ productId: i.productId, quantity: Number(i.quantity), notes: i.notes })),
        waiterNotes
      });
      setEditingOrder(null);
      setNotice('Revised order sent to customer for confirmation.');
      if (onRefreshOrders) await onRefreshOrders();
    } catch (err) {
      setError(err.message || 'Failed to send revision.');
    } finally {
      setBusyId(null);
    }
  };

  const handleReject = async () => {
    if (!rejectingOrderId) return;
    if (!rejectReason.trim()) {
      setError('Please enter a reason for rejecting this order.');
      return;
    }
    setBusyId(rejectingOrderId);
    setError(null);
    try {
      await api.digitalMenu.rejectOrder(rejectingOrderId, { reason: rejectReason.trim() });
      setRejectingOrderId(null);
      setRejectReason('');
      setNotice('Order rejected and customer notified.');
      if (onRefreshOrders) await onRefreshOrders();
    } catch (err) {
      setError(err.message || 'Failed to reject order.');
    } finally {
      setBusyId(null);
    }
  };

  const pendingOrders = orders.filter((o) => o.status === 'PENDING_APPROVAL' || o.status === 'REVISION_PENDING_CUSTOMER');
  const recentOrders = orders.filter((o) => o.status !== 'PENDING_APPROVAL' && o.status !== 'REVISION_PENDING_CUSTOMER').slice(0, 10);

  return (
    <div className="cafe-modal-backdrop" onClick={onClose}>
      <div
        className="cafe-modal-dialog"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '680px', width: '95%', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}
      >
        <div className="modal-header">
          <div className="modal-title-wrap">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              <QrCode className="ui-icon" aria-hidden="true" />
              Incoming QR Digital Orders ({pendingOrders.length})
            </h3>
            <span className="text-xs text-muted">Review table, confirm billing group, and approve to send KOT to kitchen.</span>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} aria-label="Close">
            <X className="ui-icon" aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body" style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {error && <Alert type="error" message={error} />}
          {notice && <Alert type="success" message={notice} />}

          {editingOrder ? (
            <div style={{ border: '1px solid var(--color-border-strong)', borderRadius: '10px', padding: '14px', background: 'var(--color-bg)' }}>
              <h4 style={{ margin: '0 0 10px' }}>Edit Order — Table {editingOrder.tableNumber}</h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginBottom: '12px' }}>
                {editItems.map((it, idx) => (
                  <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: '#FFFFFF', padding: '8px 12px', borderRadius: '8px' }}>
                    <strong>{it.productName} (₹{it.unitPrice})</strong>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <button
                        type="button"
                        onClick={() => setEditItems((prev) => prev.map((x, i) => i === idx ? { ...x, quantity: Math.max(0, x.quantity - 1) } : x))}
                        style={{ padding: '2px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                      >−</button>
                      <strong>{it.quantity}</strong>
                      <button
                        type="button"
                        onClick={() => setEditItems((prev) => prev.map((x, i) => i === idx ? { ...x, quantity: x.quantity + 1 } : x))}
                        style={{ padding: '2px 10px', borderRadius: '6px', border: '1px solid #CBD5E1' }}
                      >+</button>
                    </div>
                  </div>
                ))}
              </div>
              <input
                type="text"
                className="form-control"
                placeholder="Note to customer (e.g. Brownie sold out, adjusted qty)"
                value={waiterNotes}
                onChange={(e) => setWaiterNotes(e.target.value)}
                style={{ marginBottom: '10px' }}
              />
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <Button variant="outline" onClick={() => setEditingOrder(null)}>Cancel</Button>
                <Button variant="primary" loading={busyId === editingOrder.id} onClick={handleSaveRevision}>
                  Send Revision to Customer
                </Button>
              </div>
            </div>
          ) : rejectingOrderId ? (
            <div style={{ border: '1px solid #FECACA', borderRadius: '10px', padding: '14px', background: '#FEF2F2' }}>
              <h4 style={{ margin: '0 0 8px', color: '#991B1B' }}>Reject Digital Order</h4>
              <input
                type="text"
                className="form-control"
                placeholder="Reason (e.g. Wrong table scanned, item unavailable)"
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
                style={{ marginBottom: '10px' }}
              />
              <div style={{ display: 'flex', gap: '8px', justifyContent: 'flex-end' }}>
                <Button variant="outline" onClick={() => setRejectingOrderId(null)}>Back</Button>
                <Button variant="danger" loading={busyId === rejectingOrderId} onClick={handleReject}>
                  Confirm Reject
                </Button>
              </div>
            </div>
          ) : pendingOrders.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '28px 12px', color: 'var(--color-text-muted)' }}>
              No pending QR digital menu orders right now.
            </div>
          ) : (
            pendingOrders.map((ord) => {
              const tbl = tables.find((t) => t.id === ord.tableId);
              const isMulti = tbl && Number(tbl.billingGroupCount || 1) > 1;
              const isRevisionWait = ord.status === 'REVISION_PENDING_CUSTOMER';
              const isJoinReq = ord.requestType === 'JOIN_SESSION';

              return (
                <div
                  key={ord.id}
                  style={{
                    border: `1px solid ${isJoinReq ? '#DDD6FE' : isRevisionWait ? '#BFDBFE' : '#FDE68A'}`,
                    background: isJoinReq ? '#F5F3FF' : isRevisionWait ? '#EFF6FF' : '#FFFBEB',
                    borderRadius: '12px',
                    padding: '14px'
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexWrap: 'wrap', marginBottom: '8px' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '1.05rem' }}>
                          Table {ord.tableNumber}{ord.requestedGroupLabel ? ` (${ord.requestedGroupLabel})` : ''}
                        </strong>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: isJoinReq ? '#6D28D9' : '#0A3D29', color: '#FFFFFF' }}>
                          {isJoinReq ? 'Phone Link Request' : (ord.isInitialReservation ? 'New QR Session' : 'Additional QR Order')}
                        </span>
                        <span style={{ fontSize: '0.72rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', background: isRevisionWait ? '#DBEAFE' : '#FEF3C7', color: isRevisionWait ? '#1E40AF' : '#92400E' }}>
                          {isRevisionWait ? 'Awaiting Customer Confirmation' : 'Pending Approval'}
                        </span>
                      </div>
                      {ord.customerName && (
                        <div style={{ fontSize: '0.86rem', fontWeight: 700, color: '#0A3D29', marginTop: '4px' }}>
                          Customer: {ord.customerName}
                        </div>
                      )}
                      <div className="text-xs text-muted" style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '3px' }}>
                        <Clock size={12} /> {new Date(ord.createdAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                      </div>
                    </div>
                    {!isJoinReq && <strong style={{ fontSize: '1.1rem', color: '#0F172A' }}>₹{ord.totalAmount}</strong>}
                  </div>

                  <div style={{ background: '#FFFFFF', borderRadius: '8px', padding: '10px', marginBottom: '10px', fontSize: '0.88rem' }}>
                    {isJoinReq ? (
                      <div style={{ color: '#4C1D95', fontWeight: 600 }}>
                        Customer requested to link this phone to {ord.requestedGroupLabel || `Table ${ord.tableNumber}`}. Verify they are seated with the party before linking.
                      </div>
                    ) : (
                      ord.items.map((it) => (
                        <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                          <span><strong>{it.quantity} ×</strong> {it.productName}</span>
                          <span>₹{it.lineTotal}</span>
                        </div>
                      ))
                    )}
                    {ord.specialInstructions && !isJoinReq && (
                      <div style={{ marginTop: '6px', paddingTop: '6px', borderTop: '1px dashed #E2E8F0', fontSize: '0.82rem', color: '#B45309' }}>
                        Instructions: {ord.specialInstructions}
                      </div>
                    )}
                  </div>

                  {isMulti && (
                    <div style={{ marginBottom: '10px', display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <label className="text-xs" style={{ fontWeight: 700 }}>Confirm Billing Group:</label>
                      <select
                        className="form-control"
                        value={selectedGroups[ord.id] || ''}
                        onChange={(e) => setSelectedGroups((prev) => ({ ...prev, [ord.id]: e.target.value }))}
                        style={{ maxWidth: '220px', padding: '4px 8px' }}
                      >
                        <option value="">-- Select Group --</option>
                        {(tbl.billingGroups || []).map((g) => (
                          <option key={g.id} value={g.id}>{g.displayLabel}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                    {!isRevisionWait && (
                      <Button variant="primary" size="sm" loading={busyId === ord.id} onClick={() => handleApprove(ord)}>
                        <Check className="ui-icon" aria-hidden="true" /> {isJoinReq ? 'Verify & Link Phone' : 'Approve & Send KOT'}
                      </Button>
                    )}
                    {!isJoinReq && (
                      <Button variant="outline" size="sm" disabled={busyId === ord.id} onClick={() => openEdit(ord)}>
                        <Edit3 className="ui-icon" aria-hidden="true" /> Edit Order
                      </Button>
                    )}
                    <Button variant="danger" size="sm" disabled={busyId === ord.id} onClick={() => { setRejectingOrderId(ord.id); setRejectReason(''); }}>
                      <XCircle className="ui-icon" aria-hidden="true" /> Reject
                    </Button>
                  </div>
                </div>
              );
            })
          )}

          {recentOrders.length > 0 && !editingOrder && !rejectingOrderId && (
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '10px', marginTop: '4px' }}>
              <div className="text-xs text-muted" style={{ fontWeight: 700, marginBottom: '6px' }}>Recent Reviewed QR Orders</div>
              {recentOrders.map((ord) => (
                <div key={ord.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', padding: '4px 0', color: '#475569' }}>
                  <span>Table {ord.tableNumber}{ord.approvedGroupLabel ? ` (${ord.approvedGroupLabel})` : ''} · {ord.items.length} items</span>
                  <span><strong>{ord.status}</strong> · ₹{ord.totalAmount}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
