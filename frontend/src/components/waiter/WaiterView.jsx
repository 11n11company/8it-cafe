import React, { useState, useEffect, useCallback } from 'react';
import { useAuth } from '../../context/AuthContext';
import { useRealtime } from '../../context/RealtimeContext';
import { api } from '../../services/api';
import { TableGrid } from '../tables/TableGrid';
import { BillingGroupModal } from '../tables/BillingGroupModal';
import { TableOpsModal } from '../tables/TableOpsModal';
import { WaiterOrderScreen } from './WaiterOrderScreen';
import { WaiterIncomingOrdersModal } from './WaiterIncomingOrdersModal';
import { WaiterServiceCallsModal } from './WaiterServiceCallsModal';
import { useFullscreen } from '../../hooks/useFullscreen';
import { GatewayStatusBadge } from '../common/GatewayStatusBadge';
import { LiveClock } from '../common/LiveClock';
import { Maximize, Minimize, Bell, BellRing, Volume2, VolumeX } from 'lucide-react';
import {
  getSoundPreferences,
  setSoundPreferences,
  unlockNotificationAudio,
  markSoundEventSeen,
  playQrOrderSound,
  playServiceCallSound
} from '../../utils/notificationAudio';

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
  const [serviceCalls, setServiceCalls] = useState([]);
  const [serviceCallsModalOpen, setServiceCallsModalOpen] = useState(false);
  const [tableOpsOpen, setTableOpsOpen] = useState(false);
  const [tableOpsTab, setTableOpsTab] = useState('merge');
  const [soundPrefs, setSoundPrefs] = useState(() => getSoundPreferences());
  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [liveToast, setLiveToast] = useState(null);
  const initialOrdersSeededRef = React.useRef(false);
  const initialCallsSeededRef = React.useRef(false);

  // Seating Modal State
  const [seatingModalOpen, setSeatingModalOpen] = useState(false);
  const [tableToSeat, setTableToSeat] = useState(null);
  const [guestCount, setGuestCount] = useState(2);
  const [seatCustomerName, setSeatCustomerName] = useState('');
  const [orderNotes, setOrderNotes] = useState('');
  const [seatingLoading, setSeatingLoading] = useState(false);
  const [seatingError, setSeatingError] = useState(null);

  // Live IST Clock isolated in LiveClock component to prevent 1s WaiterView re-renders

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
      const rows = res?.data || [];
      if (!initialOrdersSeededRef.current) {
        for (const o of rows) {
          markSoundEventSeen(`order:${o.id}`);
        }
        initialOrdersSeededRef.current = true;
      } else {
        for (const o of rows) {
          if (o.status === 'PENDING_APPROVAL' && playQrOrderSound(o.id)) {
            const label = o.requestedGroupLabel || `Table ${o.tableNumber}`;
            setLiveToast({
              kind: 'order',
              title: `New QR Order · ${label}${o.customerName ? ` (${o.customerName})` : ''}`,
              ts: Date.now()
            });
          }
        }
      }
      setIncomingOrders(rows);
    } catch {
      // ignore transient errors
    }
  }, []);

  const fetchServiceCalls = useCallback(async () => {
    try {
      const res = await api.digitalMenu.listServiceCalls();
      const rows = res?.data || [];
      if (!initialCallsSeededRef.current) {
        for (const c of rows) {
          markSoundEventSeen(`call:${c.id}`);
        }
        initialCallsSeededRef.current = true;
      } else {
        for (const c of rows) {
          if (c.status === 'PENDING' && playServiceCallSound(c.id)) {
            const label = c.groupLabel || `Table ${c.tableNumber}`;
            setLiveToast({
              kind: 'call',
              title: `Call Waiter · ${label}${c.customerName ? ` (${c.customerName})` : ''}`,
              ts: Date.now()
            });
          }
        }
      }
      setServiceCalls(rows);
    } catch {
      // ignore transient errors
    }
  }, []);

  // Event-driven realtime sync with 3s adaptive fallback polling when WS is disconnected
  useEffect(() => {
    fetchTables();
    fetchIncomingOrders();
    fetchServiceCalls();
    const poller = !isRealtimeConnected
      ? setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          fetchTables({ noRetry: true });
          fetchIncomingOrders();
          fetchServiceCalls();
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
        'kot.created',
        'kot.cancelled',
        'sale.completed',
        'menu.availability_changed',
        'digital_order.created',
        'digital_order.updated',
        'service_call.created',
        'service_call.updated',
        'realtime.resync'
      ],
      (evt) => {
        if (evt.type === 'digital_order.created') {
          const p = evt.payload || {};
          const reqId = p.requestId || evt.aggregateId || evt.id;
          if (playQrOrderSound(reqId)) {
            const label = p.groupLabel || (p.tableNumber ? `Table ${p.tableNumber}` : 'Table');
            setLiveToast({
              kind: 'order',
              title: `New QR Order · ${label}${p.customerName ? ` (${p.customerName})` : ''}`,
              ts: Date.now()
            });
          }
          fetchIncomingOrders();
        } else if (evt.type === 'digital_order.updated' || evt.type === 'realtime.resync') {
          fetchIncomingOrders();
        }
        if (evt.type === 'service_call.created') {
          const p = evt.payload || {};
          const callId = p.id || evt.aggregateId || evt.id;
          if (playServiceCallSound(callId)) {
            const label = p.groupLabel || (p.tableNumber ? `Table ${p.tableNumber}` : 'Table');
            setLiveToast({
              kind: 'call',
              title: `Call Waiter · ${label}${p.customerName ? ` (${p.customerName})` : ''}`,
              ts: Date.now()
            });
          }
          fetchServiceCalls();
        } else if (evt.type === 'service_call.updated' || evt.type === 'realtime.resync') {
          fetchServiceCalls();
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
        fetchServiceCalls();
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
  }, [fetchTables, fetchIncomingOrders, fetchServiceCalls, isRealtimeConnected, subscribeRealtime]);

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

      let openError = null;
      if (!isOccupied) {
        try {
          await api.tables.open(table.id, {
            guestCount: 2,
            ...(billingGroupId ? { billingGroupId } : {})
          });
        } catch (err) {
          // Only ignore 409 conflict if concurrently opened on another device
          openError = err;
        }
      }
      const fresh = await api.tables.get(table.id, reqOpts);
      const freshTable = fresh?.data;
      if (!freshTable?.activeSession) {
        const msg = openError?.message || 'Unable to open a table session. Please try again.';
        throw new Error(msg);
      }
      setGroupSelectorTable(null);
      setActiveTable({
        ...freshTable,
        selectedBillingGroupId: freshTable.selectedBillingGroupId || billingGroupId || freshTable.activeSession.billingGroupId || null,
        selectedGroupLabel: freshTable.selectedGroupLabel || currentTarget?.displayLabel || freshTable.activeSession.groupLabel || null
      });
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
        customerName: seatCustomerName.trim() || null,
        notes: orderNotes
      });

      // Refresh table details and transition directly into ordering
      const freshTableRes = await api.tables.get(tableToSeat.id);
      setSeatingModalOpen(false);
      setSeatCustomerName('');
      setTableToSeat(null);
      setActiveTable(freshTableRes?.data || null);
      fetchTables();
    } catch (err) {
      setSeatingError(err.message || 'Failed to seat guests at table');
    } finally {
      setSeatingLoading(false);
    }
  };

  const pendingServiceCallsCount = serviceCalls.filter((c) => c.status === 'PENDING').length;

  // If ordering screen is active for a table, render WaiterOrderScreen
  if (activeTable) {
    return (
      <>
        {pendingServiceCallsCount > 0 && (
          <div
            onClick={() => { fetchServiceCalls(); setServiceCallsModalOpen(true); }}
            role="button"
            tabIndex={0}
            style={{
              background: '#DC2626',
              color: '#FFFFFF',
              padding: '8px 16px',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              cursor: 'pointer',
              fontWeight: 700,
              fontSize: '0.88rem'
            }}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <BellRing size={16} />
              {pendingServiceCallsCount} Waiter Service {pendingServiceCallsCount === 1 ? 'Call' : 'Calls'} Pending — Tap to View
            </span>
            <span style={{ textDecoration: 'underline' }}>Open Service Calls</span>
          </div>
        )}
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
        <WaiterServiceCallsModal
          isOpen={serviceCallsModalOpen}
          calls={serviceCalls}
          onClose={() => setServiceCallsModalOpen(false)}
          onRefresh={fetchServiceCalls}
        />
      </>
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
          <span className="live-clock"><LiveClock suffix=" (IST)" /></span>
        </div>

        <div className="header-user-wrap">
          <GatewayStatusBadge />
          <button
            type="button"
            data-testid="waiter-sound-toggle"
            title={soundPrefs.muted ? 'Unmute notification sounds' : 'Enable / Mute notification sounds'}
            onClick={async () => {
              const unlocked = await unlockNotificationAudio();
              setAudioUnlocked(unlocked);
              const nextMuted = audioUnlocked ? !soundPrefs.muted : false;
              setSoundPreferences({ enabled: true, muted: nextMuted });
              setSoundPrefs({ enabled: true, muted: nextMuted });
              if (!nextMuted) {
                playQrOrderSound();
              }
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '5px',
              padding: '7px 11px',
              borderRadius: '10px',
              border: '1px solid var(--color-border-strong)',
              background: soundPrefs.muted ? '#F1F5F9' : '#ECFDF5',
              color: soundPrefs.muted ? '#64748B' : '#065F46',
              fontWeight: 700,
              fontSize: '0.8rem',
              cursor: 'pointer'
            }}
          >
            {soundPrefs.muted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            <span>{soundPrefs.muted ? 'Muted' : audioUnlocked ? 'Sound On' : 'Enable Sound'}</span>
          </button>
          <button
            type="button"
            onClick={() => { setServiceCallsModalOpen(true); fetchServiceCalls(); }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '8px 14px',
              borderRadius: '10px',
              border: pendingServiceCallsCount > 0 ? '1px solid #FCA5A5' : '1px solid var(--color-border-strong)',
              background: pendingServiceCallsCount > 0 ? '#FEF2F2' : '#FFFFFF',
              color: pendingServiceCallsCount > 0 ? '#991B1B' : '#0A3D29',
              fontWeight: 700,
              fontSize: '0.85rem',
              cursor: 'pointer'
            }}
          >
            <BellRing size={16} aria-hidden="true" />
            <span>Service Calls</span>
            {pendingServiceCallsCount > 0 && (
              <span style={{ background: '#DC2626', color: '#FFFFFF', borderRadius: '999px', padding: '1px 7px', fontSize: '0.75rem', fontWeight: 800 }}>
                {pendingServiceCallsCount}
              </span>
            )}
          </button>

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
            onClick={() => {
              setTableOpsTab('merge');
              setTableOpsOpen(true);
            }}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '7px 12px',
              borderRadius: '8px',
              border: '1px solid var(--color-border-strong)',
              background: '#FFFFFF',
              color: '#0A3D29',
              fontWeight: 700,
              fontSize: '0.82rem',
              cursor: 'pointer'
            }}
          >
            <span>Merge / Transfer</span>
          </button>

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

      {liveToast && (
        <div
          data-testid="waiter-live-notification"
          onClick={() => {
            if (liveToast.kind === 'call') {
              fetchServiceCalls();
              setServiceCallsModalOpen(true);
            } else {
              fetchIncomingOrders();
              setIncomingModalOpen(true);
            }
            setLiveToast(null);
          }}
          role="button"
          tabIndex={0}
          style={{
            background: liveToast.kind === 'call' ? '#DC2626' : '#0A3D29',
            color: '#FFFFFF',
            padding: '10px 18px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            cursor: 'pointer',
            fontWeight: 700,
            fontSize: '0.9rem'
          }}
        >
          <span>{liveToast.title} — Tap to Open</span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setLiveToast(null);
            }}
            style={{ background: 'transparent', border: 'none', color: '#FFFFFF', fontWeight: 700, cursor: 'pointer' }}
            aria-label="Dismiss notification"
          >
            ✕
          </button>
        </div>
      )}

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
                  <label htmlFor="seatCustomerName">Customer Name (Optional)</label>
                  <input
                    id="seatCustomerName"
                    type="text"
                    placeholder="Enter customer name (optional)"
                    value={seatCustomerName}
                    onChange={(e) => setSeatCustomerName(e.target.value)}
                  />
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

      <WaiterServiceCallsModal
        isOpen={serviceCallsModalOpen}
        calls={serviceCalls}
        onClose={() => setServiceCallsModalOpen(false)}
        onRefresh={fetchServiceCalls}
      />

      <TableOpsModal
        isOpen={tableOpsOpen}
        onClose={() => setTableOpsOpen(false)}
        initialTab={tableOpsTab}
        role="WAITER"
        tables={tables}
        onSuccess={async () => {
          await fetchTables();
        }}
      />
    </div>
  );
}
