import React, { useState, useEffect, useMemo } from 'react';
import { api } from '../../services/api';
import { Modal } from '../common/Modal';
import { Button } from '../common/Button';
import { Alert } from '../common/Alert';

/**
 * Shared Waiter & Cashier Advanced Table Operations Modal:
 *  - merge: Merge vacant, occupied+vacant, or multiple occupied sessions
 *  - transfer: Transfer active session to another table/subtable
 *  - group: Add or release tables in an active merged dining group
 *  - combine: Consolidate multiple unpaid sessions (Waiter: request; Cashier: checkout)
 */
export function TableOpsModal({
  isOpen,
  onClose,
  initialTab = 'merge',
  role = 'WAITER',
  tables = [],
  initialSessionId = null,
  initialDiningGroupId = null,
  combinedRequests = [],
  onSuccess = null,
  onStartConsolidatedCheckout = null
}) {
  const [activeTab, setActiveTab] = useState(initialTab);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);

  // Merge state (stores billingGroupIds)
  const [selectedMergeBgIds, setSelectedMergeBgIds] = useState([]);
  const [confirmOccupiedMerge, setConfirmOccupiedMerge] = useState(false);
  const [mergeCustomerName, setMergeCustomerName] = useState('');

  // Transfer state
  const [transferSessionId, setTransferSessionId] = useState(initialSessionId || '');
  const [transferDestBgId, setTransferDestBgId] = useState('');
  const [transferReason, setTransferReason] = useState('');

  // Manage Merged Group state
  const [selectedDiningGroupId, setSelectedDiningGroupId] = useState(initialDiningGroupId || '');
  const [extendBgIds, setExtendBgIds] = useState([]);

  // Combine Bills state
  const [selectedCombineSessionIds, setSelectedCombineSessionIds] = useState([]);
  const [combinePreview, setCombinePreview] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [activeRequestId, setActiveRequestId] = useState(null);

  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
      setError(null);
      setNotice(null);
      setSelectedMergeBgIds([]);
      setConfirmOccupiedMerge(false);
      setMergeCustomerName('');
      setTransferSessionId(initialSessionId || '');
      setTransferDestBgId('');
      setTransferReason('');
      setSelectedDiningGroupId(initialDiningGroupId || '');
      setExtendBgIds([]);
      setSelectedCombineSessionIds([]);
      setCombinePreview(null);
      setActiveRequestId(null);
    }
  }, [isOpen, initialTab, initialSessionId, initialDiningGroupId]);

  // Flatten all billing groups for Merge & Transfer selectors
  const allBillingGroups = useMemo(() => {
    const list = [];
    for (const t of tables || []) {
      const groups = Array.isArray(t.billingGroups) ? t.billingGroups : [];
      for (const g of groups) {
        list.push({
          id: g.id,
          tableId: t.id,
          tableNumber: t.tableNumber,
          displayLabel: g.displayLabel,
          status: g.status || 'AVAILABLE',
          activeSession: g.activeSession || null,
          diningGroup: g.diningGroup || null
        });
      }
    }
    return list;
  }, [tables]);

  // Deduplicated active unpaid sessions (selecting two merged table cards never doubles)
  const activeSessions = useMemo(() => {
    const map = new Map();
    for (const g of allBillingGroups) {
      if (g.activeSession && !map.has(g.activeSession.id)) {
        map.set(g.activeSession.id, {
          sessionId: g.activeSession.id,
          tableId: g.tableId,
          billingGroupId: g.id,
          label: g.diningGroup?.displayLabel || g.activeSession.groupLabel || g.displayLabel,
          customerName: g.activeSession.customerName || null,
          status: g.activeSession.status || 'OCCUPIED',
          itemCount: Number(g.activeSession.orderedItemsCount || 0),
          amount: Number(g.activeSession.currentOrderAmount || 0).toFixed(2),
          diningGroupId: g.diningGroup?.id || null
        });
      }
    }
    return Array.from(map.values());
  }, [allBillingGroups]);

  // Active merged dining groups
  const activeDiningGroups = useMemo(() => {
    const map = new Map();
    for (const g of allBillingGroups) {
      if (g.diningGroup && !map.has(g.diningGroup.id)) {
        map.set(g.diningGroup.id, g.diningGroup);
      }
    }
    return Array.from(map.values());
  }, [allBillingGroups]);

  // Merge helpers
  const selectedMergeGroups = allBillingGroups.filter((g) => selectedMergeBgIds.includes(g.id));
  const mergeOccupiedCount = new Set(
    selectedMergeGroups.filter((g) => g.activeSession).map((g) => g.activeSession.id)
  ).size;

  const toggleMergeBg = (bgId) => {
    setError(null);
    setSelectedMergeBgIds((prev) =>
      prev.includes(bgId) ? prev.filter((id) => id !== bgId) : [...prev, bgId]
    );
  };

  const handleConfirmMerge = async () => {
    if (selectedMergeBgIds.length < 2) {
      setError('Select at least 2 tables or billing groups to merge.');
      return;
    }
    if (mergeOccupiedCount > 1 && !confirmOccupiedMerge) {
      setError('Please confirm that all selected occupied tables belong to the same customer party.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.tables.ops.merge({
        billingGroupIds: selectedMergeBgIds,
        confirmOccupiedMerge,
        customerName: mergeCustomerName.trim() || null
      });
      if (onSuccess) await onSuccess('Tables merged successfully.');
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to merge tables.');
    } finally {
      setSubmitting(false);
    }
  };

  // Transfer helpers
  const handleConfirmTransfer = async () => {
    if (!transferSessionId || !transferDestBgId) {
      setError('Select both the source customer session and destination table/group.');
      return;
    }
    const dest = allBillingGroups.find((g) => g.id === transferDestBgId);
    if (!dest) return;

    setSubmitting(true);
    setError(null);
    try {
      await api.tables.ops.transferSession(transferSessionId, {
        targetTableId: dest.tableId,
        targetBillingGroupId: dest.id,
        reason: transferReason.trim() || null
      });
      if (onSuccess) await onSuccess(`Transferred session to ${dest.displayLabel}.`);
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to transfer table session.');
    } finally {
      setSubmitting(false);
    }
  };

  // Group management helpers
  const currentGroup = activeDiningGroups.find((dg) => dg.id === selectedDiningGroupId) || activeDiningGroups[0] || null;
  const vacantBillingGroups = allBillingGroups.filter((g) => !g.activeSession && !g.diningGroup);

  const handleExtendGroup = async () => {
    if (!currentGroup || extendBgIds.length === 0) {
      setError('Select at least one vacant table to add.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.tables.ops.extendGroup(currentGroup.id, { billingGroupIds: extendBgIds });
      setExtendBgIds([]);
      setNotice('Added table(s) to merged group.');
      if (onSuccess) await onSuccess('Updated merged dining group.');
    } catch (err) {
      setError(err.message || 'Failed to add table to group.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleReleaseMember = async (bgId) => {
    if (!currentGroup) return;
    setSubmitting(true);
    setError(null);
    try {
      await api.tables.ops.releaseGroupTable(currentGroup.id, { billingGroupId: bgId });
      setNotice('Released table from merged group.');
      if (onSuccess) await onSuccess('Released unused table from merged group.');
    } catch (err) {
      setError(err.message || 'Failed to release table.');
    } finally {
      setSubmitting(false);
    }
  };

  // Combine Bills helpers
  const toggleCombineSession = (sessId) => {
    setError(null);
    setActiveRequestId(null);
    setSelectedCombineSessionIds((prev) =>
      prev.includes(sessId) ? prev.filter((id) => id !== sessId) : [...prev, sessId]
    );
  };

  useEffect(() => {
    if (!isOpen || activeTab !== 'combine' || selectedCombineSessionIds.length < 2) {
      setCombinePreview(null);
      return;
    }
    let cancelled = false;
    setLoadingPreview(true);
    api.tables.ops.previewCombinedBill(selectedCombineSessionIds)
      .then((res) => {
        if (!cancelled) setCombinePreview(res.data || null);
      })
      .catch((err) => {
        if (!cancelled) {
          setCombinePreview(null);
          setError(err.message || 'Could not calculate combined bill preview.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => { cancelled = true; };
  }, [isOpen, activeTab, selectedCombineSessionIds]);

  const handleRequestCombinedBill = async () => {
    if (selectedCombineSessionIds.length < 2) {
      setError('Select at least 2 active sessions.');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await api.tables.ops.requestCombinedBill({ sessionIds: selectedCombineSessionIds });
      if (onSuccess) await onSuccess('Combined bill request sent to cashier.');
      onClose();
    } catch (err) {
      setError(err.message || 'Failed to request combined bill.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoadCombinedRequest = (req) => {
    const ids = Array.isArray(req.session_ids) ? req.session_ids : [];
    setSelectedCombineSessionIds(ids);
    setActiveRequestId(req.id);
    setError(null);
  };

  useEffect(() => {
    if (!isOpen) {
      setSelectedCombineSessionIds([]);
      setActiveRequestId(null);
      setCombinePreview(null);
      setError(null);
    }
  }, [isOpen]);

  const handleProceedConsolidatedCheckout = () => {
    if (!combinePreview || !onStartConsolidatedCheckout) return;
    const reqId = activeRequestId;
    setSelectedCombineSessionIds([]);
    setActiveRequestId(null);
    setCombinePreview(null);
    onStartConsolidatedCheckout(combinePreview, reqId);
    onClose();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Table Operations & Combined Billing"
      maxWidth="720px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
        {/* Mode Tabs */}
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', borderBottom: '1px solid var(--color-border)', paddingBottom: '10px' }}>
          {[
            { id: 'merge', label: 'Merge Tables' },
            { id: 'transfer', label: 'Transfer Table' },
            { id: 'group', label: `Merged Groups (${activeDiningGroups.length})` },
            { id: 'combine', label: role === 'CASHIER' ? 'Combine Bills' : 'Request Combined Bill' }
          ].map((tab) => (
            <Button
              key={tab.id}
              type="button"
              size="sm"
              variant={activeTab === tab.id ? 'primary' : 'outline'}
              onClick={() => {
                setActiveTab(tab.id);
                setError(null);
                setNotice(null);
              }}
            >
              {tab.label}
            </Button>
          ))}
        </div>

        {error && <Alert type="error" message={error} />}
        {notice && <Alert type="success" message={notice} />}

        {/* 1. MERGE TABLES */}
        {activeTab === 'merge' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <p className="text-xs text-muted" style={{ margin: 0 }}>
              Select 2 or more vacant tables, an occupied table + vacant tables, or multiple occupied unpaid sessions of the same party.
            </p>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '8px', maxHeight: '260px', overflowY: 'auto' }}>
              {allBillingGroups.map((g) => {
                const checked = selectedMergeBgIds.includes(g.id);
                const disabled = Boolean(g.diningGroup);
                return (
                  <button
                    key={g.id}
                    type="button"
                    disabled={disabled}
                    onClick={() => toggleMergeBg(g.id)}
                    style={{
                      padding: '10px',
                      borderRadius: '8px',
                      textAlign: 'left',
                      cursor: disabled ? 'not-allowed' : 'pointer',
                      border: checked ? '2px solid var(--color-primary)' : '1px solid var(--color-border)',
                      background: checked ? 'rgba(6, 63, 46, 0.08)' : (disabled ? '#F3F4F6' : 'var(--color-surface)'),
                      opacity: disabled ? 0.6 : 1
                    }}
                  >
                    <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{g.displayLabel}</div>
                    <div className="text-xs text-muted">
                      {g.diningGroup
                        ? `Merged (${g.diningGroup.displayLabel})`
                        : g.activeSession
                        ? `Occupied · ₹${Number(g.activeSession.currentOrderAmount || 0).toFixed(0)}${g.activeSession.customerName ? ` · ${g.activeSession.customerName}` : ''}`
                        : 'Available'}
                    </div>
                  </button>
                );
              })}
            </div>

            {selectedMergeGroups.length >= 2 && (
              <div style={{ padding: '10px 12px', borderRadius: '8px', background: '#F8FAF9', border: '1px solid var(--color-border)' }}>
                <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>
                  Merged Group Preview: {selectedMergeGroups.map((g) => g.displayLabel).join(' + ')}
                </div>
                {mergeOccupiedCount > 1 && (
                  <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '0.82rem', color: '#991B1B', fontWeight: 600 }}>
                    <input
                      type="checkbox"
                      checked={confirmOccupiedMerge}
                      onChange={(e) => setConfirmOccupiedMerge(e.target.checked)}
                    />
                    Confirm these {mergeOccupiedCount} occupied sessions belong to the same customer party and should be merged into one bill.
                  </label>
                )}
              </div>
            )}

            <div className="form-group">
              <label htmlFor="mergeCustomerNameInput">Customer / Group Name (Optional)</label>
              <input
                id="mergeCustomerNameInput"
                type="text"
                className="input"
                placeholder="e.g. Family of 8 / Rahul"
                value={mergeCustomerName}
                onChange={(e) => setMergeCustomerName(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button variant="primary" loading={submitting} disabled={selectedMergeBgIds.length < 2} onClick={handleConfirmMerge}>
                Merge Selected Tables
              </Button>
            </div>
          </div>
        )}

        {/* 2. TRANSFER TABLE */}
        {activeTab === 'transfer' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div className="form-group">
              <label htmlFor="transferSourceSelect">Active Customer Session to Move</label>
              <select
                id="transferSourceSelect"
                className="input"
                value={transferSessionId}
                onChange={(e) => setTransferSessionId(e.target.value)}
              >
                <option value="">Select active session...</option>
                {activeSessions.filter((s) => !s.diningGroupId).map((s) => (
                  <option key={s.sessionId} value={s.sessionId}>
                    {s.label} — ₹{s.amount} ({s.itemCount} items){s.customerName ? ` · ${s.customerName}` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-group">
              <label htmlFor="transferDestSelect">Destination Table / Billing Group</label>
              <select
                id="transferDestSelect"
                className="input"
                value={transferDestBgId}
                onChange={(e) => setTransferDestBgId(e.target.value)}
              >
                <option value="">Select destination...</option>
                {allBillingGroups.map((g) => (
                  <option
                    key={g.id}
                    value={g.id}
                    disabled={Boolean(g.activeSession) || Boolean(g.diningGroup)}
                  >
                    {g.displayLabel} {g.diningGroup ? `(Merged: ${g.diningGroup.displayLabel})` : g.activeSession ? `(Occupied · ₹${Number(g.activeSession.currentOrderAmount || 0).toFixed(0)})` : '— Available'}
                  </option>
                ))}
              </select>
            </div>

            <div className="form-group">
              <label htmlFor="transferReasonInput">Reason (Optional)</label>
              <input
                id="transferReasonInput"
                type="text"
                className="input"
                placeholder="e.g. Customer requested quieter table"
                value={transferReason}
                onChange={(e) => setTransferReason(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              <Button variant="primary" loading={submitting} disabled={!transferSessionId || !transferDestBgId} onClick={handleConfirmTransfer}>
                Transfer Session
              </Button>
            </div>
          </div>
        )}

        {/* 3. MANAGE MERGED GROUPS */}
        {activeTab === 'group' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {activeDiningGroups.length === 0 ? (
              <div className="text-sm text-muted" style={{ padding: '16px', textAlign: 'center' }}>
                No active merged dining groups right now. Use Merge Tables to create one.
              </div>
            ) : (
              <>
                <div className="form-group">
                  <label htmlFor="manageGroupSelect">Select Merged Dining Group</label>
                  <select
                    id="manageGroupSelect"
                    className="input"
                    value={currentGroup?.id || ''}
                    onChange={(e) => setSelectedDiningGroupId(e.target.value)}
                  >
                    {activeDiningGroups.map((dg) => (
                      <option key={dg.id} value={dg.id}>{dg.displayLabel}</option>
                    ))}
                  </select>
                </div>

                {currentGroup && (
                  <>
                    <div>
                      <div className="text-xs font-bold" style={{ marginBottom: '6px' }}>Current Tables in Group (Release Unused)</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                        {currentGroup.memberBillingGroupIds.map((bgId, idx) => (
                          <div key={bgId} style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', padding: '6px 10px', borderRadius: '8px', border: '1px solid var(--color-border)', background: '#F8FAF9' }}>
                            <span style={{ fontWeight: 600, fontSize: '0.85rem' }}>{currentGroup.memberLabels[idx] || 'Table'}</span>
                            {currentGroup.memberBillingGroupIds.length > 1 && (
                              <Button size="sm" variant="outline" disabled={submitting} onClick={() => handleReleaseMember(bgId)}>
                                Release
                              </Button>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>

                    <div>
                      <div className="text-xs font-bold" style={{ marginBottom: '6px' }}>Add Vacant Table(s) to Group</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                        {vacantBillingGroups.map((g) => {
                          const picked = extendBgIds.includes(g.id);
                          return (
                            <Button
                              key={g.id}
                              size="sm"
                              variant={picked ? 'primary' : 'outline'}
                              onClick={() => setExtendBgIds((prev) => picked ? prev.filter((id) => id !== g.id) : [...prev, g.id])}
                            >
                              + {g.displayLabel}
                            </Button>
                          );
                        })}
                      </div>
                      <div style={{ marginTop: '10px', display: 'flex', justifyContent: 'flex-end' }}>
                        <Button variant="primary" size="sm" loading={submitting} disabled={extendBgIds.length === 0} onClick={handleExtendGroup}>
                          Add Selected Table(s)
                        </Button>
                      </div>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
        )}

        {/* 4. COMBINE BILLS */}
        {activeTab === 'combine' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {role === 'CASHIER' && combinedRequests.length > 0 && (
              <div style={{ padding: '10px', borderRadius: '8px', background: '#FEF3C7', border: '1px solid #F59E0B' }}>
                <div style={{ fontWeight: 700, fontSize: '0.82rem', color: '#92400E', marginBottom: '6px' }}>
                  Waiter Combined-Bill Requests ({combinedRequests.length})
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  {combinedRequests.map((req) => (
                    <div key={req.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', fontSize: '0.82rem' }}>
                      <span>
                        <strong>{req.summary_snapshot?.consolidatedLabel || 'Combined Request'}</strong> · ₹{Number(req.requested_total || 0).toFixed(2)}
                      </span>
                      <Button size="sm" variant="primary" onClick={() => handleLoadCombinedRequest(req)}>
                        Load Selection
                      </Button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <p className="text-xs text-muted" style={{ margin: 0 }}>
              Select 2 or more unpaid dining sessions to combine into a single bill without physically merging tables.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}>
              {activeSessions.filter((s) => s.itemCount > 0).map((s) => {
                const checked = selectedCombineSessionIds.includes(s.sessionId);
                return (
                  <label
                    key={s.sessionId}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 12px',
                      borderRadius: '8px',
                      cursor: 'pointer',
                      border: checked ? '2px solid var(--color-primary)' : '1px solid var(--color-border)',
                      background: checked ? 'rgba(6, 63, 46, 0.06)' : 'var(--color-surface)'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCombineSession(s.sessionId)}
                      />
                      <div>
                        <div style={{ fontWeight: 700, fontSize: '0.88rem' }}>{s.label}</div>
                        <div className="text-xs text-muted">
                          {s.customerName || 'Walk-in Guest'} · {s.status} · {s.itemCount} items
                        </div>
                      </div>
                    </div>
                    <strong className="mono">₹{s.amount}</strong>
                  </label>
                );
              })}
              {activeSessions.filter((s) => s.itemCount > 0).length < 2 && (
                <div className="text-xs text-muted" style={{ padding: '12px', textAlign: 'center' }}>
                  At least 2 occupied sessions with active items are required to combine bills.
                </div>
              )}
            </div>

            {loadingPreview && <div className="text-xs text-muted">Calculating consolidated preview...</div>}

            {combinePreview && (
              <div style={{ padding: '12px', borderRadius: '8px', background: '#F8FAF9', border: '1px solid var(--color-border)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px' }}>
                  <strong>Consolidated Bill: {combinePreview.consolidatedLabel}</strong>
                  <strong className="mono" style={{ color: 'var(--color-primary)' }}>
                    Payable: ₹{Number(combinePreview.totals?.grandTotal || 0).toFixed(2)}
                  </strong>
                </div>
                <div className="text-xs text-muted">
                  {combinePreview.sessions.map((s) => `${s.label} (₹${s.subtotal})`).join(' + ')} · Tax: ₹{Number(combinePreview.totals?.totalTax || 0).toFixed(2)}
                </div>
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px' }}>
              <Button variant="outline" onClick={onClose}>Cancel</Button>
              {role === 'WAITER' ? (
                <Button
                  variant="primary"
                  loading={submitting}
                  disabled={selectedCombineSessionIds.length < 2}
                  onClick={handleRequestCombinedBill}
                >
                  Request Combined Bill
                </Button>
              ) : (
                <Button
                  variant="primary"
                  disabled={!combinePreview || loadingPreview}
                  onClick={handleProceedConsolidatedCheckout}
                >
                  Proceed to Consolidated Payment
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
