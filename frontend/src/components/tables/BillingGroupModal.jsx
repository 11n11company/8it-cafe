import React from 'react';
import { X, Users, ChevronRight } from 'lucide-react';

const GROUP_STATUS_META = {
  AVAILABLE: {
    label: 'Available',
    bg: '#ECFDF5',
    border: '#A7F3D0',
    badgeBg: '#D1FAE5',
    badgeColor: '#065F46'
  },
  OCCUPIED: {
    label: 'Occupied',
    bg: '#FEF2F2',
    border: '#FECACA',
    badgeBg: 'rgba(220, 38, 38, 0.12)',
    badgeColor: '#B91C1C'
  },
  ORDER_PENDING: {
    label: 'KOT Pending',
    bg: '#FFFBEB',
    border: '#FDE68A',
    badgeBg: 'rgba(217, 119, 6, 0.15)',
    badgeColor: '#B45309'
  },
  BILL_REQUESTED: {
    label: 'Bill Requested',
    bg: '#FEF2F2',
    border: '#FCA5A5',
    badgeBg: 'rgba(220, 38, 38, 0.16)',
    badgeColor: '#991B1B'
  },
  PAYMENT_PENDING: {
    label: 'Payment Pending',
    bg: '#FEF2F2',
    border: '#FECACA',
    badgeBg: 'rgba(239, 68, 68, 0.15)',
    badgeColor: '#DC2626'
  }
};

export function BillingGroupModal({
  isOpen,
  table,
  onClose,
  onSelectGroup,
  loading = false,
  role = 'WAITER'
}) {
  if (!isOpen || !table) return null;

  const groups = Array.isArray(table.billingGroups) ? table.billingGroups : [];
  const activeCount = groups.filter((g) => Boolean(g.activeSession)).length;
  const totalCount = table.billingGroupCount || groups.length;

  return (
    <div className="cafe-modal-backdrop" onClick={loading ? undefined : onClose}>
      <div
        className="cafe-modal-dialog"
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: '520px', width: '94%' }}
      >
        <div className="modal-header">
          <div className="modal-title-wrap">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              <Users className="ui-icon" aria-hidden="true" />
              Table {table.tableNumber} — Billing Groups
            </h3>
            <span style={{ fontSize: '0.82rem', color: 'var(--color-text-muted)', marginTop: '2px', display: 'block' }}>
              {activeCount}/{totalCount} active groups · Select a group to {role === 'CASHIER' ? 'view or settle order' : 'take or update order'}
            </span>
          </div>
          <button type="button" className="modal-close-btn" onClick={onClose} disabled={loading} aria-label="Close">
            <X className="ui-icon" aria-hidden="true" />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '10px', maxHeight: '65vh', overflowY: 'auto' }}>
          {groups.map((group) => {
            const session = group.activeSession;
            const statusKey = (session?.status || group.status || 'AVAILABLE').toUpperCase();
            const meta = GROUP_STATUS_META[statusKey] || GROUP_STATUS_META.AVAILABLE;
            const groupVisitors = (table.menuVisitors || []).filter((v) => v.requestedBillingGroupId === group.id);

            return (
              <button
                key={group.id}
                type="button"
                disabled={loading}
                onClick={() => onSelectGroup(group)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  width: '100%',
                  padding: '14px 16px',
                  borderRadius: '10px',
                  border: `1px solid ${meta.border}`,
                  backgroundColor: meta.bg,
                  cursor: loading ? 'not-allowed' : 'pointer',
                  textAlign: 'left',
                  transition: 'transform 0.1s ease, box-shadow 0.1s ease'
                }}
              >
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <strong style={{ fontSize: '1rem', color: '#0F172A' }}>{group.displayLabel}</strong>
                    <span
                      style={{
                        fontSize: '0.72rem',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '999px',
                        backgroundColor: meta.badgeBg,
                        color: meta.badgeColor
                      }}
                    >
                      {meta.label}
                    </span>
                  </div>
                  {session ? (
                    <div style={{ fontSize: '0.82rem', color: '#475569', display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                      {session.customerName && (
                        <>
                          <strong style={{ color: '#0A3D29' }}>Customer: {session.customerName}</strong>
                          <span>·</span>
                        </>
                      )}
                      <span>{session.orderedItemsCount || 0} items</span>
                      <span>·</span>
                      <span>Waiter: {session.waiterName}</span>
                    </div>
                  ) : (
                    <div style={{ fontSize: '0.82rem', color: '#047857' }}>
                      {role === 'CASHIER' ? 'Available · Tap to open or start order' : 'Available · Tap to start order'}
                    </div>
                  )}
                  {groupVisitors.length > 0 && (
                    <div style={{ fontSize: '0.76rem', color: '#1E40AF', fontWeight: 700 }}>
                      Viewing menu: {groupVisitors.map((v) => v.customerName).join(', ')}
                    </div>
                  )}
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  {session && (
                    <strong style={{ fontSize: '1.05rem', color: '#0F172A' }}>
                      ₹{Number(session.currentOrderAmount || 0).toFixed(2)}
                    </strong>
                  )}
                  <ChevronRight size={18} color="#475569" aria-hidden="true" />
                </div>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
