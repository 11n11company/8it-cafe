import React, { useState, useEffect, useCallback, useRef } from 'react';
import { api, generateUUID } from '../../services/api';
import { Search, ShoppingBag, CheckCircle2, Clock, XCircle, AlertTriangle, Plus, Minus, ChevronRight, Utensils, Bell, User } from 'lucide-react';

const STATUS_DISPLAY = {
  PENDING_APPROVAL: {
    label: 'Awaiting Waiter Approval',
    bg: '#FFFBEB',
    color: '#B45309',
    border: '#FDE68A',
    Icon: Clock
  },
  REVISION_PENDING_CUSTOMER: {
    label: 'Confirm Waiter Changes',
    bg: '#EFF6FF',
    color: '#1D4ED8',
    border: '#BFDBFE',
    Icon: AlertTriangle
  },
  APPROVED: {
    label: 'Accepted',
    bg: '#ECFDF5',
    color: '#065F46',
    border: '#A7F3D0',
    Icon: CheckCircle2
  },
  REJECTED: {
    label: 'Rejected',
    bg: '#FEF2F2',
    color: '#B91C1C',
    border: '#FECACA',
    Icon: XCircle
  },
  CANCELLED: {
    label: 'Cancelled',
    bg: '#F1F5F9',
    color: '#475569',
    border: '#CBD5E1',
    Icon: XCircle
  },
  EXPIRED: {
    label: 'Expired',
    bg: '#F1F5F9',
    color: '#64748B',
    border: '#CBD5E1',
    Icon: Clock
  }
};

function DietaryBadge({ type }) {
  if (!type || type === 'NONE') return null;
  const isVeg = type === 'VEG' || type === 'VEGAN';
  const color = isVeg ? '#15803D' : type === 'EGG' ? '#D97706' : '#DC2626';
  const label = type === 'NON_VEG' ? 'Non-Veg' : type === 'VEG' ? 'Veg' : type === 'VEGAN' ? 'Vegan' : 'Egg';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: '0.7rem', fontWeight: 700, color }}>
      <span style={{ width: '10px', height: '10px', border: `1.5px solid ${color}`, borderRadius: '2px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
        <span style={{ width: '5px', height: '5px', borderRadius: '50%', background: color }} />
      </span>
      {label}
    </span>
  );
}

export function PublicDigitalMenu({ tableToken }) {
  const storageKey = `8it_qr_guest_${tableToken}`;
  const readStoredToken = () => {
    try {
      return localStorage.getItem(storageKey) || sessionStorage.getItem(storageKey) || null;
    } catch {
      return null;
    }
  };
  const writeStoredToken = (tok) => {
    try {
      if (tok) {
        localStorage.setItem(storageKey, tok);
        sessionStorage.setItem(storageKey, tok);
      } else {
        localStorage.removeItem(storageKey);
        sessionStorage.removeItem(storageKey);
      }
    } catch { /* ignore */ }
  };

  const callStorageKey = `8it_qr_call_${tableToken}`;
  const readStoredCallId = () => {
    try { return localStorage.getItem(callStorageKey) || null; } catch { return null; }
  };
  const writeStoredCallId = (id) => {
    try {
      if (id) localStorage.setItem(callStorageKey, id);
      else localStorage.removeItem(callStorageKey);
    } catch { /* ignore */ }
  };

  const [phase, setPhase] = useState('loading'); // 'loading' | 'error' | 'welcome' | 'enter_name' | 'confirm_table' | 'menu'
  const [errorMsg, setErrorMsg] = useState('');

  const [tableInfo, setTableInfo] = useState(null);
  const [selectedGroupId, setSelectedGroupId] = useState(null); // null = 'Not sure — ask waiter'
  const [guestToken, setGuestToken] = useState(readStoredToken);
  const [customerName, setCustomerName] = useState('');
  const [nameError, setNameError] = useState('');
  const [confirmedSession, setConfirmedSession] = useState(null);
  const [sessionMeta, setSessionMeta] = useState(null);
  const [currentBill, setCurrentBill] = useState(null);
  const [isRestoredVisit, setIsRestoredVisit] = useState(false);

  const [serviceCall, setServiceCall] = useState(null);
  const [callingWaiter, setCallingWaiter] = useState(false);
  const [callMessage, setCallMessage] = useState('');
  const [callError, setCallError] = useState('');

  const [catalog, setCatalog] = useState({ categories: [], products: [] });
  const [activeCategoryId, setActiveCategoryId] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [cart, setCart] = useState({}); // productId -> { product, quantity }
  const [specialInstructions, setSpecialInstructions] = useState('');
  const [cartOpen, setCartOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(null);
  const [submitNotice, setSubmitNotice] = useState(null);
  const [orders, setOrders] = useState([]);

  const idempKeyRef = useRef(generateUUID());
  const sessionReqSeqRef = useRef(0);

  const fetchOrders = useCallback(async (tok = guestToken) => {
    if (!tok) return;
    const reqSeq = ++sessionReqSeqRef.current;
    try {
      const res = await api.publicMenu.getSession(tableToken, tok);
      if (reqSeq !== sessionReqSeqRef.current) return;
      const data = res?.data || {};
      setSessionMeta(data.session || null);
      setCurrentBill(data.currentBill || null);
      setOrders(data.orders || []);
      if (data.session?.authorizedBillingGroupId) {
        setSelectedGroupId(data.session.authorizedBillingGroupId);
      }
    } catch (err) {
      if (reqSeq !== sessionReqSeqRef.current) return;
        if (err?.status === 401) {
        writeStoredToken(null);
        writeStoredCallId(null);
        setGuestToken(null);
        setCustomerName('');
        setConfirmedSession(null);
        setSessionMeta(null);
        setCurrentBill(null);
        setOrders([]);
        setIsRestoredVisit(false);
        setServiceCall(null);
        setErrorMsg(err.message || 'Your table bill has been closed. Please confirm your table for a new order.');
        try {
          const fresh = await api.publicMenu.resolveTable(tableToken, null);
          setTableInfo(fresh.data);
          const avail = (fresh.data.billingGroups || []).filter((g) => g.isAvailable);
          if (fresh.data.billingGroupCount === 1 && avail[0]) {
            setSelectedGroupId(avail[0].id);
          } else {
            setSelectedGroupId(avail[0]?.id || null);
          }
          setPhase('welcome');
        } catch {
          setPhase('error');
        }
      }
    }
  }, [tableToken, guestToken]);

  // 1. Resolve QR token on mount & auto-restore active/reserved session if guestToken persists
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const storedTok = readStoredToken();
        const res = await api.publicMenu.resolveTable(tableToken, storedTok);
        if (!mounted) return;
        const info = res.data;
        setTableInfo(info);

        if (info.restoredSession) {
          const restored = info.restoredSession;
          setGuestToken(restored.guestToken);
          setConfirmedSession(restored);
          if (restored.customerName) setCustomerName(restored.customerName);
          setSelectedGroupId(restored.authorizedBillingGroupId || restored.requestedBillingGroupId || null);
          setIsRestoredVisit(true);
          writeStoredToken(restored.guestToken);
          fetchOrders(restored.guestToken);
        } else if (storedTok) {
          // Existing token had no active session or was invalidated
          writeStoredToken(null);
          setGuestToken(null);
        }

        // Restore any active Call Waiter status
        try {
          const storedCallId = readStoredCallId();
          const scRes = await api.publicMenu.getActiveServiceCall(tableToken, info.restoredSession?.guestToken || null, storedCallId);
          if (mounted && scRes?.data) {
            setServiceCall(scRes.data);
            if (scRes.data.status === 'RESOLVED' || scRes.data.status === 'EXPIRED') {
              writeStoredCallId(null);
            }
          }
        } catch { /* ignore */ }

        const availGroups = (info.billingGroups || []).filter((g) => g.isAvailable);
        if (!info.restoredSession) {
          if (info.billingGroupCount === 1 && availGroups[0]) {
            setSelectedGroupId(availGroups[0].id);
          } else if (availGroups.length > 0) {
            setSelectedGroupId(availGroups[0].id);
          } else {
            setSelectedGroupId(null);
          }
        }
        setPhase('welcome');
      } catch (err) {
        if (!mounted) return;
        setErrorMsg(err.message || 'Invalid or disabled QR code. Please scan the QR code on your table.');
        setPhase('error');
      }
    })();
    return () => { mounted = false; };
  }, [tableToken]);

  // Poll active service call status while PENDING or ACKNOWLEDGED
  useEffect(() => {
    if (!serviceCall || !['PENDING', 'ACKNOWLEDGED'].includes(serviceCall.status)) return;
    const timer = setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await api.publicMenu.getActiveServiceCall(tableToken, guestToken, serviceCall.id);
        if (res?.data) {
          setServiceCall(res.data);
          if (res.data.status === 'RESOLVED' || res.data.status === 'EXPIRED') {
            writeStoredCallId(null);
          }
        }
      } catch { /* ignore */ }
    }, 4000);
    return () => clearInterval(timer);
  }, [serviceCall, tableToken, guestToken]);

  const handleCallWaiter = async () => {
    if (callingWaiter) return;
    setCallingWaiter(true);
    setCallError('');
    try {
      const res = await api.publicMenu.callWaiter(tableToken, guestToken, generateUUID());
      const data = res?.data;
      if (data?.call) {
        setServiceCall(data.call);
        writeStoredCallId(data.call.id);
        setCallMessage(data.message || 'Your waiter has been notified.');
      }
    } catch (err) {
      setCallError(err.message || 'Could not notify waiter. Please try again.');
    } finally {
      setCallingWaiter(false);
    }
  };

  const handleViewMenuClick = async () => {
    setErrorMsg('');
    if (isRestoredVisit && confirmedSession) {
      setSubmitting(true);
      try {
        const catRes = await api.publicMenu.getCatalog(tableToken);
        setCatalog(catRes?.data || { categories: [], products: [] });
        setPhase('menu');
        fetchOrders(confirmedSession.guestToken);
      } catch (err) {
        setErrorMsg(err.message || 'Could not load menu.');
      } finally {
        setSubmitting(false);
      }
      return;
    }
    setNameError('');
    setPhase('enter_name');
  };

  const handleNameContinue = async (e) => {
    if (e) e.preventDefault();
    const cleaned = customerName.replace(/\s+/g, ' ').trim();
    if (!cleaned) {
      setNameError('Please enter your name to continue.');
      return;
    }
    setNameError('');
    setCustomerName(cleaned);
    if (Number(tableInfo?.billingGroupCount || 1) === 1) {
      await handleConfirmTable(selectedGroupId, cleaned);
    } else {
      setPhase('confirm_table');
    }
  };

  // 2. Confirm table & load menu catalog
  const handleConfirmTable = async (overrideGroupId = selectedGroupId, overrideName = customerName) => {
    setSubmitting(true);
    setErrorMsg('');
    try {
      const confRes = await api.publicMenu.confirmTable(
        tableToken,
        {
          customerName: overrideName ? overrideName.trim() : null,
          requestedBillingGroupId: overrideGroupId
        },
        guestToken
      );
      const sess = confRes.data;
      setGuestToken(sess.guestToken);
      setConfirmedSession(sess);
      if (sess.customerName) setCustomerName(sess.customerName);
      writeStoredToken(sess.guestToken);

      const catRes = await api.publicMenu.getCatalog(tableToken);
      setCatalog(catRes?.data || { categories: [], products: [] });
      setPhase('menu');
      fetchOrders(sess.guestToken);
    } catch (err) {
      setErrorMsg(err.message || 'Could not confirm your table. Please try again.');
      try {
        const refreshed = await api.publicMenu.resolveTable(tableToken, guestToken);
        setTableInfo(refreshed.data);
      } catch { /* ignore */ }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRequestJoinGroup = async (groupId) => {
    setSubmitting(true);
    setErrorMsg('');
    try {
      const confRes = await api.publicMenu.confirmTable(tableToken, { requestedBillingGroupId: null }, guestToken);
      const sess = confRes.data;
      setGuestToken(sess.guestToken);
      setConfirmedSession(sess);
      writeStoredToken(sess.guestToken);
      await api.publicMenu.requestJoin(tableToken, sess.guestToken, { billingGroupId: groupId });
      const catRes = await api.publicMenu.getCatalog(tableToken);
      setCatalog(catRes?.data || { categories: [], products: [] });
      setPhase('menu');
      setOrdersOpen(true);
      setSubmitNotice('Phone link request sent to your waiter. Please wait for verification.');
      await fetchOrders(sess.guestToken);
    } catch (err) {
      setErrorMsg(err.message || 'Could not send phone link request.');
    } finally {
      setSubmitting(false);
    }
  };

  // 3. Lightweight status polling for active customer requests (paused when hidden)
  useEffect(() => {
    if (phase !== 'menu' || !guestToken) return;
    const hasPending = orders.some((o) => o.status === 'PENDING_APPROVAL' || o.status === 'REVISION_PENDING_CUSTOMER');
    const intervalMs = hasPending ? 4000 : 12000;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchOrders(guestToken);
    }, intervalMs);

    const onVis = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        fetchOrders(guestToken);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [phase, guestToken, orders, fetchOrders]);

  const updateQty = (product, delta) => {
    if (!product.available) return;
    setCart((prev) => {
      const cur = prev[product.id]?.quantity || 0;
      const next = cur + delta;
      if (next <= 0) {
        const copy = { ...prev };
        delete copy[product.id];
        return copy;
      }
      return { ...prev, [product.id]: { product, quantity: Math.min(50, next) } };
    });
  };

  const cartItems = Object.values(cart);
  const cartCount = cartItems.reduce((s, it) => s + it.quantity, 0);
  const cartTotal = cartItems.reduce((s, it) => s + Number(it.product.price) * it.quantity, 0);

  const handlePlaceOrder = async () => {
    if (cartItems.length === 0 || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const payload = {
        requestedBillingGroupId: selectedGroupId,
        items: cartItems.map((it) => ({ productId: it.product.id, quantity: it.quantity })),
        specialInstructions,
        idempotencyKey: idempKeyRef.current
      };
      await api.publicMenu.submitOrder(tableToken, guestToken, payload, idempKeyRef.current);
      idempKeyRef.current = generateUUID();
      setCart({});
      setSpecialInstructions('');
      setCartOpen(false);
      setSubmitNotice('Your order request has been sent to the waiter. Please wait for confirmation.');
      setOrdersOpen(true);
      await fetchOrders(guestToken);
    } catch (err) {
      setSubmitError(err.message || 'Could not submit your order. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRevision = async (requestId) => {
    try {
      await api.publicMenu.confirmRevision(tableToken, guestToken, requestId);
      await fetchOrders(guestToken);
    } catch (err) {
      alert(err.message || 'Could not confirm revision.');
    }
  };

  const handleCancelOrder = async (requestId) => {
    try {
      await api.publicMenu.cancelOrder(tableToken, guestToken, requestId);
      await fetchOrders(guestToken);
    } catch (err) {
      alert(err.message || 'Could not cancel order.');
    }
  };

  if (phase === 'loading') {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ textAlign: 'center', color: '#0A3D29' }}>
          <Utensils size={32} />
          <p style={{ marginTop: '10px', fontWeight: 600 }}>Loading Digital Menu...</p>
        </div>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', background: '#F8FAFC', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ maxWidth: '400px', width: '100%', background: '#FFFFFF', borderRadius: '16px', padding: '24px', textAlign: 'center', border: '1px solid #FECACA' }}>
          <XCircle size={40} color="#DC2626" style={{ margin: '0 auto 12px' }} />
          <h2 style={{ margin: '0 0 8px', color: '#991B1B', fontSize: '1.2rem' }}>QR Code Unavailable</h2>
          <p style={{ margin: 0, color: '#475569', fontSize: '0.92rem' }}>{errorMsg}</p>
        </div>
      </div>
    );
  }

  if (phase === 'welcome' && tableInfo) {
    const activeCall = serviceCall && ['PENDING', 'ACKNOWLEDGED'].includes(serviceCall.status) ? serviceCall : null;
    const restoredName = confirmedSession?.customerName || customerName;
    const restoredLabel = confirmedSession?.authorizedGroupLabel || confirmedSession?.requestedGroupLabel;

    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', background: 'linear-gradient(180deg, #ECFDF5 0%, #F8FAFC 100%)', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ maxWidth: '420px', width: '100%', background: '#FFFFFF', borderRadius: '20px', padding: '30px 24px', boxShadow: '0 14px 36px rgba(10, 61, 41, 0.10)', border: '1px solid #D1FAE5', textAlign: 'center' }}>
          {tableInfo.logoUrl && (
            <img src={tableInfo.logoUrl} alt={tableInfo.brandName} style={{ width: '64px', height: '64px', objectFit: 'contain', marginBottom: '10px', borderRadius: '12px' }} />
          )}
          <div style={{ fontSize: '0.88rem', fontWeight: 800, color: '#047857', textTransform: 'uppercase', letterSpacing: '0.06em' }}>
            {tableInfo.brandName}
          </div>
          <div style={{ display: 'inline-block', marginTop: '12px', padding: '6px 14px', borderRadius: '999px', background: '#ECFDF5', color: '#0A3D29', fontWeight: 800, fontSize: '0.9rem', border: '1px solid #A7F3D0' }}>
            {isRestoredVisit && restoredLabel ? restoredLabel : `Table ${tableInfo.tableNumber}`}
          </div>

          {isRestoredVisit && restoredName ? (
            <>
              <h1 style={{ margin: '14px 0 6px', fontSize: '1.65rem', color: '#0F172A' }}>
                Welcome back, {restoredName}!
              </h1>
              <p style={{ margin: '0 0 22px', color: '#475569', fontSize: '0.94rem' }}>
                Your dining session at {restoredLabel || `Table ${tableInfo.tableNumber}`} is active.
              </p>
            </>
          ) : (
            <>
              <h1 style={{ margin: '14px 0 6px', fontSize: '1.65rem', color: '#0F172A' }}>
                Welcome to {tableInfo.brandName}
              </h1>
              <p style={{ margin: '0 0 22px', color: '#64748B', fontSize: '0.92rem' }}>
                Browse our digital menu or call a waiter to your table anytime.
              </p>
            </>
          )}

          {activeCall && (
            <div style={{ marginBottom: '16px', padding: '14px', borderRadius: '12px', background: activeCall.status === 'ACKNOWLEDGED' ? '#EFF6FF' : '#ECFDF5', border: `1px solid ${activeCall.status === 'ACKNOWLEDGED' ? '#BFDBFE' : '#A7F3D0'}`, textAlign: 'left' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', fontWeight: 800, color: activeCall.status === 'ACKNOWLEDGED' ? '#1D4ED8' : '#065F46', fontSize: '0.92rem' }}>
                <CheckCircle2 size={18} />
                {activeCall.status === 'ACKNOWLEDGED' ? 'Your waiter is on the way.' : 'Your waiter has been notified.'}
              </div>
              <div style={{ fontSize: '0.82rem', color: '#334155', marginTop: '4px' }}>
                {activeCall.status === 'ACKNOWLEDGED'
                  ? `${activeCall.acknowledgedByName || 'A waiter'} acknowledged your request.`
                  : (callMessage || tableInfo.callWaiterMessage || 'Please wait, someone will assist you shortly.')}
              </div>
            </div>
          )}

          {callError && (
            <div style={{ marginBottom: '14px', padding: '10px', borderRadius: '8px', background: '#FEF2F2', color: '#B91C1C', fontSize: '0.84rem' }}>
              {callError}
            </div>
          )}

          {errorMsg && (
            <div style={{ marginBottom: '14px', padding: '10px', borderRadius: '8px', background: '#FEF2F2', color: '#B91C1C', fontSize: '0.84rem' }}>
              {errorMsg}
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <button
              type="button"
              onClick={handleViewMenuClick}
              disabled={submitting}
              style={{
                width: '100%',
                padding: '15px',
                borderRadius: '12px',
                border: 'none',
                background: '#0A3D29',
                color: '#FFFFFF',
                fontSize: '1.02rem',
                fontWeight: 700,
                cursor: submitting ? 'wait' : 'pointer',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px'
              }}
            >
              <Utensils size={18} /> View Menu
            </button>

            {tableInfo.callWaiterEnabled !== false && (
              <button
                type="button"
                onClick={handleCallWaiter}
                disabled={callingWaiter}
                style={{
                  width: '100%',
                  padding: '14px',
                  borderRadius: '12px',
                  border: '1.5px solid #0A3D29',
                  background: '#FFFFFF',
                  color: '#0A3D29',
                  fontSize: '1rem',
                  fontWeight: 700,
                  cursor: callingWaiter ? 'wait' : 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: '8px'
                }}
              >
                <Bell size={18} /> {callingWaiter ? 'Notifying Waiter...' : (activeCall ? 'Waiter Notified' : 'Call Waiter')}
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'enter_name' && tableInfo) {
    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', background: 'linear-gradient(180deg, #ECFDF5 0%, #F8FAFC 100%)', fontFamily: 'system-ui, sans-serif' }}>
        <form onSubmit={handleNameContinue} style={{ maxWidth: '420px', width: '100%', background: '#FFFFFF', borderRadius: '20px', padding: '28px 24px', boxShadow: '0 14px 36px rgba(10, 61, 41, 0.08)', border: '1px solid #D1FAE5' }}>
          <div style={{ textAlign: 'center', marginBottom: '18px' }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: '48px', height: '48px', borderRadius: '999px', background: '#ECFDF5', color: '#0A3D29', marginBottom: '10px' }}>
              <User size={24} />
            </div>
            <div style={{ fontSize: '0.82rem', fontWeight: 700, color: '#047857' }}>Table {tableInfo.tableNumber}</div>
            <h1 style={{ margin: '6px 0 6px', fontSize: '1.5rem', color: '#0F172A' }}>
              What&apos;s your name?
            </h1>
            <p style={{ margin: 0, color: '#64748B', fontSize: '0.88rem' }}>
              So we can personalize your menu and help our waiter serve you.
            </p>
          </div>

          <div style={{ marginBottom: '14px' }}>
            <input
              type="text"
              autoFocus
              maxLength={60}
              placeholder="Enter your name"
              value={customerName}
              onChange={(e) => { setCustomerName(e.target.value); setNameError(''); }}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '12px',
                border: nameError ? '1.5px solid #DC2626' : '1.5px solid #CBD5E1',
                fontSize: '1rem',
                boxSizing: 'border-box'
              }}
            />
            {nameError && (
              <div style={{ color: '#DC2626', fontSize: '0.82rem', marginTop: '6px', fontWeight: 600 }}>
                {nameError}
              </div>
            )}
            {errorMsg && (
              <div style={{ color: '#DC2626', fontSize: '0.82rem', marginTop: '6px', fontWeight: 600 }}>
                {errorMsg}
              </div>
            )}
          </div>

          <button
            type="submit"
            disabled={submitting}
            style={{
              width: '100%',
              padding: '14px',
              borderRadius: '12px',
              border: 'none',
              background: '#0A3D29',
              color: '#FFFFFF',
              fontSize: '1rem',
              fontWeight: 700,
              cursor: submitting ? 'wait' : 'pointer'
            }}
          >
            {submitting ? 'Loading Menu...' : 'Continue to Menu'}
          </button>

          <button
            type="button"
            onClick={() => setPhase('welcome')}
            style={{ width: '100%', marginTop: '10px', padding: '10px', background: 'none', border: 'none', color: '#64748B', fontWeight: 600, cursor: 'pointer' }}
          >
            Back
          </button>
        </form>
      </div>
    );
  }

  if (phase === 'confirm_table' && tableInfo) {
    const groups = tableInfo.billingGroups || [];
    const isMulti = Number(tableInfo.billingGroupCount || 1) > 1;
    const availableGroups = groups.filter((g) => g.isAvailable);
    const occupiedGroups = groups.filter((g) => g.occupancyStatus === 'OCCUPIED' || g.occupancyStatus === 'BILL_REQUESTED');
    const allOccupied = groups.length > 0 && availableGroups.length === 0;

    return (
      <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '20px', background: 'linear-gradient(180deg, #ECFDF5 0%, #F8FAFC 100%)', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ maxWidth: '420px', width: '100%', background: '#FFFFFF', borderRadius: '18px', padding: '28px 24px', boxShadow: '0 10px 30px rgba(10, 61, 41, 0.08)', border: '1px solid #D1FAE5' }}>
          <div style={{ textAlign: 'center', marginBottom: '20px' }}>
            {tableInfo.logoUrl && (
              <img src={tableInfo.logoUrl} alt={tableInfo.brandName} style={{ width: '56px', height: '56px', objectFit: 'contain', marginBottom: '8px' }} />
            )}
            <div style={{ fontSize: '0.9rem', fontWeight: 700, color: '#047857', textTransform: 'uppercase', letterSpacing: '0.05em' }}>
              Welcome to {tableInfo.brandName}
            </div>
            <h1 style={{ margin: '8px 0 6px', fontSize: '1.6rem', color: '#0F172A' }}>
              You are at Table {tableInfo.tableNumber}
            </h1>
            <p style={{ margin: 0, color: '#64748B', fontSize: '0.9rem' }}>
              Confirm your table to continue. If this is not your table, please scan the QR sticker on your table.
            </p>
          </div>

          {allOccupied ? (
            <div style={{ marginBottom: '18px', padding: '14px', borderRadius: '12px', background: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B', fontSize: '0.9rem', fontWeight: 600, textAlign: 'center' }}>
              All seating groups at this table are currently occupied. Please contact your waiter.
            </div>
          ) : isMulti ? (
            <div style={{ marginBottom: '20px' }}>
              <div style={{ fontSize: '0.85rem', fontWeight: 700, color: '#334155', marginBottom: '8px' }}>
                Select your seating group:
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {groups.map((g) => {
                  const disabled = !g.isAvailable;
                  const statusLabel = g.occupancyStatus === 'RESERVED'
                    ? 'Reserved — Awaiting Waiter Approval'
                    : g.occupancyStatus === 'OCCUPIED'
                      ? 'Occupied'
                      : g.occupancyStatus === 'BILL_REQUESTED'
                        ? 'Bill Requested'
                        : 'Available';
                  return (
                    <button
                      key={g.id}
                      type="button"
                      disabled={disabled}
                      onClick={() => setSelectedGroupId(g.id)}
                      style={{
                        padding: '12px 14px',
                        borderRadius: '10px',
                        border: selectedGroupId === g.id && !disabled ? '2px solid #0A3D29' : '1px solid #CBD5E1',
                        background: disabled ? '#F1F5F9' : (selectedGroupId === g.id ? '#ECFDF5' : '#FFFFFF'),
                        fontWeight: 700,
                        color: disabled ? '#94A3B8' : '#0F172A',
                        textAlign: 'left',
                        cursor: disabled ? 'not-allowed' : 'pointer',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center'
                      }}
                    >
                      <span>{g.displayLabel}</span>
                      <span style={{ fontSize: '0.75rem', fontWeight: 700, color: disabled ? '#B91C1C' : '#047857' }}>
                        {statusLabel}
                      </span>
                    </button>
                  );
                })}
                <button
                  type="button"
                  onClick={() => setSelectedGroupId(null)}
                  style={{
                    padding: '12px 14px',
                    borderRadius: '10px',
                    border: selectedGroupId === null ? '2px solid #0A3D29' : '1px solid #CBD5E1',
                    background: selectedGroupId === null ? '#ECFDF5' : '#FFFFFF',
                    fontWeight: 600,
                    color: '#475569',
                    textAlign: 'left',
                    cursor: 'pointer'
                  }}
                >
                  Not sure — ask waiter
                </button>
              </div>
            </div>
          ) : null}

          {errorMsg && (
            <div style={{ marginBottom: '12px', padding: '10px', borderRadius: '8px', background: '#FEF2F2', color: '#B91C1C', fontSize: '0.85rem' }}>
              {errorMsg}
            </div>
          )}

          {!allOccupied && (
            <button
              type="button"
              onClick={() => handleConfirmTable(selectedGroupId, customerName)}
              disabled={submitting}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '12px',
                border: 'none',
                background: '#0A3D29',
                color: '#FFFFFF',
                fontSize: '1rem',
                fontWeight: 700,
                cursor: submitting ? 'wait' : 'pointer'
              }}
            >
              {submitting ? 'Confirming...' : `Confirm Table ${tableInfo.tableNumber} & View Menu`}
            </button>
          )}

          {occupiedGroups.length > 0 && (
            <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px dashed #CBD5E1' }}>
              <div style={{ fontSize: '0.78rem', color: '#64748B', marginBottom: '6px', textAlign: 'center' }}>
                Already seated with an active party? Ask your waiter to link this phone:
              </div>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
                {occupiedGroups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    disabled={submitting}
                    onClick={() => handleRequestJoinGroup(g.id)}
                    style={{
                      padding: '6px 10px',
                      borderRadius: '8px',
                      border: '1px solid #CBD5E1',
                      background: '#F8FAFC',
                      color: '#334155',
                      fontSize: '0.78rem',
                      fontWeight: 700,
                      cursor: 'pointer'
                    }}
                  >
                    Join {g.displayLabel}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  const canOrder = Boolean(tableInfo?.digitalOrderingEnabled) && !Boolean(tableInfo?.browseOnlyMode);
  const filteredProducts = catalog.products.filter((p) => {
    if (activeCategoryId !== 'ALL' && p.categoryId !== activeCategoryId) return false;
    if (searchQuery.trim() && !p.name.toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return true;
  });

  const activeOrdersCount = orders.filter((o) => o.status === 'PENDING_APPROVAL' || o.status === 'REVISION_PENDING_CUSTOMER').length;
  const confirmedLabel = sessionMeta?.authorizedGroupLabel || confirmedSession?.authorizedGroupLabel || confirmedSession?.requestedGroupLabel || `Table ${tableInfo?.tableNumber}`;
  const displayName = sessionMeta?.customerName || confirmedSession?.customerName || customerName;
  const activeMenuCall = serviceCall && ['PENDING', 'ACKNOWLEDGED'].includes(serviceCall.status) ? serviceCall : null;

  return (
    <div style={{ minHeight: '100vh', background: '#F8FAFC', paddingBottom: '90px', fontFamily: 'system-ui, sans-serif' }}>
      {/* Sticky Header */}
      <header style={{ position: 'sticky', top: 0, zIndex: 20, background: '#FFFFFF', borderBottom: '1px solid #E2E8F0', padding: '12px 16px' }}>
        <div style={{ maxWidth: '720px', margin: '0 auto', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
          <div>
            <div style={{ fontWeight: 800, fontSize: '1.05rem', color: '#0A3D29' }}>
              {displayName ? (isRestoredVisit ? `Welcome back, ${displayName}!` : `Hi, ${displayName}! 👋`) : tableInfo?.brandName}
            </div>
            <div style={{ fontSize: '0.78rem', color: '#64748B' }}>
              What would you like to have today?
            </div>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: '#047857', marginTop: '2px' }}>
              {confirmedLabel}{currentBill ? ` · Bill ₹${currentBill.grandTotal}` : ''}
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            {tableInfo?.callWaiterEnabled !== false && (
              <button
                type="button"
                onClick={handleCallWaiter}
                disabled={callingWaiter}
                title="Call Waiter"
                style={{
                  padding: '8px 10px',
                  borderRadius: '999px',
                  border: '1px solid #CBD5E1',
                  background: activeMenuCall ? '#FEF3C7' : '#FFFFFF',
                  color: '#0A3D29',
                  fontWeight: 700,
                  fontSize: '0.78rem',
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '4px'
                }}
              >
                <Bell size={14} /> {activeMenuCall ? (activeMenuCall.status === 'ACKNOWLEDGED' ? 'On Way' : 'Notified') : 'Waiter'}
              </button>
            )}
            <button
              type="button"
              onClick={() => { setOrdersOpen(true); fetchOrders(guestToken); }}
              style={{
                padding: '8px 12px',
                borderRadius: '999px',
                border: '1px solid #CBD5E1',
                background: activeOrdersCount > 0 || currentBill ? '#ECFDF5' : '#FFFFFF',
                color: '#0A3D29',
                fontWeight: 700,
                fontSize: '0.82rem',
                cursor: 'pointer'
              }}
            >
              Your Orders ({orders.length})
            </button>
          </div>
        </div>

        {/* Search & Categories */}
        <div style={{ maxWidth: '720px', margin: '10px auto 0' }}>
          <div style={{ position: 'relative' }}>
            <Search size={16} color="#64748B" style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)' }} />
            <input
              type="text"
              placeholder="Search coffee, snacks, desserts..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              style={{
                width: '100%',
                padding: '10px 12px 10px 36px',
                borderRadius: '10px',
                border: '1px solid #CBD5E1',
                fontSize: '0.9rem',
                boxSizing: 'border-box'
              }}
            />
          </div>

          <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingTop: '10px', paddingBottom: '2px' }}>
            <button
              type="button"
              onClick={() => setActiveCategoryId('ALL')}
              style={{
                padding: '6px 14px',
                borderRadius: '999px',
                border: 'none',
                background: activeCategoryId === 'ALL' ? '#0A3D29' : '#E2E8F0',
                color: activeCategoryId === 'ALL' ? '#FFFFFF' : '#334155',
                fontWeight: 700,
                fontSize: '0.8rem',
                whiteSpace: 'nowrap',
                cursor: 'pointer'
              }}
            >
              All ({catalog.products.length})
            </button>
            {catalog.categories.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => setActiveCategoryId(c.id)}
                style={{
                  padding: '6px 14px',
                  borderRadius: '999px',
                  border: 'none',
                  background: activeCategoryId === c.id ? '#0A3D29' : '#E2E8F0',
                  color: activeCategoryId === c.id ? '#FFFFFF' : '#334155',
                  fontWeight: 700,
                  fontSize: '0.8rem',
                  whiteSpace: 'nowrap',
                  cursor: 'pointer'
                }}
              >
                {c.name}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main style={{ maxWidth: '720px', margin: '0 auto', padding: '14px 16px' }}>
        {!canOrder && (
          <div style={{ marginBottom: '12px', padding: '12px', borderRadius: '10px', background: '#FFFBEB', border: '1px solid #FDE68A', color: '#92400E', fontSize: '0.86rem', fontWeight: 600 }}>
            Menu is in browse-only mode. Please place your order directly with a waiter.
          </div>
        )}

        {submitNotice && (
          <div style={{ marginBottom: '12px', padding: '12px', borderRadius: '10px', background: '#ECFDF5', border: '1px solid #A7F3D0', color: '#065F46', fontSize: '0.88rem', fontWeight: 600 }}>
            {submitNotice}
          </div>
        )}

        {/* Product List */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
          {filteredProducts.map((p) => {
            const qty = cart[p.id]?.quantity || 0;
            return (
              <div
                key={p.id}
                style={{
                  display: 'flex',
                  gap: '12px',
                  padding: '12px',
                  borderRadius: '14px',
                  background: '#FFFFFF',
                  border: '1px solid #E2E8F0',
                  opacity: p.available ? 1 : 0.6
                }}
              >
                {p.imageUrl && (
                  <img
                    src={p.imageUrl}
                    alt={p.name}
                    loading="lazy"
                    style={{ width: '84px', height: '84px', borderRadius: '10px', objectFit: 'cover', flexShrink: 0 }}
                  />
                )}
                <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px' }}>
                      <strong style={{ fontSize: '0.98rem', color: '#0F172A' }}>{p.name}</strong>
                      <DietaryBadge type={p.dietaryType} />
                    </div>
                    {p.description && (
                      <p style={{ margin: '4px 0 0', fontSize: '0.8rem', color: '#64748B', lineHeight: 1.35 }}>
                        {p.description}
                      </p>
                    )}
                  </div>

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px' }}>
                    <strong style={{ fontSize: '1rem', color: '#0A3D29' }}>₹{p.price}</strong>
                    {!p.available ? (
                      <span style={{ fontSize: '0.78rem', fontWeight: 700, color: '#DC2626', background: '#FEF2F2', padding: '4px 10px', borderRadius: '8px' }}>
                        Sold Out
                      </span>
                    ) : canOrder ? (
                      qty === 0 ? (
                        <button
                          type="button"
                          onClick={() => updateQty(p, 1)}
                          style={{
                            padding: '6px 16px',
                            borderRadius: '8px',
                            border: '1px solid #0A3D29',
                            background: '#ECFDF5',
                            color: '#0A3D29',
                            fontWeight: 700,
                            fontSize: '0.85rem',
                            cursor: 'pointer'
                          }}
                        >
                          + Add
                        </button>
                      ) : (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '10px', background: '#0A3D29', color: '#FFFFFF', borderRadius: '8px', padding: '4px 8px' }}>
                          <button type="button" onClick={() => updateQty(p, -1)} aria-label="Decrease" style={{ background: 'none', border: 'none', color: '#FFFFFF', cursor: 'pointer', display: 'flex' }}>
                            <Minus size={15} />
                          </button>
                          <strong style={{ fontSize: '0.9rem', minWidth: '16px', textAlign: 'center' }}>{qty}</strong>
                          <button type="button" onClick={() => updateQty(p, 1)} aria-label="Increase" style={{ background: 'none', border: 'none', color: '#FFFFFF', cursor: 'pointer', display: 'flex' }}>
                            <Plus size={15} />
                          </button>
                        </div>
                      )
                    ) : null}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </main>

      {/* Sticky Bottom Cart Bar */}
      {canOrder && cartCount > 0 && (
        <div style={{ position: 'fixed', bottom: '14px', left: '16px', right: '16px', zIndex: 30, maxWidth: '688px', margin: '0 auto' }}>
          <button
            type="button"
            onClick={() => setCartOpen(true)}
            style={{
              width: '100%',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '14px 18px',
              borderRadius: '14px',
              border: 'none',
              background: '#0A3D29',
              color: '#FFFFFF',
              boxShadow: '0 8px 24px rgba(10, 61, 41, 0.25)',
              cursor: 'pointer'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <ShoppingBag size={20} />
              <strong>{cartCount} {cartCount === 1 ? 'item' : 'items'} · ₹{cartTotal.toFixed(2)}</strong>
            </div>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontWeight: 700 }}>
              View Cart <ChevronRight size={18} />
            </span>
          </button>
        </div>
      )}

      {/* Cart & Place Order Sheet */}
      {cartOpen && (
        <div onClick={() => setCartOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.5)', zIndex: 50, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: '#FFFFFF', width: '100%', maxWidth: '540px', borderTopLeftRadius: '18px', borderTopRightRadius: '18px', padding: '20px', maxHeight: '85vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <h3 style={{ margin: 0 }}>Your Order — {confirmedLabel}</h3>
              <button type="button" onClick={() => setCartOpen(false)} style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer' }}>✕</button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '14px' }}>
              {cartItems.map(({ product, quantity }) => (
                <div key={product.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', paddingBottom: '8px', borderBottom: '1px solid #F1F5F9' }}>
                  <div>
                    <strong>{product.name}</strong>
                    <div style={{ fontSize: '0.8rem', color: '#64748B' }}>₹{product.price} × {quantity}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <button type="button" onClick={() => updateQty(product, -1)} style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #CBD5E1', background: '#FFFFFF' }}>−</button>
                    <strong>{quantity}</strong>
                    <button type="button" onClick={() => updateQty(product, 1)} style={{ padding: '4px 10px', borderRadius: '6px', border: '1px solid #CBD5E1', background: '#FFFFFF' }}>+</button>
                  </div>
                </div>
              ))}
            </div>
            <div style={{ marginBottom: '14px' }}>
              <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 700, marginBottom: '4px' }}>Special Instructions (optional)</label>
              <input
                type="text"
                placeholder="e.g. Less sugar, no ice, extra spicy..."
                value={specialInstructions}
                onChange={(e) => setSpecialInstructions(e.target.value)}
                style={{ width: '100%', padding: '10px', borderRadius: '8px', border: '1px solid #CBD5E1', boxSizing: 'border-box' }}
              />
            </div>
            {submitError && (
              <div style={{ marginBottom: '12px', padding: '10px', borderRadius: '8px', background: '#FEF2F2', color: '#B91C1C', fontSize: '0.85rem' }}>
                {submitError}
              </div>
            )}
            <button
              type="button"
              disabled={submitting || cartItems.length === 0}
              onClick={handlePlaceOrder}
              style={{
                width: '100%',
                padding: '14px',
                borderRadius: '12px',
                border: 'none',
                background: '#0A3D29',
                color: '#FFFFFF',
                fontSize: '1rem',
                fontWeight: 700,
                cursor: submitting ? 'wait' : 'pointer'
              }}
            >
              {submitting ? 'Sending to Waiter...' : `Place Order · ₹${cartTotal.toFixed(2)}`}
            </button>
          </div>
        </div>
      )}

      {/* Customer Order Tracking Sheet */}
      {ordersOpen && (
        <div onClick={() => setOrdersOpen(false)} style={{ position: 'fixed', inset: 0, background: 'rgba(15, 23, 42, 0.5)', zIndex: 50, display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ background: '#FFFFFF', width: '100%', maxWidth: '540px', borderTopLeftRadius: '18px', borderTopRightRadius: '18px', padding: '20px', maxHeight: '85vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <div>
                <h3 style={{ margin: 0 }}>Your Orders — {confirmedLabel}</h3>
                {isRestoredVisit && (
                  <div style={{ fontSize: '0.8rem', color: '#047857', fontWeight: 700 }}>
                    Welcome back — {confirmedLabel}
                  </div>
                )}
              </div>
              <button type="button" onClick={() => setOrdersOpen(false)} style={{ background: 'none', border: 'none', fontSize: '1.2rem', cursor: 'pointer' }}>✕</button>
            </div>

            {currentBill && currentBill.items && currentBill.items.length > 0 && (
              <div style={{ marginBottom: '16px', padding: '14px', borderRadius: '12px', background: '#ECFDF5', border: '1px solid #A7F3D0' }}>
                <div style={{ fontSize: '0.85rem', fontWeight: 800, color: '#065F46', marginBottom: '8px' }}>
                  Current Orders ({currentBill.groupLabel})
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.88rem', color: '#0F172A' }}>
                  {currentBill.items.map((it) => (
                    <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>{it.productName} × {it.quantity}</span>
                      <strong>₹{it.lineTotal}</strong>
                    </div>
                  ))}
                </div>
                <div style={{ marginTop: '10px', paddingTop: '8px', borderTop: '1px dashed #6EE7B7', display: 'flex', justifyContent: 'space-between', fontWeight: 800, color: '#065F46', fontSize: '1rem' }}>
                  <span>Current Bill</span>
                  <span>₹{currentBill.grandTotal}</span>
                </div>
              </div>
            )}

            {orders.length === 0 && !currentBill ? (
              <p style={{ color: '#64748B', textAlign: 'center', padding: '24px 0' }}>You have not placed any orders yet.</p>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {orders.map((ord) => {
                  const st = STATUS_DISPLAY[ord.status] || STATUS_DISPLAY.PENDING_APPROVAL;
                  const StIcon = st.Icon;
                  return (
                    <div key={ord.id} style={{ border: `1px solid ${st.border}`, background: st.bg, borderRadius: '12px', padding: '14px' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontWeight: 800, color: st.color, fontSize: '0.88rem' }}>
                          <StIcon size={16} /> {st.label}
                        </span>
                        <strong>₹{ord.totalAmount}</strong>
                      </div>
                      {ord.status === 'PENDING_APPROVAL' && (
                        <p style={{ margin: '0 0 8px', fontSize: '0.82rem', color: '#92400E' }}>
                          Your order request has been sent to the waiter. Please wait for confirmation.
                        </p>
                      )}
                      {ord.status === 'APPROVED' && (
                        <p style={{ margin: '0 0 8px', fontSize: '0.82rem', color: '#065F46', fontWeight: 600 }}>
                          Your order has been accepted and sent to the kitchen.
                        </p>
                      )}
                      {ord.status === 'REJECTED' && ord.rejectionReason && (
                        <p style={{ margin: '0 0 8px', fontSize: '0.82rem', color: '#991B1B' }}>
                          Reason: {ord.rejectionReason}
                        </p>
                      )}
                      {ord.status === 'REVISION_PENDING_CUSTOMER' && (
                        <p style={{ margin: '0 0 8px', fontSize: '0.82rem', color: '#1E40AF', fontWeight: 600 }}>
                          Waiter updated your order{ord.waiterNotes ? `: "${ord.waiterNotes}"` : '.'} Please confirm below.
                        </p>
                      )}
                      <div style={{ fontSize: '0.84rem', color: '#1E293B' }}>
                        {ord.items.map((it) => (
                          <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <span>{it.quantity} × {it.productName}</span>
                            <span>₹{it.lineTotal}</span>
                          </div>
                        ))}
                      </div>
                      {(ord.status === 'PENDING_APPROVAL' || ord.status === 'REVISION_PENDING_CUSTOMER') && (
                        <div style={{ display: 'flex', gap: '8px', marginTop: '10px' }}>
                          {ord.status === 'REVISION_PENDING_CUSTOMER' && (
                            <button
                              type="button"
                              onClick={() => handleConfirmRevision(ord.id)}
                              style={{ flex: 1, padding: '8px', borderRadius: '8px', border: 'none', background: '#0A3D29', color: '#FFFFFF', fontWeight: 700, cursor: 'pointer' }}
                            >
                              Accept Revised Order
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleCancelOrder(ord.id)}
                            style={{ padding: '8px 12px', borderRadius: '8px', border: '1px solid #CBD5E1', background: '#FFFFFF', color: '#475569', fontWeight: 600, cursor: 'pointer' }}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              onClick={() => setOrdersOpen(false)}
              style={{
                width: '100%',
                marginTop: '16px',
                padding: '12px',
                borderRadius: '10px',
                border: 'none',
                background: '#0A3D29',
                color: '#FFFFFF',
                fontWeight: 700,
                cursor: 'pointer'
              }}
            >
              Order More Items
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
