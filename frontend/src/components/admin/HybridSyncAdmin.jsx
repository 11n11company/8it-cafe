import React, { useState, useEffect, useCallback } from 'react';
import { api } from '../../services/api';
import { RefreshCw, AlertTriangle, CheckCircle2, CloudOff } from 'lucide-react';

/**
 * Admin Hybrid POS Synchronization & Reconciliation Dashboard.
 * Displays outlet gateway status, pending domain counts, conflicts, config version,
 * backup status, and safe refresh controls (never permits deleting genuine financial records).
 */
export function HybridSyncAdmin() {
  const [outlets, setOutlets] = useState([]);
  const [selectedOutletId, setSelectedOutletId] = useState('');
  const [recon, setRecon] = useState(null);
  const [diag, setDiag] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const loadData = useCallback(async (outletIdOverride = null) => {
    setLoading(true);
    setError(null);
    try {
      const outletsRes = await api.hybrid.listOutlets();
      const list = outletsRes?.data || [];
      setOutlets(list);
      const targetId = outletIdOverride || selectedOutletId || list[0]?.id || '';
      if (targetId && targetId !== selectedOutletId) setSelectedOutletId(targetId);

      if (targetId) {
        const recRes = await api.hybrid.getReconciliation(targetId);
        setRecon(recRes?.data || null);
      }

      if (typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true) {
        const dRes = await api.gateway.getDiagnostics().catch(() => null);
        setDiag(dRes?.data || null);
      }
    } catch (err) {
      setError(err.message || 'Failed to load Hybrid POS synchronization status');
    } finally {
      setLoading(false);
    }
  }, [selectedOutletId]);

  useEffect(() => {
    loadData();
  }, []);

  const isOfflineDelayed = recon?.authorityMode === 'HYBRID_ACTIVE' && diag && !diag.cloudConnectivity;

  return (
    <div style={{ padding: '20px', maxWidth: '1100px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
        <div>
          <h2 className="saas-page-title">Hybrid POS Synchronization</h2>
          <p className="text-sm text-muted">
            Monitor local gateway authority, pending outbox queues, receipt attachments, conflicts, and reconciliation.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          {outlets.length > 0 && (
            <select
              value={selectedOutletId}
              onChange={(e) => { setSelectedOutletId(e.target.value); loadData(e.target.value); }}
              style={{ padding: '8px 12px', borderRadius: '8px', border: '1px solid #D1D5DB', fontSize: '0.875rem' }}
            >
              {outlets.map((o) => (
                <option key={o.id} value={o.id}>{o.name} ({o.code})</option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={() => loadData()}
            disabled={loading}
            style={{
              display: 'inline-flex', alignItems: 'center', gap: '6px',
              padding: '8px 14px', borderRadius: '8px', border: '1px solid #174D38',
              background: '#174D38', color: '#fff', fontWeight: 600, cursor: 'pointer'
            }}
          >
            <RefreshCw size={15} />
            <span>{loading ? 'Refreshing...' : 'Refresh Status'}</span>
          </button>
        </div>
      </div>

      {error && (
        <div style={{ padding: '12px', borderRadius: '8px', background: '#FEE2E2', color: '#991B1B', marginBottom: '16px' }}>
          {error}
        </div>
      )}

      {recon && recon.hybridActivationEnabled === false && (
        <div style={{ padding: '12px 16px', borderRadius: '8px', background: '#F3F4F6', border: '1px solid #D1D5DB', color: '#374151', marginBottom: '16px', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <AlertTriangle size={18} color="#4B5563" />
          <span>
            <strong>Hybrid Activation Disabled (Cloud-Only Mode):</strong> Local gateway enrollment, authority activation, and operational sync are disabled on the server pending physical hardware acceptance.
          </span>
        </div>
      )}

      {isOfflineDelayed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '12px 16px', borderRadius: '10px', background: '#FEF3C7', color: '#92400E', border: '1px solid #FCD34D', marginBottom: '16px' }}>
          <CloudOff size={18} />
          <span>
            <strong>Cloud Disconnected (Delayed Sync):</strong> Showing local gateway state. Last successful cloud sync:{' '}
            {recon?.lastSuccessfulSyncAt ? new Date(recon.lastSuccessfulSyncAt).toLocaleString() : 'Never'}.
          </span>
        </div>
      )}

      {recon && (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px', marginBottom: '20px' }}>
            <div className="saas-card" style={{ padding: '14px', background: '#fff', border: '1px solid #E5E7EB', borderRadius: '10px' }}>
              <div style={{ fontSize: '12px', color: '#6B7280', fontWeight: 600 }}>Authority Mode</div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: '#111827', marginTop: '4px' }}>{recon.authorityMode}</div>
              <div style={{ fontSize: '12px', color: '#6B7280', marginTop: '4px' }}>
                Config v{recon.configVersion} · {recon.gatewayHealth?.gatewayName || 'Cloud Only'}
              </div>
            </div>

            <div className="saas-card" style={{ padding: '14px', background: '#fff', border: '1px solid #E5E7EB', borderRadius: '10px' }}>
              <div style={{ fontSize: '12px', color: '#6B7280', fontWeight: 600 }}>Last Successful Sync</div>
              <div style={{ fontSize: '14px', fontWeight: 700, color: '#111827', marginTop: '6px' }}>
                {recon.lastSuccessfulSyncAt ? new Date(recon.lastSuccessfulSyncAt).toLocaleString() : 'No sync yet'}
              </div>
              <div style={{ fontSize: '12px', color: '#6B7280', marginTop: '4px' }}>
                Last Ack Seq: #{recon.lastAcknowledgedSeq}
              </div>
            </div>

            <div className="saas-card" style={{ padding: '14px', background: '#fff', border: '1px solid #E5E7EB', borderRadius: '10px' }}>
              <div style={{ fontSize: '12px', color: '#6B7280', fontWeight: 600 }}>Conflicts &amp; Failures</div>
              <div style={{ fontSize: '18px', fontWeight: 800, color: (recon.openConflictCount + recon.failedOperationCount) > 0 ? '#DC2626' : '#166534', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                {(recon.openConflictCount + recon.failedOperationCount) > 0 ? <AlertTriangle size={18} /> : <CheckCircle2 size={18} />}
                <span>{recon.openConflictCount} conflicts / {recon.failedOperationCount} failed</span>
              </div>
              <div style={{ fontSize: '12px', color: '#6B7280', marginTop: '4px' }}>
                Oldest Pending: {recon.oldestPendingAt ? new Date(recon.oldestPendingAt).toLocaleString() : 'None'}
              </div>
            </div>

            <div className="saas-card" style={{ padding: '14px', background: '#fff', border: '1px solid #E5E7EB', borderRadius: '10px' }}>
              <div style={{ fontSize: '12px', color: '#6B7280', fontWeight: 600 }}>Reconciliation &amp; Backup</div>
              <div style={{ fontSize: '15px', fontWeight: 700, color: '#111827', marginTop: '4px' }}>
                {recon.lastReconciliation?.status || 'NOT_RUN'}
              </div>
              <div style={{ fontSize: '12px', color: '#6B7280', marginTop: '4px' }}>
                Local Backup: {diag?.backupStatus?.hasBackup ? 'Verified' : 'Cloud / N/A'}
              </div>
            </div>
          </div>

          <div style={{ background: '#fff', border: '1px solid #E5E7EB', borderRadius: '10px', padding: '16px' }}>
            <h3 style={{ fontSize: '15px', fontWeight: 700, marginBottom: '12px' }}>Pending Synchronization Queue Breakdown</h3>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: '10px' }}>
              {[
                ['Pending Invoices', recon.pendingInvoices ?? 0],
                ['Pending Payments', recon.pendingPayments ?? 0],
                ['Stock Movements', recon.pendingStockMovements ?? 0],
                ['Pending Expenses', recon.pendingExpenses ?? 0],
                ['Receipt Attachments', recon.pendingAttachments ?? 0],
                ['Print History', recon.pendingPrintJobs ?? 0]
              ].map(([label, val]) => (
                <div key={label} style={{ padding: '10px 12px', borderRadius: '8px', background: '#F9FAFB', border: '1px solid #E5E7EB' }}>
                  <div style={{ fontSize: '12px', color: '#6B7280' }}>{label}</div>
                  <div style={{ fontSize: '18px', fontWeight: 800, color: '#111827' }}>{val}</div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
