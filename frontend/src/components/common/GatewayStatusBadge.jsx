import React, { useState, useEffect } from 'react';
import { api } from '../../services/api';

/**
 * Displays local gateway & cloud synchronization status in Waiter and Cashier headers.
 * Only renders when the app is served from a Local POS Gateway.
 */
export function GatewayStatusBadge() {
  const isLocalGateway = typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true;
  const [diag, setDiag] = useState(null);
  const [reachable, setReachable] = useState(true);

  useEffect(() => {
    if (!isLocalGateway) return undefined;
    let active = true;
    const poll = async () => {
      try {
        const res = await api.gateway.getDiagnostics();
        if (!active) return;
        setDiag(res?.data || null);
        setReachable(true);
      } catch {
        if (!active) return;
        setReachable(false);
      }
    };
    poll();
    const id = setInterval(poll, 10000);
    return () => { active = false; clearInterval(id); };
  }, [isLocalGateway]);

  if (!isLocalGateway) return null;

  const pending = Number(diag?.pendingSyncOperations || 0);
  const status = !reachable
    ? { text: 'LOCAL GATEWAY UNAVAILABLE', bg: '#FEE2E2', color: '#991B1B', border: '#FCA5A5' }
    : pending > 0 && diag?.cloudConnectivity
      ? { text: `SYNCING (${pending})`, bg: '#DBEAFE', color: '#1E40AF', border: '#93C5FD' }
      : diag?.cloudConnectivity
        ? { text: 'ONLINE', bg: '#DCFCE7', color: '#166534', border: '#86EFAC' }
        : {
            text: `OFFLINE${pending > 0 ? ` (${pending} pending)` : ''}`,
            bg: '#FEF3C7',
            color: '#92400E',
            border: '#FCD34D'
          };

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
