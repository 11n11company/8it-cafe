/**
 * 8it Cafe Seamless Hybrid POS — Local-First Gateway Router
 *
 * Automatically discovers and routes POS operations to the local Android Ktor
 * gateway when running inside the tablet WebView or paired on restaurant Wi-Fi,
 * falling back seamlessly to Cloud (Railway) or Local Gateway without manual mode
 * toggles or duplicate logins.
 */

const LOCAL_GATEWAY_URL_KEY = '8it_local_gateway_url';
const LOCAL_GATEWAY_TOKEN_KEY = 'cafe_local_gateway_token';
const CACHED_USER_KEY = 'cafe_cached_user_profile';

const LOCAL_FIRST_PREFIXES = [
  '/tables',
  '/orders',
  '/kots',
  '/invoices',
  '/payments',
  '/products',
  '/categories',
  '/brands',
  '/tax-rates',
  '/inventory',
  '/expenses',
  '/shifts',
  '/reports',
  '/printers',
  '/print-jobs',
  '/realtime',
  '/gateway',
  '/company',
  '/auth/switch-cashier',
  '/auth/me'
];

let state = {
  localGatewayReachable: false,
  cloudReachable: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  activeRoute: 'cloud', // 'local_gateway' | 'cloud'
  pendingSyncCount: 0,
  syncing: false,
  lastSyncAt: null
};

export function isSameOriginGateway() {
  return typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true;
}

export function normalizeGatewayOrigin(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function getPairedLocalGatewayUrl() {
  if (isSameOriginGateway() && typeof window !== 'undefined' && window.location) {
    return window.location.origin;
  }
  try {
    const saved = localStorage.getItem(LOCAL_GATEWAY_URL_KEY);
    const normalized = normalizeGatewayOrigin(saved);
    if (normalized) return normalized;
  } catch {
    // ignore storage errors
  }
  const envLocal =
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_LOCAL_GATEWAY_URL) ||
    (typeof process !== 'undefined' && process.env && process.env.VITE_LOCAL_GATEWAY_URL) ||
    '';
  return normalizeGatewayOrigin(envLocal);
}

export function setPairedLocalGatewayUrl(url) {
  try {
    const normalized = normalizeGatewayOrigin(url);
    if (normalized) {
      localStorage.setItem(LOCAL_GATEWAY_URL_KEY, normalized);
    } else {
      localStorage.removeItem(LOCAL_GATEWAY_URL_KEY);
    }
    emitGatewayStatus();
    return normalized;
  } catch {
    return '';
  }
}

export function ingestGatewayPairingFromUrl() {
  if (typeof window === 'undefined' || !window.location) return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const gw = params.get('gateway') || params.get('localGateway');
    if (gw) {
      const normalized = setPairedLocalGatewayUrl(gw);
      params.delete('gateway');
      params.delete('localGateway');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
      window.history.replaceState({}, '', nextUrl);
      return normalized;
    }
  } catch {
    // ignore URL parse errors
  }
  return getPairedLocalGatewayUrl();
}

export function getLocalGatewayToken() {
  try {
    return localStorage.getItem(LOCAL_GATEWAY_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function setLocalGatewayToken(token) {
  try {
    if (token) {
      localStorage.setItem(LOCAL_GATEWAY_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(LOCAL_GATEWAY_TOKEN_KEY);
    }
  } catch {
    // ignore
  }
}

export function getCachedUserProfile() {
  try {
    const raw = localStorage.getItem(CACHED_USER_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function setCachedUserProfile(user) {
  try {
    if (user) {
      localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(CACHED_USER_KEY);
    }
  } catch {
    // ignore
  }
}

export function getGatewayRouterState() {
  return {
    ...state,
    sameOrigin: isSameOriginGateway(),
    pairedLocalGatewayUrl: getPairedLocalGatewayUrl()
  };
}

export function emitGatewayStatus(patch = {}) {
  state = { ...state, ...patch };
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cafe_gateway_status', { detail: getGatewayRouterState() }));
  }
}

export function isLocalFirstEndpoint(endpoint) {
  if (!endpoint || typeof endpoint !== 'string') return false;
  return LOCAL_FIRST_PREFIXES.some((prefix) => endpoint.startsWith(prefix));
}

export function shouldPreferLocalGateway(endpoint) {
  if (isSameOriginGateway()) return true;
  const paired = getPairedLocalGatewayUrl();
  if (!paired) return false;
  if (state.localGatewayReachable && isLocalFirstEndpoint(endpoint)) return true;
  if (!state.cloudReachable && state.localGatewayReachable) return true;
  return false;
}

export async function probeLocalGatewayHealth(timeoutMs = 1800) {
  const origin = getPairedLocalGatewayUrl();
  if (!origin) {
    emitGatewayStatus({ localGatewayReachable: false, activeRoute: 'cloud' });
    return false;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch(`${origin}/api/v1/health`, {
      method: 'GET',
      signal: controller ? controller.signal : undefined
    });
    if (!res.ok) {
      emitGatewayStatus({ localGatewayReachable: false, activeRoute: 'cloud' });
      return false;
    }
    emitGatewayStatus({ localGatewayReachable: true, activeRoute: 'local_gateway' });
    return true;
  } catch {
    emitGatewayStatus({ localGatewayReachable: false, activeRoute: 'cloud' });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function syncLocalGatewaySession(username, secret, companyId) {
  const origin = getPairedLocalGatewayUrl();
  if (!origin || isSameOriginGateway()) return null;
  try {
    const body = { username, password: secret };
    if (companyId) body.companyId = companyId;
    const res = await fetch(`${origin}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    if (!res.ok) return null;
    const json = await res.json();
    const token = json?.data?.token;
    if (token) {
      setLocalGatewayToken(token);
      emitGatewayStatus({ localGatewayReachable: true, activeRoute: 'local_gateway' });
      return json.data;
    }
    return null;
  } catch {
    return null;
  }
}

export function resetGatewayTestState() {
  state = {
    localGatewayReachable: false,
    cloudReachable: true,
    activeRoute: 'cloud',
    pendingSyncCount: 0,
    syncing: false,
    lastSyncAt: null
  };
}
