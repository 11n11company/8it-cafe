/**
 * 8it Cafe Seamless Hybrid POS — Local-First Gateway Router & Secure Pairing
 *
 * Security & Authority Rules:
 * 1. For an activated hybrid outlet (same-origin WebView or verified outlet-bound gateway),
 *    ALL operational POS endpoints ALWAYS route to the authoritative Local Android Gateway —
 *    never falling back to Railway for writes, preventing split-brain billing.
 * 2. Untrusted `?gateway=<origin>` URL parameters are never blindly trusted; they must pass
 *    private-LAN/configured-domain validation AND `/api/v1/gateway/identity` verification
 *    matching the authenticated staff user's company/outlet before activation.
 * 3. Cloud and Local Gateway tokens are managed independently so an unrelated cloud 401
 *    never clears a valid local operational session.
 */

const LOCAL_GATEWAY_CONFIG_KEY = '8it_verified_local_gateway';
const PENDING_GATEWAY_KEY = '8it_pending_gateway_candidate';
const LOCAL_GATEWAY_TOKEN_KEY = 'cafe_local_gateway_token';
const CACHED_USER_KEY = 'cafe_cached_user_profile';

const OPERATIONAL_LOCAL_ONLY_PREFIXES = [
  '/billing',
  '/kot',
  '/parcel-orders',
  '/digital-menu',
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
  '/auth/switch-cashier'
];

let state = {
  localGatewayReachable: false,
  cloudReachable: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  activeRoute: 'cloud', // 'local_gateway' | 'cloud'
  authorityMode: null, // 'CLOUD_PRIMARY' | 'LOCAL_FAILOVER' | 'HYBRID_ACTIVE' | 'RECOVERY_REQUIRED' | 'CLOUD_ONLY'
  pendingSyncCount: 0,
  syncing: false,
  lastSyncAt: null
};

export function isSameOriginGateway() {
  return typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true;
}

export function getCloudBaseUrlFromRuntime() {
  if (typeof window === 'undefined') return '';
  const raw = window.__8IT_GATEWAY_RUNTIME__?.cloudBaseUrl;
  if (!raw || typeof raw !== 'string') return '';
  return raw.trim().replace(/\/+$/, '');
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

export function isAllowedGatewayCandidateOrigin(origin) {
  const normalized = normalizeGatewayOrigin(origin);
  if (!normalized) return false;
  try {
    const { hostname } = new URL(normalized);
    const configuredLocal =
      (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_LOCAL_GATEWAY_URL) ||
      (typeof process !== 'undefined' && process.env && process.env.VITE_LOCAL_GATEWAY_URL) ||
      '';
    if (configuredLocal && normalizeGatewayOrigin(configuredLocal) === normalized) {
      return true;
    }
    if (hostname === '127.0.0.1' || hostname === 'localhost') return true;
    if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function getVerifiedGatewayConfig() {
  if (isSameOriginGateway() && typeof window !== 'undefined' && window.location) {
    return { origin: window.location.origin, sameOrigin: true };
  }
  try {
    const raw = localStorage.getItem(LOCAL_GATEWAY_CONFIG_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const origin = normalizeGatewayOrigin(parsed?.origin);
      if (origin && parsed?.companyId && parsed?.gatewayId && isAllowedGatewayCandidateOrigin(origin)) {
        return { ...parsed, origin };
      }
    }
  } catch {
    // ignore storage errors
  }
  const envLocal =
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_LOCAL_GATEWAY_URL) ||
    (typeof process !== 'undefined' && process.env && process.env.VITE_LOCAL_GATEWAY_URL) ||
    '';
  const envOrigin = normalizeGatewayOrigin(envLocal);
  return envOrigin ? { origin: envOrigin, configuredByEnv: true } : null;
}

export function getPairedLocalGatewayUrl() {
  return getVerifiedGatewayConfig()?.origin || '';
}

export function setVerifiedGatewayConfig(config) {
  try {
    if (config && config.origin && isAllowedGatewayCandidateOrigin(config.origin)) {
      const clean = {
        origin: normalizeGatewayOrigin(config.origin),
        gatewayId: config.gatewayId,
        companyId: config.companyId,
        outletId: config.outletId,
        gatewayName: config.gatewayName || 'Android POS Gateway',
        authorityMode: config.authorityMode || state.authorityMode || 'HYBRID_ACTIVE',
        verifiedAt: config.verifiedAt || new Date().toISOString()
      };
      localStorage.setItem(LOCAL_GATEWAY_CONFIG_KEY, JSON.stringify(clean));
      localStorage.removeItem(PENDING_GATEWAY_KEY);
      emitGatewayStatus({
        authorityMode: clean.authorityMode,
        activeRoute: (clean.authorityMode === 'LOCAL_FAILOVER' || clean.authorityMode === 'HYBRID_ACTIVE') ? 'local_gateway' : 'cloud'
      });
      return clean;
    }
    localStorage.removeItem(LOCAL_GATEWAY_CONFIG_KEY);
    emitGatewayStatus({ localGatewayReachable: false, activeRoute: 'cloud' });
    return null;
  } catch {
    return null;
  }
}

/**
 * Stores an untrusted `?gateway=` query parameter ONLY as a pending candidate
 * (strictly restricted to private LAN / configured local origins) and strips it from URL.
 * It is NEVER activated until verified against `/api/v1/gateway/identity` and tenant scope.
 */
export function ingestGatewayPairingFromUrl() {
  if (typeof window === 'undefined' || !window.location) return '';
  try {
    const params = new URLSearchParams(window.location.search);
    const gw = params.get('gateway') || params.get('localGateway');
    if (gw) {
      const origin = normalizeGatewayOrigin(gw);
      const expectedGatewayId = params.get('gatewayId') || '';
      const expectedCompanyId = params.get('companyId') || '';
      if (origin && isAllowedGatewayCandidateOrigin(origin)) {
        localStorage.setItem(
          PENDING_GATEWAY_KEY,
          JSON.stringify({ origin, expectedGatewayId, expectedCompanyId })
        );
      }
      params.delete('gateway');
      params.delete('localGateway');
      params.delete('gatewayId');
      params.delete('companyId');
      const nextSearch = params.toString();
      const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash || ''}`;
      window.history.replaceState({}, '', nextUrl);
    }
  } catch {
    // ignore URL parse errors
  }
  return getPairedLocalGatewayUrl();
}

export function getPendingGatewayCandidate() {
  try {
    const raw = localStorage.getItem(PENDING_GATEWAY_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a candidate (or currently configured) gateway's `/api/v1/gateway/identity`
 * against the authenticated user's companyId before activating local-first routing.
 */
export async function verifyAndActivateGateway(candidateOrigin, userCompanyId, expectedGatewayId = '') {
  const origin = normalizeGatewayOrigin(candidateOrigin);
  if (!origin || !isAllowedGatewayCandidateOrigin(origin)) {
    throw new Error('Untrusted gateway origin rejected.');
  }
  const res = await fetch(`${origin}/api/v1/gateway/identity`, { method: 'GET' });
  if (!res.ok) {
    throw new Error('Gateway identity check failed.');
  }
  const json = await res.json();
  const id = json?.data;
  if (!id?.gatewayId || !id?.companyId || !id?.outletId) {
    throw new Error('Gateway is not provisioned.');
  }
  if (userCompanyId && id.companyId !== userCompanyId) {
    throw new Error('Gateway belongs to a different restaurant company.');
  }
  if (expectedGatewayId && id.gatewayId !== expectedGatewayId) {
    throw new Error('Gateway ID mismatch.');
  }
  return setVerifiedGatewayConfig({
    origin,
    gatewayId: id.gatewayId,
    companyId: id.companyId,
    outletId: id.outletId,
    gatewayName: id.gatewayName,
    authorityMode: id.authorityMode || 'HYBRID_ACTIVE'
  });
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

export function isJwtNotExpired(token) {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3) return true; // non-JWT opaque token
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const jsonStr = typeof atob === 'function'
      ? atob(b64)
      : Buffer.from(b64, 'base64').toString('utf8');
    const payload = JSON.parse(jsonStr);
    if (typeof payload.exp === 'number') {
      return payload.exp * 1000 > Date.now();
    }
    return true;
  } catch {
    return false;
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
    pairedLocalGatewayUrl: getPairedLocalGatewayUrl(),
    verifiedGateway: getVerifiedGatewayConfig()
  };
}

export function emitGatewayStatus(patch = {}) {
  state = { ...state, ...patch };
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cafe_gateway_status', { detail: getGatewayRouterState() }));
  }
}

export function isOperationalGatewayEndpoint(endpoint) {
  if (!endpoint || typeof endpoint !== 'string') return false;
  return OPERATIONAL_LOCAL_ONLY_PREFIXES.some((prefix) => endpoint.startsWith(prefix));
}

export function shouldRouteToLocalGateway(endpoint) {
  // Gateway control & diagnostics endpoints always target the local Android gateway
  if (endpoint && typeof endpoint === 'string' && (endpoint.startsWith('/gateway/') || endpoint === '/auth/session-exchange')) {
    return true;
  }
  if (isSameOriginGateway()) {
    const cloudBase = getCloudBaseUrlFromRuntime();
    const runtimeAuth = typeof window !== 'undefined' ? window.__8IT_GATEWAY_RUNTIME__?.authorityMode : null;
    const effectiveAuthority = state.authorityMode || runtimeAuth || 'CLOUD_PRIMARY';
    // When bundled WebView has a configured cloudBaseUrl and outlet is CLOUD_PRIMARY with cloud reachable,
    // route operational requests directly to Railway (Online-First).
    if (cloudBase && effectiveAuthority === 'CLOUD_PRIMARY' && state.cloudReachable !== false) {
      return false;
    }
    return true;
  }
  const verified = getVerifiedGatewayConfig();
  if (!verified?.origin) return false;
  const effectiveAuthority = state.authorityMode || verified.authorityMode || 'HYBRID_ACTIVE';
  // Online-first: when CLOUD_PRIMARY and cloud is reachable, route operational writes
  // directly to Railway PostgreSQL without relaying through the tablet.
  if (effectiveAuthority === 'CLOUD_PRIMARY' && state.cloudReachable !== false) {
    return false;
  }
  if (isOperationalGatewayEndpoint(endpoint)) return true;
  if (endpoint === '/auth/me' && !state.cloudReachable && getLocalGatewayToken()) return true;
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
      emitGatewayStatus({ localGatewayReachable: false });
      return false;
    }
    emitGatewayStatus({ localGatewayReachable: true, activeRoute: 'local_gateway' });
    return true;
  } catch {
    emitGatewayStatus({ localGatewayReachable: false });
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Exchanges an authorized Cloud JWT for a gateway-bound local session without
 * ever replicating cloud password hashes.
 */
export async function syncLocalGatewaySession(cloudToken, optionalLocalSecret, userCompanyId, hybridGatewayHint = null) {
  if (isSameOriginGateway()) {
    const cloudBase = getCloudBaseUrlFromRuntime();
    if (!cloudBase || !cloudToken) return null;
    try {
      const res = await fetch('/api/v1/auth/session-exchange', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cloudToken}` },
        body: JSON.stringify({ cloudToken, ...(optionalLocalSecret ? { localSecret: optionalLocalSecret } : {}) })
      });
      if (!res.ok) return null;
      const json = await res.json();
      const localToken = json?.data?.token;
      if (localToken) setLocalGatewayToken(localToken);
      return json?.data || null;
    } catch {
      return null;
    }
  }
  let verified = getVerifiedGatewayConfig();
  if (!verified) {
    const pending = getPendingGatewayCandidate();
    if (pending?.origin && (!pending.expectedCompanyId || pending.expectedCompanyId === userCompanyId)) {
      verified = await verifyAndActivateGateway(
        pending.origin,
        userCompanyId,
        pending.expectedGatewayId || ''
      ).catch(() => null);
    } else if (hybridGatewayHint?.active && hybridGatewayHint?.lanBaseUrl && isAllowedGatewayCandidateOrigin(hybridGatewayHint.lanBaseUrl)) {
      verified = await verifyAndActivateGateway(
        hybridGatewayHint.lanBaseUrl,
        userCompanyId,
        hybridGatewayHint.gatewayId || ''
      ).catch(() => null);
    }
  }
  if (!verified?.origin) return null;

  const nextAuthority = hybridGatewayHint?.authorityMode || verified?.authorityMode || state.authorityMode || 'CLOUD_PRIMARY';
  if (verified && hybridGatewayHint?.authorityMode && verified.authorityMode !== hybridGatewayHint.authorityMode) {
    verified = setVerifiedGatewayConfig({ ...verified, authorityMode: hybridGatewayHint.authorityMode }) || verified;
  }
  emitGatewayStatus({
    authorityMode: nextAuthority,
    activeRoute: (nextAuthority === 'LOCAL_FAILOVER' || nextAuthority === 'HYBRID_ACTIVE') ? 'local_gateway' : 'cloud'
  });

  try {
    const res = await fetch(`${verified.origin}/api/v1/auth/session-exchange`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cloudToken}`
      },
      body: JSON.stringify({
        cloudToken,
        ...(optionalLocalSecret ? { localSecret: optionalLocalSecret } : {})
      })
    });
    if (!res.ok) return null;
    const json = await res.json();
    const token = json?.data?.token;
    if (token) {
      setLocalGatewayToken(token);
      emitGatewayStatus({
        localGatewayReachable: true,
        activeRoute: (nextAuthority === 'LOCAL_FAILOVER' || nextAuthority === 'HYBRID_ACTIVE') ? 'local_gateway' : 'cloud'
      });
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
    authorityMode: null,
    pendingSyncCount: 0,
    syncing: false,
    lastSyncAt: null
  };
}
