import React, { useState, useEffect } from 'react';
import { api } from '../../services/api';
import { Button } from '../common/Button';
import { BellRing, Check, CheckCheck, Clock, User } from 'lucide-react';

function formatElapsed(createdAt) {
  const sec = Math.max(0, Math.floor((Date.now() - new Date(createdAt).getTime()) / 1000));
  if (sec < 60) return `${sec} second${sec === 1 ? '' : 's'} ago`;
  const min = Math.floor(sec / 60);
  return `${min} minute${min === 1 ? '' : 's'} ago`;
}

export function WaiterServiceCallsModal({ isOpen, calls = [], onClose, onRefresh }) {
  const [busyId, setBusyId] = useState(null);
  const [errorMsg, setErrorMsg] = useState('');
  const [, setTick] = useState(0);

  useEffect(() => {
    if (!isOpen) return;
    const t = setInterval(() => setTick((x) => x + 1), 1000);
    return () => clearInterval(t);
  }, [isOpen]);

  if (!isOpen) return null;

  const activeCalls = calls.filter((c) => c.status === 'PENDING' || c.status === 'ACKNOWLEDGED');
  const recentCalls = calls.filter((c) => c.status === 'RESOLVED' || c.status === 'EXPIRED').slice(0, 8);

  const handleAcknowledge = async (callId) => {
    setBusyId(callId);
    setErrorMsg('');
    try {
      await api.digitalMenu.acknowledgeServiceCall(callId);
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err.message || 'Could not acknowledge service call.');
      await onRefresh?.();
    } finally {
      setBusyId(null);
    }
  };

  const handleResolve = async (callId) => {
    setBusyId(callId);
    setErrorMsg('');
    try {
      await api.digitalMenu.resolveServiceCall(callId);
      await onRefresh?.();
    } catch (err) {
      setErrorMsg(err.message || 'Could not resolve service call.');
      await onRefresh?.();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.55)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px', zIndex: 1000 }}>
      <div onClick={(e) => e.stopPropagation()} style={{ background: '#FFFFFF', borderRadius: '16px', boxShadow: '0 20px 50px rgba(15, 23, 42, 0.25)', maxWidth: '580px', width: '95vw', maxHeight: '88vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '16px 20px', borderBottom: '1px solid var(--color-border)' }}>
          <div>
            <h3 style={{ margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
              <BellRing size={20} color="#DC2626" /> Service Calls ({activeCalls.length})
            </h3>
            <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>
              Live customer assistance requests from table QR codes.
            </p>
          </div>
          <button type="button" onClick={onClose} style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer', color: '#64748B' }}>✕</button>
        </div>

        <div style={{ padding: '16px 20px', overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {errorMsg && (
            <div style={{ padding: '10px', borderRadius: '8px', background: '#FEF2F2', color: '#B91C1C', fontSize: '0.86rem' }}>
              {errorMsg}
            </div>
          )}

          {activeCalls.length === 0 ? (
            <div style={{ textAlign: 'center', padding: '28px 12px', color: 'var(--color-text-muted)' }}>
              No active service calls right now.
            </div>
          ) : (
            activeCalls.map((call) => {
              const isPending = call.status === 'PENDING';
              const label = call.groupLabel ? call.groupLabel.toUpperCase() : `TABLE ${call.tableNumber}`;
              return (
                <div
                  key={call.id}
                  style={{
                    border: `1.5px solid ${isPending ? '#FCA5A5' : '#93C5FD'}`,
                    background: isPending ? '#FEF2F2' : '#EFF6FF',
                    borderRadius: '12px',
                    padding: '14px'
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', marginBottom: '8px' }}>
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '1.08rem', color: isPending ? '#991B1B' : '#1E3A8A' }}>
                          {label}
                        </strong>
                        <span
                          style={{
                            fontSize: '0.72rem',
                            fontWeight: 800,
                            padding: '2px 8px',
                            borderRadius: '999px',
                            background: isPending ? '#DC2626' : '#2563EB',
                            color: '#FFFFFF'
                          }}
                        >
                          {isPending ? 'CALLING WAITER' : 'ACKNOWLEDGED'}
                        </span>
                      </div>
                      {call.customerName && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '4px', fontSize: '0.9rem', fontWeight: 700, color: '#0F172A' }}>
                          <User size={14} /> Customer: {call.customerName}
                        </div>
                      )}
                      <div className="text-xs text-muted" style={{ display: 'flex', alignItems: 'center', gap: '4px', marginTop: '4px' }}>
                        <Clock size={12} /> Service requested {formatElapsed(call.createdAt)}
                      </div>
                      {call.status === 'ACKNOWLEDGED' && call.acknowledgedByName && (
                        <div className="text-xs" style={{ color: '#1D4ED8', fontWeight: 600, marginTop: '4px' }}>
                          Acknowledged by {call.acknowledgedByName}
                        </div>
                      )}
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: '8px', marginTop: '8px' }}>
                    {isPending && (
                      <Button variant="primary" size="sm" loading={busyId === call.id} onClick={() => handleAcknowledge(call.id)}>
                        <Check className="ui-icon" aria-hidden="true" /> Acknowledge
                      </Button>
                    )}
                    <Button variant="outline" size="sm" loading={busyId === call.id} onClick={() => handleResolve(call.id)}>
                      <CheckCheck className="ui-icon" aria-hidden="true" /> Mark Resolved
                    </Button>
                  </div>
                </div>
              );
            })
          )}

          {recentCalls.length > 0 && (
            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: '10px', marginTop: '4px' }}>
              <div className="text-xs text-muted" style={{ fontWeight: 700, marginBottom: '6px' }}>Recent Service Calls</div>
              {recentCalls.map((c) => (
                <div key={c.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', padding: '4px 0', color: '#475569' }}>
                  <span>{c.groupLabel || `Table ${c.tableNumber}`}{c.customerName ? ` · ${c.customerName}` : ''}</span>
                  <span><strong>{c.status}</strong></span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
