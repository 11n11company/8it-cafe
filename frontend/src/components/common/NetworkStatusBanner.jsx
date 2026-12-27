import React, { useEffect, useState } from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import { getGatewayRouterState } from '../../services/gatewayRouter';

/**
 * Global non-blocking connectivity banner.
 * Listens to browser online/offline events and api.js retry telemetry.
 * Suppresses alarming "Connection lost" errors when the Local Android Gateway is actively serving POS requests.
 */
export function NetworkStatusBanner() {
  const [status, setStatus] = useState(() =>
    typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'online'
  );
  const [localGatewayActive, setLocalGatewayActive] = useState(() => {
    const st = getGatewayRouterState();
    return st.sameOrigin || (st.localGatewayReachable && st.activeRoute === 'local_gateway');
  });

  useEffect(() => {
    const onBrowserOffline = () => setStatus('offline');
    const onBrowserOnline = () => setStatus('online');
    const onApiStatus = (ev) => {
      const next = ev?.detail?.status;
      if (next === 'offline' || next === 'retrying' || next === 'online') {
        setStatus(next);
      }
    };
    const onGatewayStatus = (ev) => {
      const d = ev?.detail || {};
      setLocalGatewayActive(Boolean(d.sameOrigin || (d.localGatewayReachable && d.activeRoute === 'local_gateway')));
    };

    window.addEventListener('offline', onBrowserOffline);
    window.addEventListener('online', onBrowserOnline);
    window.addEventListener('cafe_network_status', onApiStatus);
    window.addEventListener('cafe_gateway_status', onGatewayStatus);

    return () => {
      window.removeEventListener('offline', onBrowserOffline);
      window.removeEventListener('online', onBrowserOnline);
      window.removeEventListener('cafe_network_status', onApiStatus);
      window.removeEventListener('cafe_gateway_status', onGatewayStatus);
    };
  }, []);

  if (status === 'online' || localGatewayActive) return null;

  const isOffline = status === 'offline';

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        padding: '8px 14px',
        fontSize: '0.84rem',
        fontWeight: 600,
        backgroundColor: isOffline ? '#991b1b' : '#92400e',
        color: '#ffffff',
        zIndex: 1000
      }}
    >
      {isOffline ? <WifiOff size={15} aria-hidden="true" /> : <RefreshCw size={15} aria-hidden="true" />}
      <span>
        {isOffline
          ? 'Connection lost — check Wi-Fi or 4G failover router.'
          : 'Connection unstable — retrying request automatically...'}
      </span>
    </div>
  );
}
