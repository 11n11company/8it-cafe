import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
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
 * Displays exact authority/connectivity state and provides one-click
 * Switch to Local Mode / Switch Back to Online Mode controls.
 */
export function GatewayStatusBadge() {
  const hasGateway = isSameOriginGateway() || Boolean(getPairedLocalGatewayUrl());
  const { isConnected: isRealtimeConnected } = useRealtime();
  const [diag, setDiag] = useState(null);
  const [reachable, setReachable] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [switching, setSwitching] = useState(false);
  const [switchMsg, setSwitchMsg] = useState('');
  const [waitSec, setWaitSec] = useState(0);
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

  useEffect(() => {
    if (waitSec <= 0) return undefined;
    const t = setTimeout(() => setWaitSec((s) => Math.max(0, s - 1)), 1000);
    return () => clearTimeout(t);
  }, [waitSec]);

  if (!hasGateway) return null;

  const pending = Number(diag?.pendingSyncOperations || 0);
  const mode = String(diag?.authorityMode || '');
  const cloudOk = browserOnline && Boolean(diag ? diag.cloudConnectivity : true);
  const isLocalActive = mode === 'LOCAL_FAILOVER' || mode === 'HYBRID_ACTIVE';

  const status = !reachable
    ? { text: browserOnline ? 'Online · Synced' : 'Internet Lost', bg: '#E0F2FE', color: '#0369A1', border: '#7DD3FC' }
    : mode === 'RECOVERY_REQUIRED'
      ? { text: `Recovery Required${pending > 0 ? ` (${pending})` : ''}`, bg: '#FEE2E2', color: '#991B1B', border: '#FCA5A5' }
      : waitSec > 0 && !cloudOk && mode === 'CLOUD_PRIMARY'
        ? { text: `Preparing Local Mode (${waitSec}s)`, bg: '#FEF3C7', color: '#92400E', border: '#FCD34D' }
        : isLocalActive
          ? { text: `Offline · Local Mode${pending > 0 ? ` (${pending})` : ''}`, bg: '#FEF3C7', color: '#92400E', border: '#FCD34D' }
          : pending > 0
            ? { text: `Synchronizing (${pending})`, bg: '#DBEAFE', color: '#1E40AF', border: '#93C5FD' }
            : !cloudOk
              ? { text: 'Internet Lost', bg: '#FEF3C7', color: '#92400E', border: '#FCD34D' }
              : { text: 'Online · Synced', bg: '#DCFCE7', color: '#166534', border: '#86EFAC' };

  const handleSwitchLocal = async () => {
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
    setSwitching(true);
    setSwitchMsg('');
    try {
      const res = await api.gateway.restoreOnline();
      setSwitchMsg(
        res?.data?.authorityMode === 'CLOUD_PRIMARY'
          ? 'Restored Online · Synced mode.'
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
        type="button"
        data-testid="gateway-status-badge"
        onClick={() => setMenuOpen((o) => !o)}
        title={`Authority: ${mode || 'CLOUD_PRIMARY'} | Last Sync: ${diag?.lastSuccessfulSyncAt || 'Pending'}`}
        style={{
          fontSize: '11px',
          fontWeight: 700,
          padding: '4px 10px',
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

      {menuOpen && (
        <div
          data-testid="gateway-mode-popover"
          style={{
            position: 'absolute',
            right: 0,
            top: 'calc(100% + 6px)',
            zIndex: 9999,
            width: '260px',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderRadius: '10px',
            boxShadow: '0 10px 25px rgba(0,0,0,0.14)',
            padding: '12px',
            fontSize: '12px',
            color: '#1e293b'
          }}
        >
          <div style={{ fontWeight: 700, marginBottom: '6px' }}>Connection & Authority Mode</div>
          <div style={{ marginBottom: '4px' }}>State: <strong>{status.text}</strong></div>
          <div style={{ marginBottom: '4px' }}>Authority: <code>{mode || 'CLOUD_PRIMARY'}</code></div>
          <div style={{ marginBottom: '8px' }}>Pending Sync: <strong>{pending}</strong></div>

          {!isLocalActive && (
            <button
              type="button"
              disabled={switching || !reachable}
              onClick={handleSwitchLocal}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: '6px',
                border: 'none',
                background: '#b45309',
                color: '#fff',
                fontWeight: 700,
                cursor: switching || !reachable ? 'not-allowed' : 'pointer',
                marginBottom: '6px'
              }}
            >
              {switching ? 'Switching...' : 'Switch to Local Mode'}
            </button>
          )}

          {isLocalActive && (
            <button
              type="button"
              disabled={switching}
              onClick={handleSwitchOnline}
              style={{
                width: '100%',
                padding: '7px 10px',
                borderRadius: '6px',
                border: 'none',
                background: '#15803d',
                color: '#fff',
                fontWeight: 700,
                cursor: switching ? 'not-allowed' : 'pointer',
                marginBottom: '6px'
              }}
            >
              {switching ? 'Synchronizing...' : 'Switch Back to Online Mode'}
            </button>
          )}

          {switchMsg && (
            <div style={{ fontSize: '11px', color: '#475569', marginTop: '4px' }}>{switchMsg}</div>
          )}
        </div>
      )}
    </div>
  );
}
