import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { getPairedLocalGatewayUrl, isSameOriginGateway } from '../../services/gatewayRouter';
import { useRealtime, useRealtimeEvents } from '../../context/RealtimeContext';

/**
 * Displays non-blocking local gateway & cloud synchronization status in Waiter and Cashier headers.
 * Renders automatically whenever running on the tablet gateway or paired to one over Wi-Fi.
 */
export function GatewayStatusBadge() {
  const hasGateway = isSameOriginGateway() || Boolean(getPairedLocalGatewayUrl());
  const { isConnected: isRealtimeConnected } = useRealtime();
  const [diag, setDiag] = useState(null);
  const [reachable, setReachable] = useState(true);

  const poll = useCallback(async () => {
    if (!hasGateway) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    try {
      const res = await api.gateway.getDiagnostics();
      setDiag(res?.data || null);
      setReachable(true);
    } catch {
      setReachable(false);
    }
  }, [hasGateway]);

  useRealtimeEvents(
    ['realtime.resync', 'config.updated', 'sale.completed', 'kot.created'],
    poll
  );

  useEffect(() => {
    if (!hasGateway) return undefined;
    poll();
    // Event-driven when WS is healthy; 10s fallback polling only when disconnected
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

  if (!hasGateway) return null;

  const pending = Number(diag?.pendingSyncOperations || 0);
  const mode = String(diag?.authorityMode || '');
  const status = !reachable
    ? { text: 'Online • Cloud Direct', bg: '#E0F2FE', color: '#0369A1', border: '#7DD3FC' }
    : mode === 'RECOVERY_REQUIRED'
      ? { text: `Recovery Required${pending > 0 ? ` • ${pending} Pending` : ''}`, bg: '#FEE2E2', color: '#991B1B', border: '#FCA5A5' }
      : mode === 'LOCAL_FAILOVER' || !diag?.cloudConnectivity
        ? {
            text: `Offline • Local Backup${pending > 0 ? ` (${pending} Pending)` : ''}`,
            bg: '#FEF3C7',
            color: '#92400E',
            border: '#FCD34D'
          }
        : pending > 0
          ? { text: `Synchronizing (${pending})`, bg: '#DBEAFE', color: '#1E40AF', border: '#93C5FD' }
          : mode === 'CLOUD_PRIMARY'
            ? { text: 'Online • Cloud Primary', bg: '#DCFCE7', color: '#166534', border: '#86EFAC' }
            : { text: 'Online • Synced', bg: '#DCFCE7', color: '#166534', border: '#86EFAC' };

  return (
    <div
      data-testid="gateway-status-badge"
      title={`Local DB: ${diag?.localDatabaseAvailable ? 'OK' : 'Checking'} | Last Sync: ${diag?.lastSuccessfulSyncAt || 'Pending'}`}
      style={{
        fontSize: '11px',
        fontWeight: 700,
        padding: '4px 10px',
        borderRadius: '999px',
        background: status.bg,
        color: status.color,
        border: `1px solid ${status.border}`,
        whiteSpace: 'nowrap'
      }}
    >
      {status.text}
    </div>
  );
}
