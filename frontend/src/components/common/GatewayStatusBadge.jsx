import React, { useState, useEffect, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import {
  emitGatewayStatus,
  getPairedLocalGatewayUrl,
  getVerifiedGatewayConfig,
  isSameOriginGateway,
  setVerifiedGatewayConfig
} from '../../services/gatewayRouter';
import { useRealtime, useRealtimeEvents } from '../../context/RealtimeContext';

/**
 * Clickable local gateway & cloud synchronization status pill.
 * Displays exact authority/connectivity state across Cashier & Waiter interfaces.
 * Only authorized roles (ADMIN, STORE_MANAGER, CASHIER) may switch authority modes;
 * waiters see live status and local-gateway connection guidance during outages.
 */
export function GatewayStatusBadge() {
  const { hasRole } = useAuth();
  const canSwitchMode = hasRole('ADMIN', 'STORE_MANAGER', 'CASHIER');
  const hasGateway = isSameOriginGateway() || Boolean(getPairedLocalGatewayUrl());
  const { isConnected: isRealtimeConnected } = useRealtime();
  const [diag, setDiag] = useState(null);
  const [reachable, setReachable] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchMsg, setSwitchMsg] = useState('');
  const [waitSec, setWaitSec] = useState(0);
  const [popoverPos, setPopoverPos] = useState({ top: 52, right: 16 });
  const triggerRef = useRef(null);
  const popoverRef = useRef(null);
  const [browserOnline, setBrowserOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );

  const syncRouterAuthority = useCallback((authorityMode, cloudOk) => {
    if (!authorityMode) return;
    const verified = getVerifiedGatewayConfig();
    if (verified && !verified.sameOrigin && verified.authorityMode !== authorityMode) {
      setVerifiedGatewayConfig({ ...verified, authorityMode });
    }
    emitGatewayStatus({
      authorityMode,
      cloudReachable: cloudOk,
      activeRoute: ['LOCAL_FAILOVER', 'HYBRID_ACTIVE'].includes(authorityMode) ? 'local_gateway' : 'cloud'
    });
  }, []);

  const poll = useCallback(async () => {
    if (!hasGateway) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    try {
      const res = await api.gateway.getDiagnostics();
      const d = res?.data || null;
      setDiag(d);
      setReachable(true);
      if (d?.authorityMode) {
        syncRouterAuthority(d.authorityMode, Boolean(d.cloudConnectivity));
      }
      if (Number(d?.remainingLeaseWaitSeconds || 0) > 0 && d?.authorityMode === 'CLOUD_PRIMARY' && !d?.cloudConnectivity) {
        setWaitSec(Number(d.remainingLeaseWaitSeconds));
      } else {
        setWaitSec(0);
      }
    } catch {
      setReachable(false);
    }
  }, [hasGateway, syncRouterAuthority]);

  useRealtimeEvents(
    ['realtime.resync', 'config.updated', 'sale.completed', 'kot.created', 'authority.changed'],
    poll
  );

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onOffline = () => {
      setBrowserOnline(false);
      emitGatewayStatus({ cloudReachable: false });
      poll();
    };
    const onOnline = () => {
      setBrowserOnline(true);
      emitGatewayStatus({ cloudReachable: true });
      poll();
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [poll]);

  useEffect(() => {
    if (!hasGateway) return undefined;
    poll();
    const id = !isRealtimeConnected ? setInterval(poll, 10000) : null;
    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) poll();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => {
      if (id) clearInterval(id);
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
    };
  }, [hasGateway, isRealtimeConnected, poll]);

  const prevWaitSecRef = useRef(0);
  useEffect(() => {
    const prev = prevWaitSecRef.current;
    prevWaitSecRef.current = waitSec;
    if (waitSec > 0) {
      const t = setTimeout(() => setWaitSec((s) => Math.max(0, s - 1)), 1000);
      return () => clearTimeout(t);
    }
    if (prev > 0 && waitSec === 0) {
      poll();
    }
    return undefined;
  }, [waitSec, poll]);

  useEffect(() => {
    if (!menuOpen || typeof window === 'undefined') return undefined;
    const updatePos = () => {
      if (!triggerRef.current) return;
      const r = triggerRef.current.getBoundingClientRect();
      setPopoverPos({
        top: Math.max(8, Math.round(r.bottom + 8)),
        right: Math.max(8, Math.round(window.innerWidth - r.right))
      });
    };
    const onDocDown = (e) => {
      const inTrig = triggerRef.current && triggerRef.current.contains(e.target);
      const inPop = popoverRef.current && popoverRef.current.contains(e.target);
      if (!inTrig && !inPop) setMenuOpen(false);
    };
    updatePos();
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('resize', updatePos);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('resize', updatePos);
    };
  }, [menuOpen]);

  const pending = Number(diag?.pendingSyncOperations || 0);
  const mode = String(diag?.authorityMode || (hasGateway ? '' : 'CLOUD_PRIMARY'));
  const cloudOk = browserOnline && Boolean(diag ? diag.cloudConnectivity : true);
  const isLocalActive = mode === 'LOCAL_FAILOVER' || mode === 'HYBRID_ACTIVE';

  const status = !hasGateway
    ? (!browserOnline
        ? { text: 'Internet Disconnected', bg: '#FFF4E0', color: '#92400E', border: '#F3D9A6' }
        : { text: 'Online · Cloud Primary', bg: '#E5F3E9', color: '#125C32', border: '#B8DEC4' })
    : !reachable
      ? (!browserOnline
          ? { text: 'Internet Disconnected', bg: '#FFF4E0', color: '#92400E', border: '#F3D9A6' }
          : { text: 'Online · Cloud Primary', bg: '#E5F3E9', color: '#125C32', border: '#B8DEC4' })
      : mode === 'RECOVERY_REQUIRED'
        ? { text: `Recovery Required${pending > 0 ? ` (${pending})` : ''}`, bg: '#FDECEC', color: '#DC2626', border: '#F5C2C2' }
        : waitSec > 0 && !cloudOk && mode === 'CLOUD_PRIMARY'
          ? { text: `Switching to Local (${waitSec}s)`, bg: '#FFF4E0', color: '#92400E', border: '#F3D9A6' }
          : isLocalActive
            ? {
                text: cloudOk
                  ? `Local Mode · Online Available${pending > 0 ? ` (${pending})` : ''}`
                  : `Local Mode${pending > 0 ? ` (${pending})` : ''}`,
                bg: '#E5F3E9',
                color: '#1D342E',
                border: '#2C4C3F'
              }
            : pending > 0
              ? { text: `Synchronizing (${pending})`, bg: '#E5F3E9', color: '#2C4C3F', border: '#B8DEC4' }
              : !cloudOk
                ? { text: 'Internet Disconnected', bg: '#FFF4E0', color: '#92400E', border: '#F3D9A6' }
                : { text: 'Online', bg: '#E5F3E9', color: '#125C32', border: '#B8DEC4' };

  const handleSwitchLocal = async () => {
    if (!canSwitchMode) return;
    setSwitching(true);
    setSwitchMsg('');
    try {
      const res = await api.gateway.failoverLocal();
      if (res?.data?.activated) {
        syncRouterAuthority('LOCAL_FAILOVER', false);
        setSwitchMsg('Offline · Local Mode activated.');
        await poll();
      }
    } catch (err) {
      const m = String(err?.message || '').match(/Wait\s+(\d+)s/i);
      const rem = Number(err?.data?.remainingWaitSeconds || err?.remainingWaitSeconds || (m ? m[1] : 0));
      if (rem > 0) setWaitSec(rem);
      setSwitchMsg(err?.message || 'Unable to switch to Local Mode yet.');
    } finally {
      setSwitching(false);
    }
  };

  const handleSwitchOnline = async () => {
    if (!canSwitchMode) return;
    setSwitching(true);
    setSwitchMsg('');
    try {
      const res = await api.gateway.restoreOnline();
      setSwitchMsg(
        res?.data?.authorityMode === 'CLOUD_PRIMARY'
          ? 'Restored Online · Cloud Primary mode.'
          : `Synchronizing (${res?.data?.pendingOutboxCount ?? 0} pending)...`
      );
      await poll();
    } catch (err) {
      setSwitchMsg(err?.message || 'Unable to restore Online Mode yet.');
    } finally {
      setSwitching(false);
    }
  };

  return (
    <div style={{ position: 'relative', display: 'inline-block' }}>
      <button
        ref={triggerRef}
        type="button"
        data-testid="gateway-status-badge"
        onClick={() => setMenuOpen((o) => !o)}
        title={`Authority: ${mode || 'CLOUD_PRIMARY'} | Last Sync: ${diag?.lastSuccessfulSyncAt || 'Live'}`}
        style={{
          fontFamily: "var(--font-ui, 'Manrope', sans-serif)",
          fontSize: '11.5px',
          fontWeight: 700,
          padding: '5px 11px',
          borderRadius: '999px',
          background: status.bg,
          color: status.color,
          border: `1px solid ${status.border}`,
          whiteSpace: 'nowrap',
          cursor: 'pointer'
        }}
      >
        {status.text}
      </button>

      {menuOpen && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          data-testid="gateway-mode-popover"
          style={{
            position: 'fixed',
            right: `${popoverPos.right}px`,
            top: `${popoverPos.top}px`,
            zIndex: 9996,
            width: '280px',
            maxWidth: 'calc(100vw - 16px)',
            background: '#FFFFFF',
            border: '1px solid #E6EAE4',
            borderRadius: '12px',
            boxShadow: '0 12px 32px rgba(17, 29, 24, 0.14)',
            padding: '14px',
            fontFamily: "var(--font-body, 'Inter', sans-serif)",
            fontSize: '12.5px',
            color: '#111D18'
          }}
        >
          <div style={{ fontFamily: "var(--font-ui, 'Manrope', sans-serif)", fontWeight: 700, marginBottom: '8px', color: '#111D18' }}>
            Connection &amp; Authority Mode
          </div>
          <div style={{ marginBottom: '4px', color: '#5A6B62' }}>State: <strong style={{ color: '#111D18' }}>{status.text}</strong></div>
          <div style={{ marginBottom: '4px', color: '#5A6B62' }}>Authority: <code style={{ color: '#125C32', fontWeight: 700 }}>{mode || 'CLOUD_PRIMARY'}</code></div>
          {hasGateway && (
            <div style={{ marginBottom: '10px', color: '#5A6B62' }}>Pending Sync: <strong style={{ color: '#111D18' }}>{pending}</strong></div>
          )}

          {waitSec > 0 && !isLocalActive && (
            <div style={{ padding: '8px 10px', borderRadius: '8px', background: '#FFF4E0', color: '#92400E', fontSize: '11.5px', fontWeight: 600, marginBottom: '8px' }}>
              Safety lease countdown: {waitSec}s remaining before local takeover.
            </div>
          )}

          {canSwitchMode && hasGateway && !isLocalActive && (
            <button
              type="button"
              disabled={switching || !reachable}
              onClick={handleSwitchLocal}
              style={{
                width: '100%',
                minHeight: '38px',
                padding: '8px 12px',
                borderRadius: '8px',
                border: 'none',
                background: '#92400E',
                color: '#FFFFFF',
                fontWeight: 700,
                cursor: switching || !reachable ? 'not-allowed' : 'pointer',
                marginBottom: '6px'
              }}
            >
              {switching ? 'Preparing Local Mode...' : 'Switch to Local Mode'}
            </button>
          )}

          {canSwitchMode && hasGateway && isLocalActive && (
            <button
              type="button"
              disabled={switching}
              onClick={handleSwitchOnline}
              style={{
                width: '100%',
                minHeight: '38px',
                padding: '8px 12px',
                borderRadius: '8px',
                border: 'none',
                background: '#125C32',
                color: '#FFFFFF',
                fontWeight: 700,
                cursor: switching ? 'not-allowed' : 'pointer',
                marginBottom: '6px'
              }}
            >
              {switching ? 'Synchronizing...' : 'Switch Back to Online Mode'}
            </button>
          )}

          {!canSwitchMode && (!cloudOk || isLocalActive) && (
            <div
              data-testid="waiter-offline-guidance"
              style={{
                padding: '8px 10px',
                borderRadius: '8px',
                background: '#F7F6F4',
                border: '1px solid #E6EAE4',
                color: '#5A6B62',
                fontSize: '11.5px',
                lineHeight: 1.45
              }}
            >
              <strong style={{ color: '#111D18', display: 'block', marginBottom: '2px' }}>Local Gateway Guidance</strong>
              Connect to the restaurant Wi-Fi and open the cashier tablet&apos;s local POS link if internet is unavailable. Only Cashier/Admin may change outlet authority.
            </div>
          )}

          {switchMsg && (
            <div style={{ fontSize: '11.5px', color: '#5A6B62', marginTop: '6px' }}>{switchMsg}</div>
          )}
        </div>,
        document.body
      )}
    </div>
  );
}
