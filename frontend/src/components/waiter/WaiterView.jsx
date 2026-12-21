import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';
import { TableGrid } from '../tables/TableGrid';
import { BillingGroupModal } from '../tables/BillingGroupModal';
import { WaiterOrderScreen } from './WaiterOrderScreen';
import { WaiterIncomingOrdersModal } from './WaiterIncomingOrdersModal';
import { useFullscreen } from '../../hooks/useFullscreen';
import { Maximize, Minimize, Bell } from 'lucide-react';

export function WaiterView() {
  const { user, company, logout } = useAuth();
  const { isConnected: isRealtimeConnected, subscribe: subscribeRealtime } = useRealtime();
  const { isFullscreen, toggleFullscreen } = useFullscreen();

  const [tables, setTables] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  // Active view: either floor tables list (null) or a specific table ordering screen
  const [activeTable, setActiveTable] = useState(null);
  const [groupSelectorTable, setGroupSelectorTable] = useState(null);
  const [groupSelectorLoading, setGroupSelectorLoading] = useState(false);
  const [incomingOrders, setIncomingOrders] = useState([]);
  const [incomingModalOpen, setIncomingModalOpen] = useState(false);

  // Seating Modal State
  const [seatingModalOpen, setSeatingModalOpen] = useState(false);
  const [tableToSeat, setTableToSeat] = useState(null);
  const [guestCount, setGuestCount] = useState(2);
  const [orderNotes, setOrderNotes] = useState('');
  const [seatingLoading, setSeatingLoading] = useState(false);
  const [seatingError, setSeatingError] = useState(null);

  // Live IST Clock
  const [currentTime, setCurrentTime] = useState('');
  useEffect(() => {
    const updateTime = () => {
      const now = new Date();
      setCurrentTime(
        now.toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true
        })
      );
    };
    updateTime();
    const interval = setInterval(updateTime, 1000);
    return () => clearInterval(interval);
  }, []);

  // Fetch all 10 tables
  const fetchTables = useCallback(async (reqOpts = {}) => {
    try {
      const res = await api.tables.list(reqOpts);
      setTables(res?.data || []);
      setError(null);
    } catch (err) {
      setError(err.message || 'Failed to load restaurant tables');
    } finally {
      setLoading(false);
    }
  }, []);

  // Fetch incoming QR digital menu orders
  const fetchIncomingOrders = useCallback(async () => {
    try {
      const res = await api.digitalMenu.listOrders();
      setIncomingOrders(res?.data || []);
    } catch {
      // ignore transient errors
    }
  }, []);

  // Event-driven realtime sync with 3s adaptive fallback polling when WS is disconnected
  useEffect(() => {
    fetchTables();
    fetchIncomingOrders();
    const poller = !isRealtimeConnected
      ? setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          fetchTables({ noRetry: true });
          fetchIncomingOrders();
        }, 3000)
      : null;
    const unsubRealtime = subscribeRealtime(
      ['table.updated', 'kot.created', 'kot.cancelled', 'sale.completed', 'menu.availability_changed', 'digital_order.created', 'digital_order.updated', 'realtime.resync'],
      (evt) => {
        if (evt.type === 'digital_order.created' || evt.type === 'digital_order.updated' || evt.type === 'realtime.resync') {
          fetchIncomingOrders();
        }
        fetchTables({ noRetry: true });
      }
    );
    const handleSaleCompleted = () => {
      fetchTables();
    };
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        fetchTables({ noRetry: true });
        fetchIncomingOrders();
      }
    };
    window.addEventListener('sale_completed', handleSaleCompleted);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      if (poller) clearInterval(poller);
      unsubRealtime();
      window.removeEventListener('sale_completed', handleSaleCompleted);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [fetchTables, fetchIncomingOrders, isRealtimeConnected, subscribeRealtime]);

  const openOrResumeTableGroup = async (table, billingGroupId = null) => {
    setLoading(true);
    setGroupSelectorLoading(true);
    setError(null);
    try {
      const reqOpts = billingGroupId ? { billingGroupId } : {};
      const currentTarget = billingGroupId
        ? (table.billingGroups || []).find((g) => g.id === billingGroupId)
        : null;
      const isOccupied = billingGroupId
        ? Boolean(currentTarget?.activeSession)
        : Boolean(table.activeSession) || (table.status && table.status !== 'AVAILABLE');

      if (!isOccupied) {
        try {
          await api.tables.open(table.id, {
            guestCount: 2,
            ...(billingGroupId ? { billingGroupId } : {})
          });
        } catch {
          // If concurrently opened on another device, fetch fresh group state below
        }
      }
      const fresh = await api.tables.get(table.id, reqOpts);
      setGroupSelectorTable(null);
      setActiveTable(fresh?.data || table);
    } catch (err) {
      setError(err.message || 'Failed to open table order');
    } finally {
      setLoading(false);
      setGroupSelectorLoading(false);
    }
  };

  // Handle table click - single-group opens menu directly; multi-group opens group selector
  const handleSelectTable = async (table) => {
    if (Number(table.billingGroupCount || 1) > 1) {
      setGroupSelectorTable(table);
      return;
    }
    await openOrResumeTableGroup(table, null);
  };

  // Confirm seating and open table session
  const handleConfirmSeat = async (e) => {
    e.preventDefault();
    if (!tableToSeat) return;

    setSeatingLoading(true);
    setSeatingError(null);

    try {
      const res = await api.tables.open(tableToSeat.id, {
        guestCount,
        notes: orderNotes
      });

      // Refresh table details and transition directly into ordering
      const freshTableRes = await api.tables.get(tableToSeat.id);
      setSeatingModalOpen(false);
      setTableToSeat(null);
      setActiveTable(freshTableRes?.data || null);
      fetchTables();
    } catch (err) {
      setSeatingError(err.message || 'Failed to seat guests at table');
    } finally {
      setSeatingLoading(false);
    }
  };

  // If ordering screen is active for a table, render WaiterOrderScreen
  if (activeTable) {
    return (
      <WaiterOrderScreen
        table={activeTable}
        onBack={() => {
          setActiveTable(null);
          fetchTables();
        }}
        onTableUpdated={(updated) => {
          setActiveTable(updated);
          fetchTables();
        }}
      />
    );
  }

  return (
    <div className="waiter-app-shell waiter-theme">
      {/* WAITER TOP NAVIGATION */}
      <header className="waiter-top-header">
        <div className="header-brand-wrap">
          <div className="brand-icon-box">8it</div>
          <div className="brand-headings">
            <span className="brand-main">8itcafe & Seri's hub</span>
            <span className="brand-sub">Table Service Terminal</span>
          </div>
        </div>

        <div className="header-center-info">
          <span className="live-clock">{currentTime || '12:00:00 PM'} (IST)</span>
        </div>

        <div className="header-user-wrap">
          {(() => {
            const pendingCount = incomingOrders.filter((o) => o.status === 'PENDING_APPROVAL' || o.status === 'REVISION_PENDING_CUSTOMER').length;
            return (
              <button
                type="button"
                onClick={() => { setIncomingModalOpen(true); fetchIncomingOrders(); }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  padding: '8px 14px',
                  borderRadius: '10px',
                  border: pendingCount > 0 ? '1px solid #F59E0B' : '1px solid var(--color-border-strong)',
                  background: pendingCount > 0 ? '#FEF3C7' : '#FFFFFF',
                  color: pendingCount > 0 ? '#92400E' : '#0A3D29',
                  fontWeight: 700,
                  fontSize: '0.85rem',
                  cursor: 'pointer'
                }}
              >
                <Bell size={16} aria-hidden="true" />
                <span>Incoming Orders</span>
                {pendingCount > 0 && (
                  <span style={{ background: '#DC2626', color: '#FFFFFF', borderRadius: '999px', padding: '1px 7px', fontSize: '0.75rem', fontWeight: 800 }}>
                    {pendingCount}
                  </span>
                )}
              </button>
            );
          })()}

          <button
            type="button"
            className="waiter-fullscreen-btn"
            onClick={toggleFullscreen}
            title={isFullscreen ? "Exit Fullscreen" : "Enter Fullscreen (Tablet POS)"}
            aria-label="Toggle Fullscreen Mode"
          >
            {isFullscreen ? <Minimize className="ui-icon" aria-hidden="true" /> : <Maximize className="ui-icon" aria-hidden="true" />}
            <span className="waiter-fullscreen-text">{isFullscreen ? 'Exit Full' : 'Full Screen'}</span>
          </button>

          <div className="user-pill">
            <span className="user-name">{user?.fullName || user?.username || 'Waiter'}</span>
            <span className="role-badge">WAITER</span>
          </div>

          <button
            type="button"
            className="waiter-logout-btn"
            onClick={logout}
            title="Sign Out"
          >
            Sign Out
          </button>
        </div>
      </header>

      {/* MAIN RESTAURANT FLOOR CONTAINER */}
      <main className="waiter-floor-main">
        <div className="floor-hero-banner">
          <div className="banner-title-block">
            <h2>Dine-in Floor &amp; Table Service</h2>
            <p>Select an available table to seat guests or open an active table to take orders and send KOTs to the kitchen.</p>
          </div>
        </div>

        {/* 10 Tables Grid */}
        <TableGrid
          tables={tables}
          loading={loading}
          error={error}
          onSelectTable={handleSelectTable}
          role="WAITER"
          onRefresh={fetchTables}
        />
      </main>

      {/* SEATING MODAL */}
      {seatingModalOpen && tableToSeat && (
        <div className="cafe-modal-backdrop" onClick={() => setSeatingModalOpen(false)}>
          <div
            className="cafe-modal-dialog seating-modal"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-modal="true"
          >
            <div className="modal-header">
              <div className="modal-title-wrap">
                <h3>Seat Guests — Table {tableToSeat.tableNumber}</h3>
              </div>
              <button
                type="button"
                className="modal-close-btn"
                onClick={() => setSeatingModalOpen(false)}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleConfirmSeat}>
              <div className="modal-body">
                {seatingError && (
                  <div className="modal-alert error">
                    {seatingError}
                  </div>
                )}

                <div className="seating-info-box">
                  <div className="info-row">
                    <span>Table Name:</span>
                    <strong>{tableToSeat.name}</strong>
                  </div>
                </div>

                <div className="form-group">
                  <label htmlFor="guestCount">Number of Guests</label>
                  <div className="guest-stepper">
                    {[1, 2, 3, 4, 5, 6, 8, 10].map((num) => (
                      <button
                        key={num}
                        type="button"
                        className={`stepper-pill ${guestCount === num ? 'active' : ''}`}
                        onClick={() => setGuestCount(num)}
                      >
                        {num}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="form-group">
                  <label htmlFor="orderNotes">Special Seating Notes (Optional)</label>
                  <input
                    id="orderNotes"
                    type="text"
                    placeholder="e.g. Birthday celebration, window preference, high chair..."
                    value={orderNotes}
                    onChange={(e) => setOrderNotes(e.target.value)}
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button
                  type="button"
                  className="btn-cancel"
                  onClick={() => setSeatingModalOpen(false)}
                  disabled={seatingLoading}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-confirm-seat"
                  disabled={seatingLoading}
                >
                  {seatingLoading ? 'Opening Table...' : 'Open Table & Start Order'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <BillingGroupModal
        isOpen={Boolean(groupSelectorTable)}
        table={tables.find((t) => t.id === groupSelectorTable?.id) || groupSelectorTable}
        loading={groupSelectorLoading}
        role="WAITER"
        onClose={() => setGroupSelectorTable(null)}
        onSelectGroup={(group) => {
          const latestTable = tables.find((t) => t.id === groupSelectorTable?.id) || groupSelectorTable;
          if (latestTable) {
            openOrResumeTableGroup(latestTable, group.id);
          }
        }}
      />

      <WaiterIncomingOrdersModal
        isOpen={incomingModalOpen}
        onClose={() => setIncomingModalOpen(false)}
        orders={incomingOrders}
        tables={tables}
        onRefreshOrders={fetchIncomingOrders}
        onOrderApproved={fetchTables}
      />
    </div>
  );
}
