import React, { useState, useEffect } from 'react';
import { api } from '../../services/api';
import { getPairedLocalGatewayUrl, isSameOriginGateway } from '../../services/gatewayRouter';

/**
 * Displays non-blocking local gateway & cloud synchronization status in Waiter and Cashier headers.
 * Renders automatically whenever running on the tablet gateway or paired to one over Wi-Fi.
 */
export function GatewayStatusBadge() {
  const hasGateway = isSameOriginGateway() || Boolean(getPairedLocalGatewayUrl());
  const [diag, setDiag] = useState(null);
  const [reachable, setReachable] = useState(true);

  useEffect(() => {
    if (!hasGateway) return undefined;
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
  }, [hasGateway]);

  if (!hasGateway) return null;

  const pending = Number(diag?.pendingSyncOperations || 0);
  const status = !reachable
    ? { text: 'Cloud Only', bg: '#E0F2FE', color: '#0369A1', border: '#7DD3FC' }
    : pending > 0 && diag?.cloudConnectivity
      ? { text: `Local POS • Syncing (${pending})`, bg: '#DBEAFE', color: '#1E40AF', border: '#93C5FD' }
      : diag?.cloudConnectivity
        ? { text: 'Online • Synced', bg: '#DCFCE7', color: '#166534', border: '#86EFAC' }
        : {
            text: `Offline Mode${pending > 0 ? ` • ${pending} Pending` : ''}`,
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
