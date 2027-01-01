import React, { useState, useEffect, Suspense } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { RealtimeProvider } from './context/RealtimeContext';
import { LoginScreen } from './components/auth/LoginScreen';
import { Header } from './components/layout/Header';
import { CashierSwitchModal } from './components/pos/CashierSwitchModal';
import { InvoiceHistoryModal } from './components/pos/InvoiceHistoryModal';
import { ReceiptModal } from './components/pos/ReceiptModal';
import PwaNotificationBanner from './components/common/PwaNotificationBanner';
import { NetworkStatusBanner } from './components/common/NetworkStatusBanner';
import { PrintFailureBanner } from './components/common/PrintFailureBanner';

const POSScreen = React.lazy(() =>
  import('./components/pos/POSScreen').then((m) => ({ default: m.POSScreen }))
);
const WaiterView = React.lazy(() =>
  import('./components/waiter/WaiterView').then((m) => ({ default: m.WaiterView }))
);
const CashierTableView = React.lazy(() =>
  import('./components/cashier/CashierTableView').then((m) => ({ default: m.CashierTableView }))
);

const AdminDashboard = React.lazy(() =>
  import('./components/admin/AdminDashboard').then((m) => ({ default: m.AdminDashboard }))
);
const ParcelOrdersView = React.lazy(() =>
  import('./components/pos/ParcelOrdersView').then((m) => ({ default: m.ParcelOrdersView }))
);
const CashierStockManagement = React.lazy(() =>
  import('./components/cashier/CashierStockManagement').then((m) => ({ default: m.CashierStockManagement }))
);
const CashierExpenses = React.lazy(() =>
  import('./components/cashier/CashierExpenses').then((m) => ({ default: m.CashierExpenses }))
);
const PublicDigitalMenu = React.lazy(() =>
  import('./components/menu/PublicDigitalMenu').then((m) => ({ default: m.PublicDigitalMenu }))
);

function MainApp() {
  const { isAuthenticated, loading, company, hasRole } = useAuth();
  const isWaiter = hasRole('WAITER');
  const isAdminOrManager = hasRole('ADMIN', 'STORE_MANAGER');

  const [currentPath, setCurrentPath] = useState(
    typeof window !== 'undefined' ? window.location.pathname : '/'
  );
  const [cashierView, setCashierView] = useState(
    typeof window !== 'undefined' && window.location.pathname.includes('tables') ? 'tables' : 'pos'
  );
  const [switchCashierOpen, setSwitchCashierOpen] = useState(false);
  const [invoicesHistoryOpen, setInvoicesHistoryOpen] = useState(false);
  const [parcelOrdersOpen, setParcelOrdersOpen] = useState(false);
  const [selectedInvoiceForReceipt, setSelectedInvoiceForReceipt] = useState(null);
  const [activeDraft, setActiveDraft] = useState(null);

  // Sync with browser back/forward buttons
  useEffect(() => {
    const handlePopState = () => {
      const path = window.location.pathname;
      setCurrentPath(path);
      if (path.includes('tables')) {
        setCashierView('tables');
      } else if (path === '/pos') {
        setCashierView('pos');
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Enforce authoritative role-based URL routing & redirects
  useEffect(() => {
    if (loading) return;
    if (window.location.pathname.startsWith('/menu/')) return;

    if (!isAuthenticated) {
      if (window.location.pathname !== '/login' && window.location.pathname !== '/') {
        window.history.replaceState({}, '', '/login');
        setCurrentPath('/login');
      }
      return;
    }

    if (isWaiter) {
      // Waiter: strictly restricted to /waiter/tables
      if (window.location.pathname !== '/waiter/tables') {
        window.history.replaceState({}, '', '/waiter/tables');
        setCurrentPath('/waiter/tables');
      }
    } else if (isAdminOrManager) {
      // Admin / Store Manager: strictly forbidden from Cashier POS billing interface
      // Directs to /admin/dashboard
      if (
        window.location.pathname === '/pos' ||
        window.location.pathname === '/waiter/tables' ||
        window.location.pathname === '/' ||
        window.location.pathname === '/login'
      ) {
        window.history.replaceState({}, '', '/admin/dashboard');
        setCurrentPath('/admin/dashboard');
      }
    } else {
      // Cashier: strictly forbidden from Admin & Waiter management portals
      // Directs to /pos or /cashier/tables
      if (
        window.location.pathname.startsWith('/admin') ||
        window.location.pathname.startsWith('/waiter') ||
        window.location.pathname.startsWith('/reports') ||
        window.location.pathname === '/' ||
        window.location.pathname === '/login'
      ) {
        window.history.replaceState({}, '', '/pos');
        setCurrentPath('/pos');
        setCashierView('pos');
      }
    }
  }, [isAuthenticated, loading, isAdminOrManager, isWaiter]);

  // 0. Public Customer QR Digital Menu (unauthenticated route: /menu/:tableToken)
  if (currentPath.startsWith('/menu/')) {
    const token = currentPath.slice('/menu/'.length).split('/')[0];
    return (
      <Suspense fallback={<div style={{ padding: '32px', textAlign: 'center' }}>Loading Digital Menu...</div>}>
        <PublicDigitalMenu tableToken={token} />
      </Suspense>
    );
  }

  if (loading) {
    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100vh',
          width: '100vw',
          backgroundColor: 'var(--color-bg)',
          color: 'var(--color-text)',
          gap: '16px'
        }}
      >
        <div
          style={{
            width: '40px',
            height: '40px',
            border: '3px solid rgba(23, 77, 56, 0.2)',
            borderTopColor: 'var(--color-primary)',
            borderRadius: '50%',
            animation: 'spin 0.8s linear infinite'
          }}
        />
        <div style={{ fontSize: '0.9rem', fontWeight: 600 }}>Loading 8it Cafe POS Terminal...</div>
      </div>
    );
  }

  // 1. Unauthenticated Login Screen
  if (!isAuthenticated) {
    return <LoginScreen />;
  }

  // 2. Waiter Experience (/waiter/tables)
  if (isWaiter) {
    return (
      <div className="app-shell waiter-portal">
        <PrintFailureBanner />
        <WaiterView />
      </div>
    );
  }

  // 3. Administrator & Store Manager Portal (Modern SaaS Dashboard - No POS Billing)
  if (isAdminOrManager) {
    return (
      <div className="app-shell admin-portal">
        <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Admin Portal...</div>}>
          <AdminDashboard
            onOpenSwitchCashier={() => setSwitchCashierOpen(true)}
          />
        </Suspense>

        {switchCashierOpen && (
          <CashierSwitchModal
            isOpen={switchCashierOpen}
            onClose={() => setSwitchCashierOpen(false)}
          />
        )}
      </div>
    );
  }

  // 4. Cashier Dedicated POS Billing Terminal & Dine-in Tables
  return (
    <div className="app-shell cashier-pos-shell">
      {/* Top Navigation */}
      <Header
        currentView={invoicesHistoryOpen ? 'invoices' : parcelOrdersOpen ? 'parcel_orders' : cashierView}
        setView={(v) => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(false);
          setCashierView(v);
          if (v === 'tables') {
            window.history.pushState({}, '', '/cashier/tables');
          } else if (v === 'pos') {
            window.history.pushState({}, '', '/pos');
          }
        }}
        onOpenSwitchCashier={() => setSwitchCashierOpen(true)}
        onOpenInvoices={() => setInvoicesHistoryOpen(true)}
        onOpenParcelOrders={() => {
          setInvoicesHistoryOpen(false);
          setParcelOrdersOpen(true);
        }}
      />
      <PrintFailureBanner />

      {/* Main Touchscreen POS Interface / Table Service Floor */}
      <div className="app-main">
        {parcelOrdersOpen ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Parcel Orders...</div>}>
            <ParcelOrdersView
              onBack={() => setParcelOrdersOpen(false)}
              onLoadIntoPos={(draft) => {
                setActiveDraft(draft);
                setParcelOrdersOpen(false);
                setCashierView('pos');
                window.history.pushState({}, '', '/pos');
              }}
            />
          </Suspense>
        ) : cashierView === 'stock_management' ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Stock Management...</div>}>
            <CashierStockManagement />
          </Suspense>
        ) : cashierView === 'expenses' ? (
          <Suspense fallback={<div style={{ padding: '24px', textAlign: 'center' }}>Loading Expenses...</div>}>
            <CashierExpenses />
          </Suspense>
        ) : cashierView === 'tables' ? (
          <CashierTableView
            company={company}
            onOpenPos={() => {
              setCashierView('pos');
              window.history.pushState({}, '', '/pos');
            }}
          />
        ) : (
          <POSScreen
            activeDraft={activeDraft}
            onClearActiveDraft={() => setActiveDraft(null)}
          />
        )}
      </div>

      {/* Global Cashier Switch Keypad Modal */}
      {switchCashierOpen && (
        <CashierSwitchModal
          isOpen={switchCashierOpen}
          onClose={() => setSwitchCashierOpen(false)}
        />
      )}

      {/* Global Invoice History Modal */}
      {invoicesHistoryOpen && (
        <InvoiceHistoryModal
          isOpen={invoicesHistoryOpen}
          onClose={() => setInvoicesHistoryOpen(false)}
          onSelectInvoiceForReceipt={(inv) => setSelectedInvoiceForReceipt(inv)}
          onResumeDraft={(draft) => setActiveDraft(draft)}
        />
      )}

      {/* Global Receipt Print Modal */}
      {selectedInvoiceForReceipt && (
        <ReceiptModal
          isOpen={!!selectedInvoiceForReceipt}
          onClose={() => setSelectedInvoiceForReceipt(null)}
          invoice={selectedInvoiceForReceipt}
          company={company}
        />
      )}
    </div>
  );
}

export function App() {
  if (typeof window !== 'undefined' && window.location.pathname.startsWith('/menu/')) {
    const token = window.location.pathname.replace(/^\/menu\//, '').split('/')[0];
    return (
      <Suspense fallback={
        <div style={{ minHeight: '100vh', background: '#FBF8F3', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#174D38', fontFamily: 'system-ui, sans-serif' }}>
          <div style={{ textAlign: 'center' }}>
            <div style={{ width: 28, height: 28, border: '3px solid #E5DFD3', borderTopColor: '#174D38', borderRadius: '50%', margin: '0 auto 12px' }} />
            <div style={{ fontSize: '0.95rem', fontWeight: 600 }}>Loading menu...</div>
          </div>
        </div>
      }>
        <PublicDigitalMenu tableToken={token} />
      </Suspense>
    );
  }
  return (
    <AuthProvider>
      <RealtimeProvider>
        <NetworkStatusBanner />
        <PwaNotificationBanner />
        <MainApp />
      </RealtimeProvider>
    </AuthProvider>
  );
}

export default App;
