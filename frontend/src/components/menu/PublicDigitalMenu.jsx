import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { api, generateUUID } from '../../services/api';
import { RealtimeClient } from '../../services/realtime';
import {
  Search,
  ShoppingBag,
  CheckCircle2,
  Clock,
  XCircle,
  AlertTriangle,
  Plus,
  Minus,
  ChevronRight,
  Utensils,
  Bell,
  User,
  X,
  ArrowLeft,
  Sparkles,
  RefreshCw
} from 'lucide-react';

const THEME = {
  bg: '#F7F6F4',
  surface: '#FFFFFF',
  surfaceSoft: '#EFECE6',
  primary: '#125C32',
  primaryDark: '#1D342E',
  espresso: '#111D18',
  muted: '#5A6B62',
  brass: '#2C4C3F',
  border: '#E6EAE4'
};

const STATUS_DISPLAY = {
  PENDING_APPROVAL: {
    label: 'Waiting for waiter approval',
    bg: '#FEF9EE',
    color: '#9A6714',
    border: '#F3DFB6',
    Icon: Clock
  },
  REVISION_PENDING_CUSTOMER: {
    label: 'Confirm waiter changes',
    bg: '#EFF6FF',
    color: '#1D4ED8',
    border: '#BFDBFE',
    Icon: AlertTriangle
  },
  APPROVED: {
    label: 'Approved',
    bg: '#ECFDF5',
    color: '#174D38',
    border: '#A7F3D0',
    Icon: CheckCircle2
  },
  COMPLETED: {
    label: 'Completed / Settled',
    bg: '#F4EFE6',
    color: '#2C1D18',
    border: '#E0D6C5',
    Icon: CheckCircle2
  },
  SETTLED: {
    label: 'Completed / Settled',
    bg: '#F4EFE6',
    color: '#2C1D18',
    border: '#E0D6C5',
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
    bg: '#F4EFE6',
    color: '#6E6259',
    border: '#E0D6C5',
    Icon: XCircle
  },
  EXPIRED: {
    label: 'Expired',
    bg: '#F4EFE6',
    color: '#6E6259',
    border: '#E0D6C5',
    Icon: Clock
  }
};

function DietaryBadge({ type }) {
  if (!type || type === 'NONE') return null;
  const isVeg = type === 'VEG' || type === 'VEGAN';
  const color = isVeg ? '#15803D' : type === 'EGG' ? '#B45309' : '#B91C1C';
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

function resolveServiceCallStatusText(call, callingNow) {
  if (callingNow) return 'Calling waiter...';
  if (!call) return null;
  if (call.status === 'PENDING') return 'Waiter notified.';
  if (call.status === 'ACKNOWLEDGED') return 'Request acknowledged.';
  if (call.status === 'RESOLVED' || call.status === 'COMPLETED') return 'Request completed.';
  return null;
}

export function PublicDigitalMenu({ tableToken }) {
  const storageKey = `8it_qr_guest_${tableToken}`;
  const callStorageKey = `8it_qr_call_${tableToken}`;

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
  const readStoredCallId = () => {
    try { return localStorage.getItem(callStorageKey) || null; } catch { return null; }
  };
  const writeStoredCallId = (id) => {
    try {
      if (id) localStorage.setItem(callStorageKey, id);
      else localStorage.removeItem(callStorageKey);
    } catch { /* ignore */ }
  };

  // Phases: 'loading' | 'error' | 'welcome' | 'confirm_table' | 'menu' | 'order_confirmed'
  const [phase, setPhase] = useState('loading');
  const [errorMsg, setErrorMsg] = useState('');

  const [tableInfo, setTableInfo] = useState(null);
  const [guestToken, setGuestToken] = useState(() => readStoredToken());
  const [confirmedSession, setConfirmedSession] = useState(null);
  const [selectedGroupId, setSelectedGroupId] = useState(null);
  const [customerName, setCustomerName] = useState('');

  const [catalog, setCatalog] = useState({ categories: [], products: [] });
  const [activeCategoryId, setActiveCategoryId] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [cart, setCart] = useState({}); // { productId: { product, quantity, notes } }
  const [specialInstructions, setSpecialInstructions] = useState('');

  const [detailProduct, setDetailProduct] = useState(null);
  const [detailQty, setDetailQty] = useState(1);
  const [detailNotes, setDetailNotes] = useState('');

  const [cartOpen, setCartOpen] = useState(false);
  const [ordersOpen, setOrdersOpen] = useState(false);
  const [ordersData, setOrdersData] = useState({ session: null, currentBill: null, orders: [] });
  const [lastPlacedOrder, setLastPlacedOrder] = useState(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [nameError, setNameError] = useState('');

  const [callingWaiter, setCallingWaiter] = useState(false);
  const [serviceCall, setServiceCall] = useState(null);
  const [callError, setCallError] = useState('');
  const [visitSettled, setVisitSettled] = useState(false);
  const [isGuestWsConnected, setIsGuestWsConnected] = useState(false);

  const orderIdemKeyRef = useRef(null);

  const fetchOrders = useCallback(async (tok = guestToken) => {
    if (!tok) return;
    try {
      const res = await api.publicMenu.getSession(tableToken, tok);
      if (res?.data) {
        setOrdersData(res.data);
        setVisitSettled(false);
      }
    } catch (err) {
      if (err?.code === 'SESSION_CLOSED' || err?.code === 'GUEST_SESSION_INVALID' || err?.status === 401) {
        setVisitSettled(true);
        writeStoredToken(null);
        writeStoredCallId(null);
        setGuestToken(null);
        setServiceCall(null);
      }
    }
  }, [tableToken, guestToken]);

  // Parallel initial load: resolve table + preload public catalog + check active service call
  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        const storedTok = readStoredToken();
        const storedCallId = readStoredCallId();

        const [tableRes, catRes, scRes] = await Promise.all([
          api.publicMenu.resolveTable(tableToken, storedTok),
          api.publicMenu.getCatalog(tableToken).catch(() => null),
          api.publicMenu.getActiveServiceCall(tableToken, storedTok, storedCallId).catch(() => null)
        ]);
        if (!mounted) return;

        const info = tableRes.data;
        setTableInfo(info);
        if (catRes?.data) {
          setCatalog(catRes.data);
        }

        if (info.restoredSession) {
          const restored = info.restoredSession;
          setGuestToken(restored.guestToken);
          setConfirmedSession(restored);
          if (restored.customerName) setCustomerName(restored.customerName);
          setSelectedGroupId(restored.authorizedBillingGroupId || restored.requestedBillingGroupId || null);
          writeStoredToken(restored.guestToken);
          fetchOrders(restored.guestToken);
        } else {
          if (storedTok) {
            writeStoredToken(null);
            setGuestToken(null);
          }
          const availGroups = (info.billingGroups || []).filter((g) => g.isAvailable);
          if (availGroups[0]) {
            setSelectedGroupId(availGroups[0].id);
          } else if (info.billingGroups?.[0]) {
            setSelectedGroupId(info.billingGroups[0].id);
          }
        }

        if (scRes?.data) {
          setServiceCall(scRes.data);
          if (['RESOLVED', 'EXPIRED', 'COMPLETED'].includes(scRes.data.status)) {
            writeStoredCallId(null);
          }
        }

        setPhase('welcome');
      } catch (err) {
        if (!mounted) return;
        setErrorMsg(err?.message || 'Unable to load table menu. Please scan the table QR code again.');
        setPhase('error');
      }
    })();
    return () => { mounted = false; };
  }, [tableToken]);

  // Guest-scoped WebSocket connection for instant order, service-call, and settlement updates
  useEffect(() => {
    if (!guestToken || visitSettled) {
      setIsGuestWsConnected(false);
      return undefined;
    }

    const client = new RealtimeClient({
      fetchTicket: () => api.publicMenu.realtimeTicket(tableToken, guestToken),
      fetchEventsSince: (sinceSeq) => api.publicMenu.realtimeEvents(tableToken, guestToken, sinceSeq, 200)
    });

    const unsubStatus = client.onStatusChange((st) => {
      setIsGuestWsConnected(st === 'connected');
    });

    const unsubEvents = client.subscribe(
      ['digital_order.updated', 'service_call.updated', 'order.updated', 'menu.availability_changed', 'realtime.resync'],
      (evt) => {
        if (evt.type === 'digital_order.updated' || evt.type === 'realtime.resync') {
          fetchOrders(guestToken);
        }
        if (evt.type === 'service_call.updated') {
          const p = evt.payload || {};
          if (p.id && p.status) {
            setServiceCall((prev) => (prev && prev.id !== p.id ? prev : { ...(prev || {}), ...p }));
            if (['RESOLVED', 'EXPIRED', 'COMPLETED'].includes(p.status)) {
              writeStoredCallId(null);
            }
          } else {
            api.publicMenu.getActiveServiceCall(tableToken, guestToken, p.id || null)
              .then((r) => r?.data && setServiceCall(r.data))
              .catch(() => {});
          }
        }
        if (evt.type === 'order.updated') {
          const st = String(evt.payload?.status || '').toUpperCase();
          if (st === 'CLOSED' || st === 'SETTLED' || st === 'CANCELLED') {
            setVisitSettled(true);
            writeStoredToken(null);
            writeStoredCallId(null);
            setGuestToken(null);
            setServiceCall(null);
            setOrdersData((prev) => ({
              ...prev,
              orders: (prev.orders || []).map((o) =>
                o.status === 'APPROVED' ? { ...o, status: 'COMPLETED' } : o
              )
            }));
          } else {
            fetchOrders(guestToken);
          }
        }
        if (evt.type === 'menu.availability_changed') {
          api.publicMenu.getCatalog(tableToken)
            .then((catRes) => catRes?.data && setCatalog(catRes.data))
            .catch(() => {});
        }
      }
    );

    client.connect({ companyId: tableToken, userId: guestToken, roleCode: 'CUSTOMER' });

    const onVis = () => {
      client.handleVisibilityChange(document.hidden);
      if (!document.hidden) {
        fetchOrders(guestToken);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVis);
    }

    return () => {
      unsubStatus();
      unsubEvents();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVis);
      }
      client.disconnect();
    };
  }, [tableToken, guestToken, visitSettled, fetchOrders]);

  // Bounded fallback polling ONLY when WebSocket is disconnected
  useEffect(() => {
    if (isGuestWsConnected) return undefined;
    if (!serviceCall || !['PENDING', 'ACKNOWLEDGED'].includes(serviceCall.status)) return undefined;
    const timer = setInterval(async () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await api.publicMenu.getActiveServiceCall(tableToken, guestToken, serviceCall.id);
        if (res?.data) {
          setServiceCall(res.data);
          if (['RESOLVED', 'EXPIRED', 'COMPLETED'].includes(res.data.status)) {
            writeStoredCallId(null);
          }
        }
      } catch { /* ignore */ }
    }, 8000);
    return () => clearInterval(timer);
  }, [isGuestWsConnected, serviceCall, tableToken, guestToken]);

  const hasPendingOrder = useMemo(
    () => (ordersData.orders || []).some((o) => ['PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER', 'APPROVED'].includes(o.status)),
    [ordersData.orders]
  );
  useEffect(() => {
    if (isGuestWsConnected) return undefined;
    if (!guestToken || (!ordersOpen && !hasPendingOrder && phase !== 'order_confirmed')) return undefined;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && !document.hidden) {
        fetchOrders(guestToken);
      }
    }, 8000);
    return () => clearInterval(timer);
  }, [isGuestWsConnected, guestToken, ordersOpen, hasPendingOrder, phase, fetchOrders]);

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
      }
    } catch (err) {
      setCallError(err?.message || 'Could not reach waiter. Please try again.');
    } finally {
      setCallingWaiter(false);
    }
  };

  const ensureCatalogLoaded = async () => {
    if ((catalog.products || []).length > 0) return;
    try {
      const catRes = await api.publicMenu.getCatalog(tableToken);
      if (catRes?.data) setCatalog(catRes.data);
    } catch { /* ignore */ }
  };

  const handleViewMenuClick = async () => {
    setErrorMsg('');
    await ensureCatalogLoaded();
    if (Number(tableInfo?.billingGroupCount || 1) > 1 && !confirmedSession) {
      setPhase('confirm_table');
    } else {
      setPhase('menu');
    }
  };

  const handleConfirmTableGroup = async (groupId) => {
    setSelectedGroupId(groupId);
    setPhase('menu');
  };

  const addToCart = (product, qtyDelta = 1, notes = null) => {
    if (!product || product.isInStock === false) return;
    orderIdemKeyRef.current = null; // Cart mutated -> fresh idempotency key on next submit
    setCart((prev) => {
      const existing = prev[product.id];
      const nextQty = (existing?.quantity || 0) + qtyDelta;
      if (nextQty <= 0) {
        const copy = { ...prev };
        delete copy[product.id];
        return copy;
      }
      return {
        ...prev,
        [product.id]: {
          product,
          quantity: nextQty,
          notes: notes !== null ? notes : (existing?.notes || '')
        }
      };
    });
  };

  const cartItems = useMemo(() => Object.values(cart), [cart]);
  const cartCount = useMemo(() => cartItems.reduce((sum, it) => sum + it.quantity, 0), [cartItems]);
  const cartTotal = useMemo(
    () => cartItems.reduce((sum, it) => sum + Number(it.product.price || it.product.base_price || 0) * it.quantity, 0),
    [cartItems]
  );

  const filteredProducts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return (catalog.products || []).filter((p) => {
      if (activeCategoryId !== 'ALL' && p.categoryId !== activeCategoryId && p.category_id !== activeCategoryId) {
        return false;
      }
      if (q) {
        const hay = `${p.name || ''} ${p.description || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [catalog.products, activeCategoryId, searchQuery]);

  const handlePlaceOrder = async () => {
    if (submitting || cartItems.length === 0) return;
    const cleanedName = customerName.replace(/\s+/g, ' ').trim();
    if (tableInfo?.requireCustomerName && !cleanedName) {
      setNameError('Please enter your name so our waiter can serve you.');
      return;
    }
    setNameError('');
    setSubmitError('');
    setSubmitting(true);

    try {
      let activeTok = guestToken;
      if (!activeTok) {
        const confRes = await api.publicMenu.confirmTable(
          tableToken,
          {
            customerName: cleanedName || null,
            requestedBillingGroupId: selectedGroupId
          },
          null
        );
        const sess = confRes.data;
        activeTok = sess.guestToken;
        setGuestToken(activeTok);
        setConfirmedSession(sess);
        writeStoredToken(activeTok);
      }

      if (!orderIdemKeyRef.current) {
        orderIdemKeyRef.current = generateUUID();
      }

      const payload = {
        requestedBillingGroupId: selectedGroupId,
        items: cartItems.map((it) => ({
          productId: it.product.id,
          quantity: it.quantity,
          notes: it.notes || ''
        })),
        specialInstructions: specialInstructions.trim(),
        idempotencyKey: orderIdemKeyRef.current
      };

      const orderRes = await api.publicMenu.submitOrder(tableToken, activeTok, payload);
      const created = orderRes?.data;
      setLastPlacedOrder(created);
      if (created?.id) {
        setVisitSettled(false);
        setOrdersData((prev) => ({
          ...prev,
          orders: [created, ...(prev.orders || []).filter((o) => o.id !== created.id)]
        }));
      }
      setCart({});
      setSpecialInstructions('');
      orderIdemKeyRef.current = null;
      setCartOpen(false);
      setPhase('order_confirmed');
      fetchOrders(activeTok);
    } catch (err) {
      // Preserve cart contents on failure!
      setSubmitError(err?.message || 'Unable to place order right now. Your cart has been saved.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRevision = async (requestId) => {
    if (!guestToken) return;
    try {
      await api.publicMenu.confirmRevision(tableToken, guestToken, requestId);
      await fetchOrders(guestToken);
    } catch { /* ignore */ }
  };

  const handleCancelOrder = async (requestId) => {
    if (!guestToken) return;
    try {
      await api.publicMenu.cancelOrder(tableToken, guestToken, requestId);
      await fetchOrders(guestToken);
    } catch { /* ignore */ }
  };

  const activeGroupLabel = useMemo(() => {
    const groups = tableInfo?.billingGroups || [];
    const match = groups.find((g) => g.id === selectedGroupId);
    return match?.displayLabel || `Table ${tableInfo?.tableNumber || ''}`;
  }, [tableInfo, selectedGroupId]);

  const serviceStatusText = resolveServiceCallStatusText(serviceCall, callingWaiter);

  // ==================== LOADING & ERROR ====================
  if (phase === 'loading') {
    return (
      <div style={{ minHeight: '100vh', background: THEME.bg, padding: '24px', fontFamily: "'Inter', system-ui, sans-serif" }}>
        <div style={{ maxWidth: '460px', margin: '48px auto', background: THEME.surface, borderRadius: '20px', padding: '28px', border: `1px solid ${THEME.border}` }}>
          <div style={{ height: '16px', width: '40%', background: THEME.surfaceSoft, borderRadius: '8px', marginBottom: '16px' }} />
          <div style={{ height: '32px', width: '75%', background: THEME.surfaceSoft, borderRadius: '10px', marginBottom: '20px' }} />
          <div style={{ height: '48px', width: '100%', background: THEME.surfaceSoft, borderRadius: '12px', marginBottom: '12px' }} />
          <div style={{ height: '48px', width: '100%', background: THEME.surfaceSoft, borderRadius: '12px' }} />
        </div>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div style={{ minHeight: '100vh', background: THEME.bg, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '24px', fontFamily: "'Inter', system-ui, sans-serif" }}>
        <div style={{ maxWidth: '420px', width: '100%', background: THEME.surface, borderRadius: '20px', padding: '28px', textAlign: 'center', border: `1px solid ${THEME.border}` }}>
          <AlertTriangle size={36} color="#B91C1C" style={{ margin: '0 auto 12px' }} />
          <h2 style={{ margin: '0 0 8px', color: THEME.espresso, fontSize: '1.2rem' }}>Table QR Unavailable</h2>
          <p style={{ margin: '0 0 20px', color: THEME.muted, fontSize: '0.9rem', lineHeight: 1.5 }}>{errorMsg}</p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ width: '100%', padding: '12px', borderRadius: '12px', border: 'none', background: THEME.primary, color: '#fff', fontWeight: 600, cursor: 'pointer' }}
          >
            Try Again
          </button>
        </div>
      </div>
    );
  }

  // ==================== SCREEN 1: WELCOME ====================
  if (phase === 'welcome') {
    return (
      <div style={{ minHeight: '100vh', background: THEME.bg, color: THEME.espresso, fontFamily: "'Inter', system-ui, sans-serif", display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '24px 20px' }}>
        <div style={{ maxWidth: '460px', width: '100%', margin: '24px auto 0' }}>
          <div style={{ background: THEME.surface, borderRadius: '24px', padding: '28px 24px', border: `1px solid ${THEME.border}`, boxShadow: '0 12px 32px rgba(23, 77, 56, 0.06)' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '20px' }}>
              <span style={{ fontSize: '0.75rem', letterSpacing: '0.12em', textTransform: 'uppercase', fontWeight: 700, color: THEME.brass }}>
                Seri&apos;s Hub &amp; 8it Cafe
              </span>
              <span style={{ fontSize: '0.8rem', fontWeight: 700, padding: '5px 12px', borderRadius: '999px', background: THEME.surfaceSoft, color: THEME.primary }}>
                Table {tableInfo?.tableNumber}
              </span>
            </div>

            <h1 style={{ margin: '0 0 10px', fontSize: '1.75rem', fontWeight: 700, lineHeight: 1.2, color: THEME.espresso, fontFamily: 'Georgia, serif' }}>
              Crafted Coffee &amp; Kitchen
            </h1>
            <p style={{ margin: '0 0 24px', fontSize: '0.95rem', color: THEME.muted, lineHeight: 1.5 }}>
              Browse our fresh menu and place your order directly from your table.
            </p>

            {serviceStatusText && (
              <div data-testid="service-call-status" style={{ marginBottom: '14px', padding: '10px 14px', borderRadius: '12px', background: '#ECFDF5', border: '1px solid #A7F3D0', color: THEME.primary, fontSize: '0.85rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '8px' }}>
                <CheckCircle2 size={16} />
                <span>{serviceStatusText}</span>
              </div>
            )}
            {callError && (
              <div style={{ marginBottom: '14px', padding: '10px 14px', borderRadius: '12px', background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: '0.85rem' }}>
                {callError}
              </div>
            )}

            <button
              type="button"
              data-testid="qr-view-menu-btn"
              onClick={handleViewMenuClick}
              style={{
                width: '100%',
                padding: '15px 18px',
                borderRadius: '14px',
                border: 'none',
                background: THEME.primary,
                color: '#FFFFFF',
                fontSize: '1rem',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                cursor: 'pointer',
                marginBottom: '12px'
              }}
            >
              <Utensils size={18} />
              <span>View Menu</span>
              <ChevronRight size={18} />
            </button>

            <button
              type="button"
              data-testid="qr-call-waiter-btn"
              disabled={callingWaiter}
              onClick={handleCallWaiter}
              style={{
                width: '100%',
                padding: '13px 18px',
                borderRadius: '14px',
                border: `1.5px solid ${THEME.border}`,
                background: THEME.surface,
                color: THEME.espresso,
                fontSize: '0.95rem',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '8px',
                cursor: callingWaiter ? 'not-allowed' : 'pointer'
              }}
            >
              <Bell size={17} color={THEME.brass} />
              <span>{callingWaiter ? 'Calling waiter...' : 'Call Waiter'}</span>
            </button>
          </div>
        </div>
        <div style={{ textAlign: 'center', fontSize: '0.75rem', color: THEME.muted, paddingTop: '24px' }}>
          Table service with waiter confirmation
        </div>
      </div>
    );
  }

  // ==================== SCREEN 2: TABLE / BILLING GROUP CONFIRMATION ====================
  if (phase === 'confirm_table') {
    const groups = tableInfo?.billingGroups || [];
    return (
      <div style={{ minHeight: '100vh', background: THEME.bg, color: THEME.espresso, fontFamily: "'Inter', system-ui, sans-serif", padding: '24px 20px' }}>
        <div style={{ maxWidth: '460px', margin: '16px auto' }}>
          <button
            type="button"
            onClick={() => setPhase('welcome')}
            style={{ background: 'none', border: 'none', color: THEME.muted, display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.9rem', fontWeight: 600, cursor: 'pointer', marginBottom: '16px', padding: 0 }}
          >
            <ArrowLeft size={16} /> Back
          </button>

          <div style={{ background: THEME.surface, borderRadius: '22px', padding: '24px', border: `1px solid ${THEME.border}` }}>
            <h2 style={{ margin: '0 0 8px', fontSize: '1.35rem', fontFamily: 'Georgia, serif', color: THEME.espresso }}>
              Select Your Seat / Group
            </h2>
            <p style={{ margin: '0 0 20px', fontSize: '0.9rem', color: THEME.muted, lineHeight: 1.5 }}>
              Table {tableInfo?.tableNumber} supports separate bills. Choose your group before ordering.
            </p>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              {groups.map((grp) => {
                const isSelected = selectedGroupId === grp.id;
                return (
                  <button
                    key={grp.id}
                    type="button"
                    data-testid={`select-group-${grp.groupSuffix || grp.groupCode || grp.groupIndex}`}
                    onClick={() => handleConfirmTableGroup(grp.id)}
                    style={{
                      width: '100%',
                      padding: '15px 16px',
                      borderRadius: '14px',
                      border: `1.5px solid ${isSelected ? THEME.primary : THEME.border}`,
                      background: isSelected ? '#F2F8F5' : THEME.surface,
                      color: THEME.espresso,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      cursor: 'pointer',
                      textAlign: 'left'
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, fontSize: '1rem' }}>{grp.displayLabel}</div>
                      <div style={{ fontSize: '0.8rem', color: THEME.muted }}>
                        {grp.isAvailable ? 'Available for your order' : 'Currently occupied'}
                      </div>
                    </div>
                    <ChevronRight size={18} color={THEME.primary} />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ==================== SCREEN 6: ORDER CONFIRMATION ====================
  if (phase === 'order_confirmed') {
    const st = STATUS_DISPLAY[lastPlacedOrder?.status] || STATUS_DISPLAY.PENDING_APPROVAL;
    return (
      <div style={{ minHeight: '100vh', background: THEME.bg, color: THEME.espresso, fontFamily: "'Inter', system-ui, sans-serif", padding: '24px 20px', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <div style={{ maxWidth: '440px', width: '100%', background: THEME.surface, borderRadius: '24px', padding: '28px 24px', border: `1px solid ${THEME.border}`, textAlign: 'center' }}>
          <div style={{ width: '56px', height: '56px', borderRadius: '50%', background: '#ECFDF5', color: THEME.primary, display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}>
            <CheckCircle2 size={30} />
          </div>
          <h2 style={{ margin: '0 0 8px', fontSize: '1.4rem', fontFamily: 'Georgia, serif' }}>Order Successfully Sent</h2>
          <p style={{ margin: '0 0 18px', fontSize: '0.92rem', color: THEME.muted }}>
            Serving <strong>{activeGroupLabel}</strong>
          </p>

          <div style={{ padding: '12px 14px', borderRadius: '12px', background: st.bg, border: `1px solid ${st.border}`, color: st.color, fontWeight: 600, fontSize: '0.88rem', marginBottom: '20px' }}>
            Status: {st.label}
          </div>

          <button
            type="button"
            onClick={() => { setPhase('menu'); setOrdersOpen(true); }}
            style={{ width: '100%', padding: '14px', borderRadius: '12px', border: 'none', background: THEME.primary, color: '#fff', fontWeight: 600, fontSize: '0.95rem', cursor: 'pointer', marginBottom: '10px' }}
          >
            View Your Orders
          </button>
          <button
            type="button"
            onClick={() => setPhase('menu')}
            style={{ width: '100%', padding: '13px', borderRadius: '12px', border: `1.5px solid ${THEME.border}`, background: THEME.surface, color: THEME.espresso, fontWeight: 600, fontSize: '0.95rem', cursor: 'pointer' }}
          >
            Continue Browsing
          </button>
        </div>
      </div>
    );
  }

  // ==================== SCREEN 3: DIGITAL MENU ====================
  return (
    <div style={{ minHeight: '100vh', background: THEME.bg, color: THEME.espresso, fontFamily: "'Inter', system-ui, sans-serif", paddingBottom: '104px' }}>
      {/* Compact Sticky Header */}
      <header style={{ position: 'sticky', top: 0, zIndex: 30, background: 'rgba(251, 248, 243, 0.96)', backdropFilter: 'blur(8px)', borderBottom: `1px solid ${THEME.border}`, padding: '12px 16px' }}>
        <div style={{ maxWidth: '640px', margin: '0 auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', marginBottom: '10px' }}>
            <div>
              <div style={{ fontSize: '1rem', fontWeight: 700, fontFamily: 'Georgia, serif', color: THEME.espresso }}>
                Seri&apos;s Hub &amp; 8it Cafe
              </div>
              <div style={{ fontSize: '0.78rem', color: THEME.muted }}>
                {activeGroupLabel}{customerName ? ` · ${customerName}` : ''}
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <button
                type="button"
                data-testid="menu-call-waiter-btn"
                disabled={callingWaiter}
                onClick={handleCallWaiter}
                style={{
                  padding: '7px 11px',
                  borderRadius: '999px',
                  border: `1px solid ${THEME.border}`,
                  background: THEME.surface,
                  color: THEME.espresso,
                  fontSize: '0.78rem',
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  cursor: 'pointer'
                }}
              >
                <Bell size={14} color={THEME.brass} />
                <span>{callingWaiter ? 'Calling...' : 'Call Waiter'}</span>
              </button>

              {guestToken && (
                <button
                  type="button"
                  data-testid="your-orders-btn"
                  onClick={() => { setOrdersOpen(true); fetchOrders(guestToken); }}
                  style={{
                    padding: '7px 11px',
                    borderRadius: '999px',
                    border: `1px solid ${THEME.primary}`,
                    background: '#F2F8F5',
                    color: THEME.primary,
                    fontSize: '0.78rem',
                    fontWeight: 700,
                    cursor: 'pointer'
                  }}
                >
                  Orders{(ordersData.orders || []).length > 0 ? ` (${ordersData.orders.length})` : ''}
                </button>
              )}
            </div>
          </div>

          {serviceStatusText && (
            <div data-testid="service-call-status" style={{ marginBottom: '8px', padding: '7px 12px', borderRadius: '10px', background: '#ECFDF5', border: '1px solid #A7F3D0', color: THEME.primary, fontSize: '0.8rem', fontWeight: 600 }}>
              {serviceStatusText}
            </div>
          )}
          {callError && (
            <div style={{ marginBottom: '8px', padding: '7px 12px', borderRadius: '10px', background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: '0.8rem' }}>
              {callError}
            </div>
          )}

          {/* Search */}
          <div style={{ position: 'relative', marginBottom: '10px' }}>
            <Search size={16} color={THEME.muted} style={{ position: 'absolute', left: '12px', top: '50%', transform: 'translateY(-50%)' }} />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search coffee, snacks, desserts..."
              style={{
                width: '100%',
                boxSizing: 'border-box',
                padding: '9px 12px 9px 36px',
                borderRadius: '12px',
                border: `1px solid ${THEME.border}`,
                background: THEME.surface,
                color: THEME.espresso,
                fontSize: '0.9rem',
                outline: 'none'
              }}
            />
          </div>

          {/* Horizontal Category Pills */}
          <div style={{ display: 'flex', gap: '8px', overflowX: 'auto', paddingBottom: '2px', scrollbarWidth: 'none' }}>
            <button
              type="button"
              onClick={() => setActiveCategoryId('ALL')}
              style={{
                padding: '6px 14px',
                borderRadius: '999px',
                border: `1px solid ${activeCategoryId === 'ALL' ? THEME.primary : THEME.border}`,
                background: activeCategoryId === 'ALL' ? THEME.primary : THEME.surface,
                color: activeCategoryId === 'ALL' ? '#fff' : THEME.espresso,
                fontSize: '0.82rem',
                fontWeight: 600,
                whiteSpace: 'nowrap',
                cursor: 'pointer'
              }}
            >
              All
            </button>
            {(catalog.categories || []).map((cat) => {
              const active = activeCategoryId === cat.id;
              return (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setActiveCategoryId(cat.id)}
                  style={{
                    padding: '6px 14px',
                    borderRadius: '999px',
                    border: `1px solid ${active ? THEME.primary : THEME.border}`,
                    background: active ? THEME.primary : THEME.surface,
                    color: active ? '#fff' : THEME.espresso,
                    fontSize: '0.82rem',
                    fontWeight: 600,
                    whiteSpace: 'nowrap',
                    cursor: 'pointer'
                  }}
                >
                  {cat.name}
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* Product Grid */}
      <main style={{ maxWidth: '640px', margin: '0 auto', padding: '16px' }}>
        {filteredProducts.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '48px 16px', color: THEME.muted }}>
            No matching menu items found.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {filteredProducts.map((prod) => {
              const inCart = cart[prod.id];
              const price = Number(prod.price || prod.base_price || 0);
              const soldOut = prod.isInStock === false;
              return (
                <div
                  key={prod.id}
                  onClick={() => {
                    setDetailProduct(prod);
                    setDetailQty(inCart?.quantity || 1);
                    setDetailNotes(inCart?.notes || '');
                  }}
                  style={{
                    background: THEME.surface,
                    borderRadius: '18px',
                    padding: '14px',
                    border: `1px solid ${THEME.border}`,
                    display: 'flex',
                    gap: '14px',
                    alignItems: 'center',
                    cursor: 'pointer',
                    opacity: soldOut ? 0.6 : 1
                  }}
                >
                  {prod.imageUrl ? (
                    <img
                      src={prod.imageUrl}
                      alt={prod.name}
                      loading="lazy"
                      width={84}
                      height={84}
                      style={{ width: '84px', height: '84px', borderRadius: '14px', objectFit: 'cover', flexShrink: 0, background: THEME.surfaceSoft }}
                    />
                  ) : (
                    <div style={{ width: '84px', height: '84px', borderRadius: '14px', background: THEME.surfaceSoft, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: THEME.primary }}>
                      <Utensils size={24} />
                    </div>
                  )}

                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
                      <DietaryBadge type={prod.dietaryType} />
                      {soldOut && (
                        <span style={{ fontSize: '0.7rem', fontWeight: 700, color: '#B91C1C' }}>Out of Stock</span>
                      )}
                    </div>
                    <div style={{ fontWeight: 700, fontSize: '0.98rem', color: THEME.espresso, marginBottom: '3px' }}>
                      {prod.name}
                    </div>
                    {prod.description && (
                      <div style={{ fontSize: '0.8rem', color: THEME.muted, marginBottom: '8px', overflow: 'hidden', textOverflow: 'ellipsis', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                        {prod.description}
                      </div>
                    )}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <span style={{ fontWeight: 700, fontSize: '0.98rem', color: THEME.primary }}>
                        Rs.{price.toFixed(0)}
                      </span>

                      <div onClick={(e) => e.stopPropagation()}>
                        {inCart ? (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', background: THEME.primary, color: '#fff', borderRadius: '10px', padding: '4px 8px' }}>
                            <button type="button" aria-label="Decrease quantity" onClick={() => addToCart(prod, -1)} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', padding: '4px' }}>
                              <Minus size={14} />
                            </button>
                            <span style={{ fontWeight: 700, fontSize: '0.88rem', minWidth: '16px', textAlign: 'center' }}>{inCart.quantity}</span>
                            <button type="button" aria-label="Increase quantity" onClick={() => addToCart(prod, 1)} style={{ background: 'none', border: 'none', color: '#fff', cursor: 'pointer', padding: '4px' }}>
                              <Plus size={14} />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={soldOut}
                            onClick={() => addToCart(prod, 1)}
                            style={{
                              padding: '7px 16px',
                              borderRadius: '10px',
                              border: `1px solid ${THEME.primary}`,
                              background: '#F2F8F5',
                              color: THEME.primary,
                              fontWeight: 700,
                              fontSize: '0.84rem',
                              cursor: soldOut ? 'not-allowed' : 'pointer'
                            }}
                          >
                            Add
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* Sticky Bottom Cart Bar */}
      {cartCount > 0 && (
        <div style={{ position: 'fixed', bottom: 0, left: 0, right: 0, zIndex: 40, padding: '12px 16px calc(12px + env(safe-area-inset-bottom, 0px))', background: 'linear-gradient(to top, rgba(251,248,243,1) 70%, rgba(251,248,243,0))' }}>
          <button
            type="button"
            data-testid="sticky-view-order-btn"
            onClick={() => setCartOpen(true)}
            style={{
              maxWidth: '640px',
              width: '100%',
              margin: '0 auto',
              padding: '14px 18px',
              borderRadius: '16px',
              border: 'none',
              background: THEME.primary,
              color: '#fff',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              fontSize: '0.96rem',
              fontWeight: 700,
              boxShadow: '0 10px 24px rgba(23, 77, 56, 0.25)',
              cursor: 'pointer'
            }}
          >
            <span>{cartCount} {cartCount === 1 ? 'item' : 'items'} · Rs.{cartTotal.toFixed(0)}</span>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
              View Order <ChevronRight size={18} />
            </span>
          </button>
        </div>
      )}

      {/* SCREEN 4: PRODUCT DETAILS SHEET */}
      {detailProduct && (
        <div onClick={() => setDetailProduct(null)} style={{ position: 'fixed', inset: 0, zIndex: 60, background: 'rgba(20, 16, 12, 0.48)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px', width: '100%', background: THEME.surface, borderRadius: '24px 24px 0 0', padding: '20px 20px calc(20px + env(safe-area-inset-bottom, 0px))', maxHeight: '88vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <DietaryBadge type={detailProduct.dietaryType} />
              <button type="button" onClick={() => setDetailProduct(null)} style={{ background: THEME.surfaceSoft, border: 'none', borderRadius: '50%', width: '32px', height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
                <X size={16} />
              </button>
            </div>
            {detailProduct.imageUrl && (
              <img src={detailProduct.imageUrl} alt={detailProduct.name} style={{ width: '100%', height: '200px', objectFit: 'cover', borderRadius: '16px', marginBottom: '14px' }} />
            )}
            <h3 style={{ margin: '0 0 6px', fontSize: '1.25rem', fontFamily: 'Georgia, serif', color: THEME.espresso }}>{detailProduct.name}</h3>
            <div style={{ fontWeight: 700, fontSize: '1.05rem', color: THEME.primary, marginBottom: '8px' }}>
              Rs.{Number(detailProduct.price || detailProduct.base_price || 0).toFixed(0)}
            </div>
            {detailProduct.description && (
              <p style={{ margin: '0 0 14px', fontSize: '0.9rem', color: THEME.muted, lineHeight: 1.5 }}>{detailProduct.description}</p>
            )}
            <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, color: THEME.espresso, marginBottom: '6px' }}>
              Special Instructions (optional)
            </label>
            <input
              type="text"
              value={detailNotes}
              onChange={(e) => setDetailNotes(e.target.value)}
              placeholder="e.g., Less sugar, extra hot"
              style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '12px', border: `1px solid ${THEME.border}`, marginBottom: '16px', fontSize: '0.9rem' }}
            />
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
              <div style={{ display: 'inline-flex', alignItems: 'center', gap: '12px', border: `1px solid ${THEME.border}`, borderRadius: '12px', padding: '8px 12px' }}>
                <button type="button" onClick={() => setDetailQty((q) => Math.max(1, q - 1))} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><Minus size={16} /></button>
                <span style={{ fontWeight: 700 }}>{detailQty}</span>
                <button type="button" onClick={() => setDetailQty((q) => q + 1)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><Plus size={16} /></button>
              </div>
              <button
                type="button"
                disabled={detailProduct.isInStock === false}
                onClick={() => {
                  const prevQty = cart[detailProduct.id]?.quantity || 0;
                  addToCart(detailProduct, detailQty - prevQty, detailNotes);
                  setDetailProduct(null);
                }}
                style={{ flex: 1, padding: '13px', borderRadius: '12px', border: 'none', background: THEME.primary, color: '#fff', fontWeight: 700, fontSize: '0.95rem', cursor: 'pointer' }}
              >
                Add to Order · Rs.{(Number(detailProduct.price || detailProduct.base_price || 0) * detailQty).toFixed(0)}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SCREEN 5: CART & ORDER REVIEW SHEET */}
      {cartOpen && (
        <div onClick={() => setCartOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 70, background: 'rgba(20, 16, 12, 0.5)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px', width: '100%', background: THEME.surface, borderRadius: '24px 24px 0 0', padding: '20px 20px calc(20px + env(safe-area-inset-bottom, 0px))', maxHeight: '90vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <div>
                <h3 style={{ margin: 0, fontSize: '1.2rem', fontFamily: 'Georgia, serif' }}>Your Order</h3>
                <div style={{ fontSize: '0.8rem', color: THEME.muted }}>{activeGroupLabel}</div>
              </div>
              <button type="button" onClick={() => setCartOpen(false)} style={{ background: THEME.surfaceSoft, border: 'none', borderRadius: '50%', width: '32px', height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
                <X size={16} />
              </button>
            </div>

            {cartItems.map(({ product, quantity }) => {
              const unit = Number(product.price || product.base_price || 0);
              return (
                <div key={product.id} style={{ display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 0', borderBottom: `1px solid ${THEME.border}` }}>
                  {product.imageUrl ? (
                    <img src={product.imageUrl} alt={product.name} style={{ width: '48px', height: '48px', borderRadius: '10px', objectFit: 'cover' }} />
                  ) : (
                    <div style={{ width: '48px', height: '48px', borderRadius: '10px', background: THEME.surfaceSoft, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Utensils size={16} /></div>
                  )}
                  <div style={{ flex: 1 }}>
                    <div style={{ fontWeight: 600, fontSize: '0.92rem' }}>{product.name}</div>
                    <div style={{ fontSize: '0.8rem', color: THEME.muted }}>Rs.{unit.toFixed(0)} each</div>
                  </div>
                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', border: `1px solid ${THEME.border}`, borderRadius: '10px', padding: '4px 8px' }}>
                    <button type="button" onClick={() => addToCart(product, -1)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><Minus size={14} /></button>
                    <span style={{ fontWeight: 700, fontSize: '0.88rem' }}>{quantity}</span>
                    <button type="button" onClick={() => addToCart(product, 1)} style={{ background: 'none', border: 'none', cursor: 'pointer' }}><Plus size={14} /></button>
                  </div>
                  <div style={{ fontWeight: 700, fontSize: '0.92rem', minWidth: '58px', textAlign: 'right' }}>
                    Rs.{(unit * quantity).toFixed(0)}
                  </div>
                </div>
              );
            })}

            {tableInfo?.requireCustomerName && !confirmedSession?.customerName && (
              <div style={{ marginTop: '14px' }}>
                <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, marginBottom: '6px' }}>Your Name *</label>
                <input
                  type="text"
                  value={customerName}
                  onChange={(e) => setCustomerName(e.target.value)}
                  placeholder="Enter your name"
                  style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '12px', border: `1px solid ${nameError ? '#B91C1C' : THEME.border}`, fontSize: '0.92rem' }}
                />
                {nameError && <div style={{ color: '#B91C1C', fontSize: '0.78rem', marginTop: '4px' }}>{nameError}</div>}
              </div>
            )}

            <div style={{ marginTop: '14px' }}>
              <label style={{ display: 'block', fontSize: '0.82rem', fontWeight: 600, marginBottom: '6px' }}>Special Instructions</label>
              <input
                type="text"
                value={specialInstructions}
                onChange={(e) => setSpecialInstructions(e.target.value)}
                placeholder="Any allergies or preparation notes?"
                style={{ width: '100%', boxSizing: 'border-box', padding: '10px 12px', borderRadius: '12px', border: `1px solid ${THEME.border}`, fontSize: '0.9rem' }}
              />
            </div>

            {submitError && (
              <div style={{ marginTop: '12px', padding: '10px 12px', borderRadius: '10px', background: '#FEF2F2', border: '1px solid #FECACA', color: '#B91C1C', fontSize: '0.84rem' }}>
                {submitError}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '16px 0 12px', fontSize: '1.05rem', fontWeight: 700 }}>
              <span>Total</span>
              <span style={{ color: THEME.primary }}>Rs.{cartTotal.toFixed(0)}</span>
            </div>

            <button
              type="button"
              data-testid="place-order-btn"
              disabled={submitting || cartItems.length === 0}
              onClick={handlePlaceOrder}
              style={{
                width: '100%',
                padding: '15px',
                borderRadius: '14px',
                border: 'none',
                background: THEME.primary,
                color: '#fff',
                fontWeight: 700,
                fontSize: '1rem',
                cursor: submitting ? 'not-allowed' : 'pointer',
                opacity: submitting ? 0.8 : 1
              }}
            >
              {submitting ? 'Sending Order...' : `Place Order · Rs.${cartTotal.toFixed(0)}`}
            </button>
          </div>
        </div>
      )}

      {/* SCREEN 7: LIVE ORDER TRACKING SHEET */}
      {ordersOpen && (
        <div onClick={() => setOrdersOpen(false)} style={{ position: 'fixed', inset: 0, zIndex: 75, background: 'rgba(20, 16, 12, 0.5)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center' }}>
          <div onClick={(e) => e.stopPropagation()} style={{ maxWidth: '520px', width: '100%', background: THEME.surface, borderRadius: '24px 24px 0 0', padding: '20px 20px calc(20px + env(safe-area-inset-bottom, 0px))', maxHeight: '88vh', overflowY: 'auto' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '14px' }}>
              <h3 style={{ margin: 0, fontSize: '1.2rem', fontFamily: 'Georgia, serif' }}>Your Orders</h3>
              <button type="button" onClick={() => setOrdersOpen(false)} style={{ background: THEME.surfaceSoft, border: 'none', borderRadius: '50%', width: '32px', height: '32px', display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer' }}>
                <X size={16} />
              </button>
            </div>

            {(ordersData.orders || []).length === 0 ? (
              <div style={{ padding: '32px 0', textAlign: 'center', color: THEME.muted }}>No orders placed yet.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {visitSettled && (
                  <div style={{ padding: '12px 14px', borderRadius: '12px', background: '#ECFDF5', border: '1px solid #A7F3D0', color: '#174D38', fontSize: '0.86rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
                    <span><strong>Visit Completed / Settled.</strong> Thank you for dining with us!</span>
                    <button
                      type="button"
                      onClick={() => {
                        setVisitSettled(false);
                        setOrdersData({ session: null, currentBill: null, orders: [] });
                        setConfirmedSession(null);
                        setOrdersOpen(false);
                        setPhase('welcome');
                      }}
                      style={{ padding: '6px 10px', borderRadius: '8px', border: 'none', background: THEME.primary, color: '#fff', fontWeight: 700, fontSize: '0.78rem', cursor: 'pointer', whiteSpace: 'nowrap' }}
                    >
                      New Visit
                    </button>
                  </div>
                )}
                {(ordersData.orders || []).map((ord) => {
                  const st = STATUS_DISPLAY[visitSettled && ord.status === 'APPROVED' ? 'COMPLETED' : ord.status] || STATUS_DISPLAY.PENDING_APPROVAL;
                  const groupTitle = ord.approvedGroupLabel || ord.requestedGroupLabel || `Table ${ord.tableNumber || tableInfo?.tableNumber || ''}`;
                  const orderRef = `ORD-${String(ord.id).slice(0, 8).toUpperCase()}`;
                  return (
                    <div key={ord.id} style={{ padding: '14px', borderRadius: '14px', border: `1px solid ${THEME.border}`, background: THEME.bg }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
                        <span style={{ fontSize: '0.78rem', fontWeight: 700, padding: '4px 10px', borderRadius: '999px', background: st.bg, border: `1px solid ${st.border}`, color: st.color }}>
                          {st.label}
                        </span>
                        <span style={{ fontWeight: 700, color: THEME.primary }}>Rs.{Number(ord.totalAmount || 0).toFixed(0)}</span>
                      </div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.75rem', color: THEME.muted, marginBottom: '8px' }}>
                        <span>{orderRef} · {groupTitle}</span>
                        {ord.createdAt && <span>{new Date(ord.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>}
                      </div>
                      {(ord.items || []).map((it) => (
                        <div key={it.id} style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.86rem', padding: '2px 0' }}>
                          <span>{it.quantity} × {it.productName} <span style={{ color: THEME.muted, fontSize: '0.76rem' }}>(Rs.{Number(it.unitPrice || 0).toFixed(0)})</span></span>
                          <span>Rs.{Number(it.lineTotal || 0).toFixed(0)}</span>
                        </div>
                      ))}
                      {ord.specialInstructions && (
                        <div style={{ marginTop: '6px', fontSize: '0.78rem', color: THEME.muted, fontStyle: 'italic' }}>
                          Note: {ord.specialInstructions}
                        </div>
                      )}
                      {ord.rejectionReason && (
                        <div style={{ marginTop: '6px', fontSize: '0.78rem', color: '#B91C1C' }}>
                          Reason: {ord.rejectionReason}
                        </div>
                      )}
                      {ord.status === 'REVISION_PENDING_CUSTOMER' && (
                        <button type="button" onClick={() => handleConfirmRevision(ord.id)} style={{ marginTop: '10px', width: '100%', padding: '9px', borderRadius: '10px', border: 'none', background: THEME.primary, color: '#fff', fontWeight: 600, cursor: 'pointer' }}>
                          Confirm Changes
                        </button>
                      )}
                      {ord.status === 'PENDING_APPROVAL' && (
                        <button type="button" onClick={() => handleCancelOrder(ord.id)} style={{ marginTop: '8px', width: '100%', padding: '8px', borderRadius: '10px', border: `1px solid ${THEME.border}`, background: THEME.surface, color: THEME.muted, fontWeight: 600, fontSize: '0.82rem', cursor: 'pointer' }}>
                          Cancel Request
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
