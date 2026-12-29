import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';
import { TableGrid } from '../tables/TableGrid';
import { BillingGroupModal } from '../tables/BillingGroupModal';
import { TableOpsModal } from '../tables/TableOpsModal';
import { CheckoutModal } from '../pos/CheckoutModal';
import { ReceiptModal } from '../pos/ReceiptModal';

export function CashierTableView({ company, onOpenPos = null }) {
  const { isConnected: isRealtimeConnected, subscribe: subscribeRealtime } = useRealtime();
  const [tables, setTables] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Selected table & billing group for settlement / details drawer
  const [selectedTable, setSelectedTable] = useState(null);
  const [selectedBillingGroupId, setSelectedBillingGroupId] = useState(null);
  const [groupSelectorTable, setGroupSelectorTable] = useState(null);
  const [sessionDetails, setSessionDetails] = useState(null);
  const pendingRefreshRef = useRef(false);
  const [kotsList, setKotsList] = useState([]);
  const [loadingDetails, setLoadingDetails] = useState(false);
  const [calcPreview, setCalcPreview] = useState(null);

  // Modals state
  const [checkoutModalOpen, setCheckoutModalOpen] = useState(false);
  const [receiptModalOpen, setReceiptModalOpen] = useState(false);
  const [settledInvoice, setSettledInvoice] = useState(null);
  const [printNotification, setPrintNotification] = useState(null);
  const [lastSettledInvoice, setLastSettledInvoice] = useState(null);
  const [isRetryingPrint, setIsRetryingPrint] = useState(false);
  const [tableOpsOpen, setTableOpsOpen] = useState(false);
  const [tableOpsTab, setTableOpsTab] = useState('merge');
  const [combinedRequests, setCombinedRequests] = useState([]);
  const [consolidatedCheckout, setConsolidatedCheckout] = useState(null);

  // Auto-dismiss print notification toast after 4 seconds
  useEffect(() => {
    if (printNotification) {
      const timer = setTimeout(() => {
        setPrintNotification(null);
      }, 4000);
      return () => clearTimeout(timer);
    }
  }, [printNotification]);

  // Stable refs to prevent interval recreation & unwanted drawer unmounts/flickering
  const selectedTableRef = useRef(selectedTable);
  selectedTableRef.current = selectedTable;

  const selectedBillingGroupIdRef = useRef(selectedBillingGroupId);
  selectedBillingGroupIdRef.current = selectedBillingGroupId;

  const checkoutModalOpenRef = useRef(checkoutModalOpen);
  checkoutModalOpenRef.current = checkoutModalOpen;

  const sessionDetailsRef = useRef(sessionDetails);
  sessionDetailsRef.current = sessionDetails;

  const lastItemsFingerprintRef = useRef('');

  const floorInFlightRef = useRef(false);
  const detailsRequestSeqRef = useRef(0);

  const fetchCombinedRequests = useCallback(async () => {
    try {
      const res = await api.tables.ops.listCombinedBillRequests('PENDING');
      setCombinedRequests(res?.data || []);
    } catch {
      // non-fatal
    }
  }, []);

  // Fetch tables list
  const fetchTables = useCallback(async (reqOpts = {}) => {
    if (floorInFlightRef.current) return;
    floorInFlightRef.current = true;
    try {
      const res = await api.tables.list(reqOpts);
      const updatedList = res?.data || [];
      setTables(updatedList);
      setError(null);

      // If a table is currently open in the settlement drawer, update its status pill
      if (selectedTableRef.current) {
        const matching = updatedList.find((t) => t.id === selectedTableRef.current.id);
        if (matching) {
          const isMulti = Number(matching.billingGroupCount || 1) > 1;
          const activeGroupId = selectedBillingGroupIdRef.current;
          const matchingGroup = isMulti && activeGroupId
            ? (matching.billingGroups || []).find((g) => g.id === activeGroupId)
            : null;
          const stillOccupied = isMulti
            ? Boolean(matchingGroup?.activeSession)
            : (matching.status !== 'AVAILABLE' && Boolean(matching.activeSession));

          if (!stillOccupied) {
            setSelectedTable(null);
            setSelectedBillingGroupId(null);
            setSessionDetails(null);
            setKotsList([]);
            setCalcPreview(null);
            lastItemsFingerprintRef.current = '';
          } else {
            const nextStatus = isMulti ? matchingGroup.status : matching.status;
            if (nextStatus !== selectedTableRef.current.status) {
              setSelectedTable((prev) => (prev ? { ...prev, status: nextStatus } : null));
            }
          }
        }
      }
    } catch (err) {
      setError(err.message || 'Failed to load restaurant floor tables');
    } finally {
      floorInFlightRef.current = false;
      setLoading(false);
    }
  }, []);

  // Load detailed session data & tax preview when table/group selected
  const loadTableDetails = useCallback(async (table, isBackground = false, billingGroupIdOverride = null) => {
    if (!table) return;

    const targetGroupId = billingGroupIdOverride !== null
      ? billingGroupIdOverride
      : (selectedBillingGroupIdRef.current || table.selectedBillingGroupId || null);
    const targetGroup = targetGroupId
      ? (table.billingGroups || []).find((g) => g.id === targetGroupId)
      : null;
    const targetSession = targetGroup ? targetGroup.activeSession : table.activeSession;

    if (!targetSession) {
      setSelectedTable(table);
      setSessionDetails(null);
      setKotsList([]);
      setCalcPreview(null);
      lastItemsFingerprintRef.current = '';
      return;
    }

    // Only show full loading spinner if there are no session details loaded yet (first open)
    if (!isBackground) {
      setLoadingDetails(true);
    }

    const reqSeq = ++detailsRequestSeqRef.current;

    try {
      const reqOpts = {
        ...(isBackground ? { noRetry: true } : {}),
        ...(targetGroupId ? { billingGroupId: targetGroupId } : {})
      };
      const [tableRes, kotRes] = await Promise.all([
        api.tables.get(table.id, reqOpts),
        api.tables.listKots(targetSession.id).catch(() => ({ data: [] }))
      ]);

      // Discard stale out-of-order response if user switched table/group while request was in flight
      if (reqSeq !== detailsRequestSeqRef.current) return;
      if (targetGroupId && selectedBillingGroupIdRef.current && selectedBillingGroupIdRef.current !== targetGroupId) return;

      const detailedTable = tableRes.data;
      if (!detailedTable || !detailedTable.activeSession) {
        setSelectedTable((prev) => (prev && prev.id === table.id ? { ...prev, ...detailedTable, activeSession: null } : table));
        setSessionDetails(null);
        setKotsList([]);
        setCalcPreview(null);
        lastItemsFingerprintRef.current = '';
        return;
      }

      if (targetGroupId && detailedTable.activeSession.billingGroupId !== targetGroupId) {
        return;
      }

      const activeItems = (detailedTable.activeSession.items || []).filter(
        (it) => it.kotStatus !== 'CANCELLED' && Number(it.quantity || 0) > 0
      );
      const sanitizedSession = {
        ...detailedTable.activeSession,
        items: activeItems
      };

      // Update states smoothly without unmounting or flickering
      setSelectedTable((prev) => (prev && prev.id === table.id ? { ...prev, ...detailedTable, activeSession: sanitizedSession } : { ...detailedTable, activeSession: sanitizedSession }));
      setSessionDetails(sanitizedSession);
      setKotsList(kotRes.data || []);

      const items = activeItems;
      const newFingerprint = `${detailedTable.activeSession.id}|` + items.map((it) => `${it.productId}:${it.quantity}:${it.unitPrice}`).join('|');

      // Only re-calculate tax preview when session or items actually change
      if (newFingerprint !== lastItemsFingerprintRef.current) {
        lastItemsFingerprintRef.current = newFingerprint;

        if (items.length > 0) {
          const previewItems = items.map((it) => ({
            productId: it.productId,
            quantity: it.quantity,
            discountAmount: 0
          }));

          try {
            const previewRes = await api.billing.calculateCartPreview(previewItems);
            if (reqSeq !== detailsRequestSeqRef.current) return;
            setCalcPreview(previewRes.data || null);
          } catch {
            if (reqSeq !== detailsRequestSeqRef.current) return;
            const subtotal = items.reduce((s, it) => s + (Number(it.unitPrice) * it.quantity), 0);
            setCalcPreview({
              subtotalGross: subtotal.toFixed(2),
              totalTaxableAmount: subtotal.toFixed(2),
              taxableAmount: subtotal.toFixed(2),
              totalTax: '0.00',
              totalCgstAmount: '0.00',
              cgst: '0.00',
              totalSgstAmount: '0.00',
              sgst: '0.00',
              grandTotal: subtotal.toFixed(2)
            });
          }
        } else {
          setCalcPreview(null);
        }
      }
    } catch (err) {
      if (!isBackground) {
        setError(err.message || 'Failed to load table session details');
      }
    } finally {
      setLoadingDetails(false);
    }
  }, []);

  // Flush any deferred realtime refresh once the checkout modal closes
  useEffect(() => {
    if (!checkoutModalOpen && pendingRefreshRef.current) {
      pendingRefreshRef.current = false;
      fetchTables({ noRetry: true });
      if (selectedTableRef.current) {
        loadTableDetails(selectedTableRef.current, true);
      }
    }
  }, [checkoutModalOpen, fetchTables, loadTableDetails]);

  // Event-driven realtime sync with 3s adaptive fallback polling when WS is disconnected
  useEffect(() => {
    fetchTables();
    fetchCombinedRequests();
    const interval = !isRealtimeConnected
      ? setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          fetchTables({ noRetry: true });
          fetchCombinedRequests();
          const currentTable = selectedTableRef.current;
          // Do not poll drawer details if checkout modal is currently open or no table selected
          if (currentTable && !checkoutModalOpenRef.current) {
            loadTableDetails(currentTable, true);
          }
        }, 3000)
      : null;

    const unsubRealtime = subscribeRealtime(
      [
        'table.updated',
        'table.merged',
        'table.transferred',
        'table.group_updated',
        'table.released',
        'billing.combined_requested',
        'billing.combined_completed',
        'order.updated',
        'kot.created',
        'kot.cancelled',
        'sale.completed',
        'realtime.resync'
      ],
      (evt) => {
        fetchTables({ noRetry: true });
        if (
          evt.type === 'billing.combined_requested' ||
          evt.type === 'billing.combined_completed' ||
          evt.type === 'realtime.resync'
        ) {
          fetchCombinedRequests();
        }
        const currentTable = selectedTableRef.current;
        if (!currentTable) return;

        // Ignore events explicitly belonging to a different billing group or table
        if (evt.type !== 'realtime.resync') {
          if (evt.tableId && evt.tableId !== currentTable.id) return;
          if (selectedBillingGroupIdRef.current && evt.billingGroupId && evt.billingGroupId !== selectedBillingGroupIdRef.current) return;
        }

        if (checkoutModalOpenRef.current) {
          pendingRefreshRef.current = true;
        } else {
          loadTableDetails(currentTable, true);
        }
      }
    );

    const handleSaleCompleted = () => {
      fetchTables();
      const currentTable = selectedTableRef.current;
      if (currentTable) {
        loadTableDetails(currentTable, true);
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        fetchTables({ noRetry: true });
        const currentTable = selectedTableRef.current;
        if (currentTable && !checkoutModalOpenRef.current) {
          loadTableDetails(currentTable, true);
        }
      }
    };

    window.addEventListener('sale_completed', handleSaleCompleted);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      if (interval) clearInterval(interval);
      unsubRealtime();
      window.removeEventListener('sale_completed', handleSaleCompleted);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [fetchTables, loadTableDetails, isRealtimeConnected, subscribeRealtime]);

  const resetDrawerState = () => {
    detailsRequestSeqRef.current += 1;
    setSelectedTable(null);
    setSelectedBillingGroupId(null);
    setSessionDetails(null);
    setKotsList([]);
    setCalcPreview(null);
    lastItemsFingerprintRef.current = '';
  };

  // Handle table click from grid
  const handleSelectTable = (table) => {
    if (Number(table.billingGroupCount || 1) > 1) {
      setGroupSelectorTable(table);
      return;
    }
    if (selectedTable?.id === table.id && sessionDetails) {
      loadTableDetails(table, true, null);
      return;
    }
    lastItemsFingerprintRef.current = '';
    setSelectedBillingGroupId(null);
    setSessionDetails(null);
    setKotsList([]);
    setCalcPreview(null);
    setSelectedTable(table);
    loadTableDetails(table, false, null);
  };

  const handleSelectBillingGroup = (group) => {
    const latestTable = tables.find((t) => t.id === groupSelectorTable?.id) || groupSelectorTable;
    if (!latestTable) return;
    setGroupSelectorTable(null);
    detailsRequestSeqRef.current += 1;
    lastItemsFingerprintRef.current = '';
    setSessionDetails(null);
    setKotsList([]);
    setCalcPreview(null);
    setSelectedBillingGroupId(group.id);
    selectedBillingGroupIdRef.current = group.id;
    const enriched = {
      ...latestTable,
      selectedBillingGroupId: group.id,
      selectedGroupLabel: group.displayLabel,
      status: group.status || 'AVAILABLE'
    };
    setSelectedTable(enriched);
    loadTableDetails(enriched, false, group.id);
  };

  // Release an occupied table that has no items (nothing to bill)
  const [releasing, setReleasing] = useState(false);
  const handleReleaseTable = async () => {
    if (!sessionDetails?.id) return;
    setReleasing(true);
    try {
      await api.tables.release(sessionDetails.id);
      resetDrawerState();
      fetchTables();
    } catch (err) {
      alert(err.message || 'Could not release this table.');
    } finally {
      setReleasing(false);
    }
  };

  // Checkout completed callback: Thermal print job is dispatched by backend queue to Android Print Agent
  const handleCheckoutSuccess = (invoice) => {
    setCheckoutModalOpen(false);
    resetDrawerState();
    fetchTables();
    setLastSettledInvoice(invoice);
    setPrintNotification({
      type: 'success',
      message: 'Bill sent to printer'
    });
  };

  const handleRetryPrint = async (invoiceId) => {
    if (!invoiceId || isRetryingPrint) return;
    setIsRetryingPrint(true);
    try {
      await api.billing.printReceipt(invoiceId, { reason: 'Cashier manual print retry' });
      setPrintNotification({
        type: 'success',
        message: 'Bill sent to printer'
      });
    } catch (err) {
      setPrintNotification({
        type: 'error',
        message: 'Printing failed. Please check printer connection.'
      });
    } finally {
      setIsRetryingPrint(false);
    }
  };

  // Map session items to cartItems format expected by CheckoutModal
  const checkoutCartItems = (sessionDetails?.items || []).map((it) => ({
    product: {
      id: it.productId,
      name: it.productName,
      brand_name: it.brandName,
      selling_price: it.unitPrice
    },
    quantity: it.quantity,
    discountAmount: 0
  }));

  return (
    <div className="cashier-tables-container">
      {/* HEADER BANNER */}
      <div className="cashier-floor-header">
        <div className="header-info">
          <h2>Restaurant Dine-in Tables &amp; Settlements</h2>
          <p>Retrieve active dine-in table orders, collect customer payments, print tax receipts, and close tables.</p>
        </div>

        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="switch-to-counter-btn"
            onClick={() => {
              setTableOpsTab('merge');
              setTableOpsOpen(true);
            }}
          >
            <span>Merge / Transfer</span>
          </button>

          <button
            type="button"
            className="switch-to-counter-btn"
            style={combinedRequests.length > 0 ? { borderColor: '#F59E0B', background: '#FEF3C7', color: '#92400E' } : undefined}
            onClick={() => {
              setTableOpsTab('combine');
              setTableOpsOpen(true);
            }}
          >
            <span>Combine Bills{combinedRequests.length > 0 ? ` (${combinedRequests.length})` : ''}</span>
          </button>

          {onOpenPos && (
            <button
              type="button"
              className="switch-to-counter-btn"
              onClick={onOpenPos}
            >
              <span>Switch to Counter POS</span>
            </button>
          )}
        </div>
      </div>

      {/* MAIN SPLIT: TABLES GRID + SETTLEMENT DRAWER */}
      <div className="cashier-floor-body">
        {/* LEFT / CENTER: TABLES GRID */}
        <div className="cashier-grid-area">
          <TableGrid
            tables={tables}
            loading={loading}
            error={error}
            onSelectTable={handleSelectTable}
            selectedTableId={selectedTable?.id}
            role="CASHIER"
            onRefresh={fetchTables}
          />
        </div>

        {/* RIGHT: TABLE ORDER SETTLEMENT DRAWER */}
        <aside className={`cashier-settlement-drawer ${selectedTable ? 'open' : ''}`}>
          {selectedTable ? (
            <div className="drawer-content">
              {/* Drawer Header */}
              <div className="drawer-header">
                <div className="drawer-title-wrap">
                  <span className="drawer-table-badge">
                    {selectedTable.selectedGroupLabel || `Table ${selectedTable.tableNumber}`}
                  </span>
                  <span className={`drawer-status-pill ${(selectedTable.status || 'AVAILABLE').toLowerCase()}`}>
                    {selectedTable.status === 'BILL_REQUESTED'
                      ? 'Bill Requested'
                      : selectedTable.status === 'ORDER_PENDING'
                      ? 'KOT Pending'
                      : selectedTable.status}
                  </span>
                  {Number(selectedTable.billingGroupCount || 1) > 1 && (
                    <button
                      type="button"
                      onClick={() => setGroupSelectorTable(tables.find((t) => t.id === selectedTable.id) || selectedTable)}
                      style={{
                        background: 'var(--color-surface)',
                        border: '1px solid var(--color-border-strong)',
                        borderRadius: '6px',
                        padding: '3px 8px',
                        fontSize: '0.75rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        color: 'var(--color-heading)'
                      }}
                    >
                      Switch Group
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="drawer-close-btn"
                  onClick={resetDrawerState}
                >
                  ✕
                </button>
              </div>

              {loadingDetails && !sessionDetails ? (
                <div className="drawer-loading">
                  <div className="table-spinner" />
                  <span>Loading table order and KOT tickets...</span>
                </div>
              ) : sessionDetails ? (
                <>
                  {/* SCROLLABLE BODY (Unified single scroll container) */}
                  <div className="drawer-body-scroll custom-scrollbar">
                    {/* Session Overview Stats */}
                    <div className="drawer-meta-card">
                      <div className="meta-card-row">
                        <span className="label">Customer:</span>
                        <strong className="val" style={{ color: sessionDetails.customerName ? '#0A3D29' : '#64748B' }}>
                          {sessionDetails.customerName || 'Walk-in Guest'}
                        </strong>
                        <button
                          type="button"
                          onClick={async () => {
                            const entered = window.prompt('Enter customer name (optional):', sessionDetails.customerName || '');
                            if (entered === null) return;
                            try {
                              const res = await api.tables.updateCustomerName(sessionDetails.id, entered);
                              setSessionDetails((prev) => (prev ? { ...prev, customerName: res.data?.customerName || null } : prev));
                              fetchTables({ noRetry: true });
                            } catch { /* ignore */ }
                          }}
                          style={{ marginLeft: '8px', background: 'none', border: '1px solid #CBD5E1', borderRadius: '6px', padding: '1px 7px', fontSize: '0.72rem', fontWeight: 700, color: '#0A3D29', cursor: 'pointer' }}
                        >
                          {sessionDetails.customerName ? 'Edit' : '+ Name'}
                        </button>
                      </div>
                      <div className="meta-card-row">
                        <span className="label">Assigned Waiter:</span>
                        <strong className="val">{sessionDetails.waiterName}</strong>
                      </div>
                      {sessionDetails.notes && (
                        <div className="meta-card-row notes">
                          <span className="label">Notes:</span>
                          <span className="val">{sessionDetails.notes}</span>
                        </div>
                      )}
                    </div>

                    {/* KOT Batches History */}
                    {kotsList.length > 0 && (
                      <div className="drawer-kots-card">
                        <span className="kots-title">Kitchen Order Tickets ({kotsList.length} Batches)</span>
                        <div className="kots-pills">
                          {kotsList.map((k) => (
                            <div key={k.id} className="kot-chip">
                              <span className="kot-batch">Batch #{k.batchNumber || 1}</span>
                              <span className="kot-num">#{k.kotNumber}</span>
                              <span className="kot-items">{k.itemsCount} items</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    {/* Order Line Items */}
                    <div className="drawer-items-list">
                      <h4>Ordered Items ({sessionDetails.orderedItemsCount || sessionDetails.items?.length || 0})</h4>
                      <div className="items-table-wrap">
                        <table className="drawer-items-table">
                          <thead>
                            <tr>
                              <th>Item</th>
                              <th>Qty</th>
                              <th>Price</th>
                              <th>Total</th>
                            </tr>
                          </thead>
                          <tbody>
                            {sessionDetails.items?.map((it) => (
                              <tr key={it.id}>
                                <td className="item-name-cell">
                                  <strong>{it.productName}</strong>
                                  {it.notes && (
                                    <div className="cashier-item-note" style={{ fontSize: '0.72rem', color: 'var(--color-warning)', background: 'var(--color-warning-soft)', padding: '1px 6px', borderRadius: '4px', marginTop: '2px', display: 'inline-block' }}>
                                      {it.notes}
                                    </div>
                                  )}
                                </td>
                                <td className="qty-cell">×{it.quantity}</td>
                                <td className="price-cell">₹{Number(it.unitPrice).toFixed(2)}</td>
                                <td className="total-cell">
                                  ₹{(Number(it.unitPrice) * it.quantity).toFixed(2)}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  </div>

                  {/* PINNED BOTTOM FOOTER (Statutory Tax Breakdown + Action Buttons) */}
                  <div className="drawer-pinned-footer">
                    {/* Statutory Tax Breakdown */}
                    {calcPreview && (
                      <div className="drawer-tax-summary">
                        <div className="tax-row">
                          <span>Taxable Amount</span>
                          <span>₹{Number(calcPreview.totalTaxableAmount ?? calcPreview.taxableAmount ?? 0).toFixed(2)}</span>
                        </div>
                        <div className="tax-row">
                          <span>CGST</span>
                          <span>₹{Number(calcPreview.totalCgstAmount ?? calcPreview.cgst ?? 0).toFixed(2)}</span>
                        </div>
                        <div className="tax-row">
                          <span>SGST</span>
                          <span>₹{Number(calcPreview.totalSgstAmount ?? calcPreview.sgst ?? 0).toFixed(2)}</span>
                        </div>
                        {Number(calcPreview.totalIgstAmount || 0) > 0 && (
                          <div className="tax-row">
                            <span>IGST</span>
                            <span>₹{Number(calcPreview.totalIgstAmount).toFixed(2)}</span>
                          </div>
                        )}
                        {Number(calcPreview.roundingAdjustment || 0) !== 0 && (
                          <div className="tax-row">
                            <span>Round Off</span>
                            <span>{Number(calcPreview.roundingAdjustment) > 0 ? '+' : ''}₹{Number(calcPreview.roundingAdjustment).toFixed(2)}</span>
                          </div>
                        )}
                        <div className="tax-row grand-total-row">
                          <span>Grand Total Payable</span>
                          <span className="grand-val">₹{Number(calcPreview.grandTotal ?? sessionDetails.totalAmount ?? 0).toFixed(2)}</span>
                        </div>
                      </div>
                    )}

                    {/* Drawer Footer Actions */}
                    <div className="drawer-actions-footer">
                      {(sessionDetails.items || []).length === 0 ? (
                        <button
                          type="button"
                          className="btn-collect-payment"
                          onClick={handleReleaseTable}
                          disabled={releasing}
                          title="No items ordered — free this table"
                        >
                          <span>{releasing ? 'RELEASING...' : 'RELEASE TABLE'}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-collect-payment"
                          disabled={
                            loadingDetails ||
                            !calcPreview ||
                            !sessionDetails?.id ||
                            (Number(selectedTable?.billingGroupCount || 1) > 1 &&
                              (!selectedBillingGroupId || sessionDetails?.billingGroupId !== selectedBillingGroupId))
                          }
                          onClick={() => setCheckoutModalOpen(true)}
                        >
                          <span>{loadingDetails ? 'LOADING...' : 'COMPLETE PAYMENT'}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-back-to-tables"
                        onClick={resetDrawerState}
                        style={{
                          marginTop: '8px',
                          width: '100%',
                          padding: '10px 16px',
                          background: 'transparent',
                          border: '1px solid var(--color-border)',
                          borderRadius: '8px',
                          color: 'var(--color-text-muted)',
                          fontWeight: '600',
                          cursor: 'pointer'
                        }}
                      >
                        ← Back to Tables
                      </button>
                    </div>
                  </div>
                </>
              ) : (
                <div className="drawer-empty-table">
                  <h3>Table {selectedTable.tableNumber} is Available</h3>
                  <p>There is no active dining session at this table currently.</p>
                </div>
              )}
            </div>
          ) : (
            <div className="drawer-placeholder">
              <h3>Select a Table</h3>
              <p>Touch any occupied table or bill-requested table on the floor grid to review items, calculate taxes, and collect payment.</p>
            </div>
          )}
        </aside>
      </div>

      {/* CHECKOUT MODAL CONNECTED DIRECTLY TO ACTIVE TABLE SESSION */}
      {checkoutModalOpen && sessionDetails && (
        <CheckoutModal
          isOpen={checkoutModalOpen}
          onClose={() => setCheckoutModalOpen(false)}
          cartItems={checkoutCartItems}
          calculation={calcPreview}
          onCheckoutSuccess={handleCheckoutSuccess}
          activeTableSessionId={sessionDetails.id}
          initialCustomerName={sessionDetails.customerName || ''}
          expectedBillingGroupId={Number(selectedTable?.billingGroupCount || 1) > 1 ? selectedBillingGroupId : null}
        />
      )}

      {/* CONSOLIDATED MULTI-SESSION CHECKOUT MODAL */}
      {consolidatedCheckout && (
        <CheckoutModal
          isOpen={Boolean(consolidatedCheckout)}
          onClose={() => setConsolidatedCheckout(null)}
          cartItems={consolidatedCheckout.items.map((it) => ({
            product: { id: it.productId, name: it.productName, brand_name: it.brandName, selling_price: it.unitPrice },
            quantity: it.quantity,
            discountAmount: 0
          }))}
          calculation={consolidatedCheckout.totals}
          consolidatedSessionIds={consolidatedCheckout.sessionIds}
          consolidatedRequestId={consolidatedCheckout.requestId || null}
          consolidatedLabel={consolidatedCheckout.consolidatedLabel}
          initialCustomerName={consolidatedCheckout.sessions.find((s) => s.customerName)?.customerName || ''}
          onCheckoutSuccess={(inv) => {
            setConsolidatedCheckout(null);
            resetDrawerState();
            fetchTables();
            fetchCombinedRequests();
            setLastSettledInvoice(inv);
            setSettledInvoice(inv);
            setReceiptModalOpen(true);
            setPrintNotification({ type: 'success', message: 'Consolidated bill settled & sent to printer' });
          }}
        />
      )}

      <TableOpsModal
        isOpen={tableOpsOpen}
        onClose={() => setTableOpsOpen(false)}
        initialTab={tableOpsTab}
        role="CASHIER"
        tables={tables}
        initialSessionId={sessionDetails?.id || null}
        initialDiningGroupId={sessionDetails?.diningGroupId || selectedTable?.diningGroup?.id || null}
        combinedRequests={combinedRequests}
        onSuccess={async (msg) => {
          await fetchTables();
          await fetchCombinedRequests();
          if (selectedTableRef.current) {
            await loadTableDetails(selectedTableRef.current, true);
          }
          if (msg) setPrintNotification({ type: 'success', message: msg });
        }}
        onStartConsolidatedCheckout={(preview, reqId) => {
          setConsolidatedCheckout({ ...preview, requestId: reqId });
        }}
      />

      {/* Non-blocking Cashier Print Notification Toast */}
      {printNotification && (
        <div
          role="status"
          style={{
            position: 'fixed',
            top: '20px',
            right: '20px',
            zIndex: 9999,
            minWidth: '280px',
            maxWidth: '400px',
            boxShadow: '0 6px 20px rgba(0,0,0,0.2)',
            borderRadius: '8px'
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '12px 16px',
              backgroundColor: printNotification.type === 'error' ? '#dc2626' : '#15803d',
              color: '#ffffff',
              borderRadius: '8px',
              fontSize: '0.92rem',
              fontWeight: 600,
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span>{printNotification.type === 'error' ? '!' : '✓'}</span>
              <span>{printNotification.message}</span>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {printNotification.type === 'error' && lastSettledInvoice && (
                <button
                  type="button"
                  onClick={() => handleRetryPrint(lastSettledInvoice.id || lastSettledInvoice.invoice_id)}
                  disabled={isRetryingPrint}
                  style={{
                    background: 'rgba(255,255,255,0.25)',
                    border: 'none',
                    color: '#ffffff',
                    padding: '3px 8px',
                    borderRadius: '4px',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                    fontWeight: 700
                  }}
                >
                  {isRetryingPrint ? 'Retrying...' : 'Retry'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPrintNotification(null)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: '#ffffff',
                  cursor: 'pointer',
                  fontSize: '1rem',
                  lineHeight: 1,
                  opacity: 0.8
                }}
                aria-label="Dismiss"
              >
                ✕
              </button>
            </div>
          </div>
        </div>
      )}

      {/* BILLING GROUP SELECTOR MODAL FOR MULTI-GROUP TABLES */}
      <BillingGroupModal
        isOpen={Boolean(groupSelectorTable)}
        table={tables.find((t) => t.id === groupSelectorTable?.id) || groupSelectorTable}
        role="CASHIER"
        onClose={() => setGroupSelectorTable(null)}
        onSelectGroup={handleSelectBillingGroup}
      />

      {/* RECEIPT MODAL FOR PRINTING THERMAL TAX INVOICE */}
      {receiptModalOpen && settledInvoice && (
        <ReceiptModal
          isOpen={receiptModalOpen}
          onClose={() => {
            setReceiptModalOpen(false);
            setSettledInvoice(null);
          }}
          invoice={settledInvoice}
          company={company}
        />
      )}
    </div>
  );
}
