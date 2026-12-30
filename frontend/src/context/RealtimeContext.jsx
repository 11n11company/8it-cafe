import React, { createContext, useContext, useEffect, useState } from 'react';
import { useAuth } from './AuthContext';
import { realtimeClient } from '../services/realtime';

const RealtimeContext = createContext({
  status: 'disconnected',
  isConnected: false,
  subscribe: () => () => {}
});

export function RealtimeProvider({ children }) {
  const { isAuthenticated, user, company } = useAuth();
  const [status, setStatus] = useState(realtimeClient.status);

  useEffect(() => {
    const unsub = realtimeClient.onStatusChange(setStatus);
    const unsubCmd = realtimeClient.subscribe(['admin.command.updated'], (evt) => {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('8it:command-updated', { detail: evt?.payload || evt || {} }));
      }
    });
    return () => {
      unsub();
      unsubCmd();
    };
  }, []);

  useEffect(() => {
    if (!isAuthenticated || !user?.id || !company?.id) {
      realtimeClient.disconnect();
      return;
    }

    const roleCode =
      (user.role && typeof user.role === 'object' ? user.role.code || user.role.name : user.role) || '';

    realtimeClient.connect({
      companyId: company.id,
      userId: user.id,
      roleCode
    });
  }, [isAuthenticated, user?.id, company?.id, user?.role]);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const onVisibilityChange = () => {
      realtimeClient.handleVisibilityChange(document.hidden);
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const value = {
    status,
    isConnected: status === 'connected',
    subscribe: (eventTypes, handler) => realtimeClient.subscribe(eventTypes, handler),
    subscribeCustomerOrder: (tableSessionId, handler) =>
      realtimeClient.subscribeCustomerOrder(tableSessionId, handler)
  };

  return <RealtimeContext.Provider value={value}>{children}</RealtimeContext.Provider>;
}

export function useRealtime() {
  return useContext(RealtimeContext);
}

/**
 * Convenience hook to subscribe to specific realtime event types without duplicating listeners.
 */
export function useRealtimeEvents(eventTypes, handler) {
  const { subscribe } = useRealtime();
  useEffect(() => {
    if (!handler) return undefined;
    return subscribe(eventTypes, handler);
  }, [subscribe, handler, Array.isArray(eventTypes) ? eventTypes.join(',') : eventTypes]);
}
