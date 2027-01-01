import React, { useState } from 'react';

const STATUS_STYLES = {
  AVAILABLE: {
    showBadge: true,
    label: 'Available',
    cardBg: '#C9E4D1',
    borderColor: '#A9D4B6',
    textColor: '#125C32',
    badgeBg: 'rgba(18, 92, 50, 0.12)',
    badgeColor: '#125C32'
  },
  PARTIALLY_OCCUPIED: {
    showBadge: true,
    label: 'Partially Occupied',
    cardBg: '#FBE4BA',
    borderColor: '#F3CC8A',
    textColor: '#92400E',
    badgeBg: 'rgba(146, 64, 14, 0.12)',
    badgeColor: '#92400E'
  },
  OCCUPIED: {
    showBadge: true,
    label: 'Occupied',
    cardBg: '#F8D1D1',
    borderColor: '#EEB2B2',
    textColor: '#991B1B',
    badgeBg: 'rgba(153, 27, 27, 0.12)',
    badgeColor: '#991B1B'
  },
  ORDER_PENDING: {
    showBadge: true,
    label: 'KOT Pending',
    cardBg: '#F8D1D1',
    borderColor: '#EEB2B2',
    textColor: '#991B1B',
    badgeBg: 'rgba(153, 27, 27, 0.12)',
    badgeColor: '#991B1B'
  },
  BILL_REQUESTED: {
    showBadge: true,
    label: 'Bill Requested',
    cardBg: '#F8D1D1',
    borderColor: '#EEB2B2',
    textColor: '#991B1B',
    badgeBg: 'rgba(153, 27, 27, 0.15)',
    badgeColor: '#991B1B'
  },
  PAYMENT_PENDING: {
    showBadge: true,
    label: 'Payment Pending',
    cardBg: '#F8D1D1',
    borderColor: '#EEB2B2',
    textColor: '#991B1B',
    badgeBg: 'rgba(153, 27, 27, 0.12)',
    badgeColor: '#991B1B'
  }
};

export function TableGrid({
  tables = [],
  loading = false,
  error = null,
  onSelectTable,
  selectedTableId = null,
  role = 'WAITER', // 'WAITER', 'CASHIER', 'ADMIN'
  onRefresh = null
}) {
  const initialLoading = loading && tables.length === 0;
  const [filter, setFilter] = useState('ALL'); // 'ALL', 'AVAILABLE', 'OCCUPIED'

  const isOccupiedTable = (t) => Boolean(t.activeSession) || (t.status && t.status !== 'AVAILABLE');
  const isAvailableTable = (t) => !isOccupiedTable(t);

  // Filtered tables
  const filteredTables = tables.filter((t) => {
    if (filter === 'ALL') return true;
    if (filter === 'AVAILABLE') return isAvailableTable(t);
    if (filter === 'OCCUPIED') return isOccupiedTable(t);
    return true;
  });

  const availableCount = tables.filter(isAvailableTable).length;
  const occupiedCount = tables.filter(isOccupiedTable).length;

  return (
    <div className="table-grid-wrapper">
      {/* Table Filter Chips & Controls */}
      <div className="table-filter-bar">
        <div className="table-filter-chips">
          <button
            type="button"
            className={`table-filter-chip ${filter === 'ALL' ? 'active' : ''}`}
            onClick={() => setFilter('ALL')}
          >
            All Tables ({tables.length})
          </button>
          <button
            type="button"
            className={`table-filter-chip available ${filter === 'AVAILABLE' ? 'active' : ''}`}
            onClick={() => setFilter('AVAILABLE')}
          >
            <span className="dot dot-available" />
            Available ({availableCount})
          </button>
          <button
            type="button"
            className={`table-filter-chip occupied ${filter === 'OCCUPIED' ? 'active' : ''}`}
            onClick={() => setFilter('OCCUPIED')}
          >
            <span className="dot dot-occupied" />
            Occupied ({occupiedCount})
          </button>
        </div>
      </div>

      {/* Loading & Error States.
          The spinner only shows on the very first load. Background refreshes keep the
          current cards on screen (no flicker) and update them in place. */}
      {initialLoading && (
        <div className="table-grid-loading">
          <div className="table-spinner" />
          <span>Syncing restaurant floor tables...</span>
        </div>
      )}

      {error && !initialLoading && tables.length === 0 && (
        <div className="table-grid-error">
          <span>{error}</span>
          {onRefresh && (
            <button type="button" onClick={onRefresh} className="btn-retry">
              Retry
            </button>
          )}
        </div>
      )}

      {/* 10 Tables Grid */}
      {!initialLoading && !(error && tables.length === 0) && (
        <div className="tables-cards-grid">
          {filteredTables.map((table) => {
            const isMultiGroup = Number(table.billingGroupCount || 1) > 1;
            const activeGroupCount = Number(table.activeGroupCount || (table.activeSession ? 1 : 0));
            const totalGroups = Number(table.billingGroupCount || 1);
            const isPartial = isMultiGroup && activeGroupCount > 0 && activeGroupCount < totalGroups;
            const session = isMultiGroup ? null : table.activeSession;
            const rawStatusKey = (table.status || (session ? 'OCCUPIED' : 'AVAILABLE')).toUpperCase();
            const styleKey = isPartial ? 'PARTIALLY_OCCUPIED' : rawStatusKey;
            const style = STATUS_STYLES[styleKey] || STATUS_STYLES.AVAILABLE;
            const isSelected = selectedTableId === table.id;
            const isBillRequested = rawStatusKey === 'BILL_REQUESTED';
            const statusText = isPartial
              ? 'Partially Occupied'
              : (isMultiGroup && activeGroupCount === totalGroups && rawStatusKey === 'OCCUPIED')
                ? 'Occupied'
                : style.label;

            return (
              <div
                key={table.id}
                role="button"
                tabIndex={0}
                className={`table-card ${styleKey.toLowerCase()} ${isSelected ? 'selected' : ''} ${isBillRequested ? 'pulse-bill' : ''}`}
                style={{
                  borderColor: isSelected ? '#125C32' : style.borderColor,
                  backgroundColor: style.cardBg,
                  color: style.textColor,
                  minHeight: '124px',
                  borderRadius: '14px',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  padding: '16px'
                }}
                onClick={() => onSelectTable(table)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectTable(table);
                  }
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                  <div style={{ fontFamily: "var(--font-ui, 'Manrope', sans-serif)", fontSize: '1.25rem', fontWeight: 800, color: style.textColor, lineHeight: 1.2 }}>
                    Table {table.tableNumber}
                  </div>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', marginTop: '12px' }}>
                  <div style={{ fontSize: '0.88rem', fontWeight: 700, color: style.textColor }}>
                    {statusText}
                  </div>
                  {isMultiGroup && (
                    <div style={{ fontSize: '0.8rem', fontWeight: 600, color: style.textColor, opacity: 0.9 }}>
                      {activeGroupCount}/{totalGroups} occupied
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
