import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, RotateCw } from 'lucide-react';
import { api } from '../../services/api';
import { useRealtime } from '../../context/RealtimeContext';

/**
 * Live Print Failure Alert Banner for Cashier & Waiter POS views.
 * Polls /api/v1/printers/alerts every 15s (paused when hidden or offline)
 * and provides 1-tap Retry Print without leaving the active order screen.
 */
export function PrintFailureBanner() {
  const { isConnected: isRealtimeConnected, subscribe: subscribeRealtime } = useRealtime();
  const [alerts, setAlerts] = useState([]);
  const [retryingId, setRetryingId] = useState(null);
  const [retryError, setRetryError] = useState(null);

  const loadAlerts = useCallback(async (reqOpts = {}) => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    try {
      const res = await api.printers.getAlerts(reqOpts);
      setAlerts(Array.isArray(res?.data) ? res.data : []);
      setRetryError(null);
    } catch {
      // Do not disturb POS workflow if background alert check fails
    }
  }, []);

  useEffect(() => {
    loadAlerts({ noRetry: true });
    const timer = !isRealtimeConnected
      ? setInterval(() => {
          if (typeof document !== 'undefined' && document.hidden) return;
          loadAlerts({ noRetry: true });
        }, 8000)
      : null;
    const unsubRealtime = subscribeRealtime(
      ['print_job.failed', 'print_job.completed', 'printer.status_changed', 'realtime.resync'],
      () => loadAlerts({ noRetry: true })
    );
    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        loadAlerts({ noRetry: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
    return () => {
      if (timer) clearInterval(timer);
      unsubRealtime();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, [loadAlerts, isRealtimeConnected, subscribeRealtime]);

  const handleRetryOne = async (jobId, status) => {
    let confirmUncertain = false;
    if (status === 'UNCERTAIN') {
      const ok = typeof window === 'undefined' || window.confirm(
        'Print delivery was uncertain and may have already printed. Retry anyway?'
      );
      if (!ok) return;
      confirmUncertain = true;
    }
    setRetryingId(jobId);
    setRetryError(null);
    try {
      await api.printers.retryJob(jobId, confirmUncertain ? { confirmUncertain: true } : {});
      setAlerts((prev) => prev.filter((a) => a.id !== jobId));
    } catch (err) {
      if (!confirmUncertain && err?.code === 'UNCERTAIN_CONFIRMATION_REQUIRED') {
        const ok = typeof window === 'undefined' || window.confirm(
          err.message || 'Print delivery was uncertain and may have already printed. Retry anyway?'
        );
        if (ok) {
          try {
            await api.printers.retryJob(jobId, { confirmUncertain: true });
            setAlerts((prev) => prev.filter((a) => a.id !== jobId));
            return;
          } catch (retryErr) {
            setRetryError(retryErr.message || 'Retry failed');
            await loadAlerts({ noRetry: true });
            return;
          }
        }
      }
      setRetryError(err.message || 'Retry failed');
      await loadAlerts({ noRetry: true });
    } finally {
      setRetryingId(null);
    }
  };

  const handleRetryAll = async () => {
    const hasUncertain = alerts.some((a) => a.status === 'UNCERTAIN');
    let confirmUncertain = false;
    if (hasUncertain) {
      const ok = typeof window === 'undefined' || window.confirm(
        'One or more print jobs had an uncertain delivery outcome and may have already printed. Retry all anyway?'
      );
      if (!ok) return;
      confirmUncertain = true;
    }
    setRetryingId('ALL');
    setRetryError(null);
    try {
      await Promise.all(
        alerts.map((a) =>
          api.printers.retryJob(a.id, (confirmUncertain || a.status === 'UNCERTAIN') ? { confirmUncertain: true } : {})
        )
      );
      setAlerts([]);
    } catch (err) {
      setRetryError(err.message || 'Retry failed');
      await loadAlerts({ noRetry: true });
    } finally {
      setRetryingId(null);
    }
  };

  if (alerts.length === 0) return null;

  const first = alerts[0];
  const refLabel = first.kot_number || first.invoice_number || first.parcel_order_number || first.job_type;
  const targetLabel = first.printer_name || 'Printer';
  const reasonLabel = first.last_error || first.status;

  return (
    <div
      role="alert"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        padding: '8px 14px',
        backgroundColor: '#fef2f2',
        borderBottom: '1px solid #fecaca',
        color: '#991b1b',
        fontSize: '0.84rem'
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
        <AlertTriangle size={16} aria-hidden="true" />
        <strong>
          {alerts.length === 1
            ? `Print ${first.status}: ${refLabel} (${targetLabel})`
            : `${alerts.length} Print Jobs Need Attention (Latest: ${refLabel})`}
        </strong>
        <span style={{ color: '#7f1d1d' }}>{reasonLabel}</span>
        {retryError && <span style={{ fontWeight: 600 }}>({retryError})</span>}
      </div>
      <div style={{ display: 'flex', gap: '8px' }}>
        <button
          type="button"
          className="ui-btn ui-btn--danger ui-btn--sm"
          disabled={retryingId !== null}
          onClick={() => handleRetryOne(first.id, first.status)}
        >
          <RotateCw size={13} aria-hidden="true" />
          <span>{retryingId === first.id ? 'Retrying...' : 'Retry Print'}</span>
        </button>
        {alerts.length > 1 && (
          <button
            type="button"
            className="ui-btn ui-btn--outline ui-btn--sm"
            disabled={retryingId !== null}
            onClick={handleRetryAll}
          >
            <span>{retryingId === 'ALL' ? 'Retrying...' : `Retry All (${alerts.length})`}</span>
          </button>
        )}
      </div>
    </div>
  );
}
