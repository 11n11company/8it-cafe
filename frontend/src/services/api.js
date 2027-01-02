/**
 * Cafe Cloud POS — Centralized API Client
 * Manages JWT tokens, standardized envelopes, idempotency keys, and domain endpoints.
 */

import {
  emitGatewayStatus,
  getCloudBaseUrlFromRuntime,
  getLocalGatewayToken,
  getPairedLocalGatewayUrl,
  ingestGatewayPairingFromUrl,
  isJwtNotExpired,
  isSameOriginGateway,
  probeLocalGatewayHealth,
  setCachedUserProfile,
  setLocalGatewayToken,
  shouldRouteToLocalGateway
} from './gatewayRouter.js';

if (typeof window !== 'undefined') {
  ingestGatewayPairingFromUrl();
}

function resolveApiBase() {
  if (typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true) {
    return '/api/v1';
  }
  const env = (typeof import.meta !== 'undefined' && import.meta.env) ? import.meta.env : {};
  const explicitBase = (env.VITE_API_BASE_URL || '').trim().replace(/\/+$/, '');
  if (explicitBase) {
    return explicitBase.endsWith('/api/v1') ? explicitBase : `${explicitBase}/api/v1`;
  }
  const backendUrl = (env.VITE_BACKEND_URL || env.VITE_API_URL || '').trim().replace(/\/+$/, '');
  if (backendUrl) {
    return `${backendUrl}/api/v1`;
  }
  return '/api/v1';
}

const API_BASE = resolveApiBase();
const TOKEN_KEY = 'cafe_access_token';
const LEGACY_TOKEN_KEY = 'cafe_pos_token';

/**
 * Storage key for persisting administrator-configured Backend API Base URL.
 * Non-secret, plain configuration string for Android Print Agent tablet setup.
 */
export const BACKEND_URL_STORAGE_KEY = '8it_admin_backend_url';

/**
 * Validates a potential backend API base URL string.
 *
 * Requirements:
 * - Reject empty / whitespace-only values.
 * - Reject malformed URL format.
 * - Require HTTP or HTTPS protocol.
 * - Normalizes by trimming and stripping unnecessary trailing slashes.
 * - Does not silently substitute a different domain.
 *
 * @param {string} url - Candidate backend API base URL
 * @returns {{ valid: boolean, cleanUrl?: string, error?: string }}
 */
export function validateBackendUrl(url) {
  if (!url || typeof url !== 'string' || !url.trim()) {
    return { valid: false, error: 'Backend API Base URL cannot be empty.' };
  }

  const trimmed = url.trim().replace(/\/+$/, '');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      error: 'Malformed URL format. Please provide a valid URL (e.g. http://192.168.1.38:5000).'
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      valid: false,
      error: 'URL protocol must be HTTP or HTTPS (e.g. http://192.168.1.38:5000 or https://api.example.com).'
    };
  }

  if (!parsed.hostname) {
    return {
      valid: false,
      error: 'URL must contain a valid hostname or IP address.'
    };
  }

  return { valid: true, cleanUrl: trimmed };
}

/**
 * Resolves the automatically detected backend API base URL without consulting localStorage.
 *
 * Rules:
 * 1. If an explicit environment configuration is provided (VITE_BACKEND_URL or BACKEND_URL), reuse it.
 * 2. In browser local development under Vite dev server (port 5173), dynamically point to the backend
 *    API port (port 5000 / VITE_BACKEND_PORT / process.env.PORT) preserving the current hostname.
 * 3. In production or standalone deployments, return window.location.origin.
 * 4. Never hardcode local IPs or production domains.
 */
export function getDetectedBackendBaseUrl() {
  if (typeof window !== 'undefined' && window.__8IT_GATEWAY_RUNTIME__?.sameOrigin === true && window.location) {
    return window.location.origin;
  }
  // 1. If an absolute API_BASE URL was configured, extract its origin
  if (typeof API_BASE === 'string' && (API_BASE.startsWith('http://') || API_BASE.startsWith('https://'))) {
    try {
      return new URL(API_BASE).origin;
    } catch {
      // ignore
    }
  }

  // 2. Explicit environment variable if configured (Vite/Node)
  const envUrl =
    (typeof import.meta !== 'undefined' && import.meta.env && (import.meta.env.VITE_BACKEND_URL || import.meta.env.VITE_API_URL || import.meta.env.VITE_API_BASE_URL)) ||
    (typeof process !== 'undefined' && process.env && (process.env.VITE_BACKEND_URL || process.env.BACKEND_URL)) ||
    '';
  if (envUrl) {
    return envUrl.replace(/\/+$/, '');
  }

  // 3. Browser context resolution
  if (typeof window !== 'undefined' && window.location) {
    const { protocol, hostname, port, origin } = window.location;

    // During Vite local development (default port 5173), the frontend proxies to backend port 5000
    if (port === '5173') {
      const backendPort =
        (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_BACKEND_PORT) ||
        (typeof process !== 'undefined' && process.env && process.env.PORT) ||
        '5000';
      return `${protocol}//${hostname}:${backendPort}`;
    }

    // In production, when served from same host/reverse proxy
    return origin;
  }

  // 4. Default fallback
  const defaultPort = (typeof process !== 'undefined' && process.env && process.env.PORT) || '5000';
  return `http://127.0.0.1:${defaultPort}`;
}

/**
 * Resolves the backend API base URL for external clients such as the Android Print Agent.
 *
 * Priority:
 * 1. Custom URL explicitly saved by the administrator in localStorage (if valid).
 * 2. Automatically detected environment or browser URL.
 */
export function getBackendBaseUrl() {
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      const saved = window.localStorage.getItem(BACKEND_URL_STORAGE_KEY);
      if (saved && typeof saved === 'string' && saved.trim()) {
        const check = validateBackendUrl(saved);
        if (check.valid) {
          return check.cleanUrl;
        }
      }
    } catch {
      // Ignore storage access errors
    }
  }
  return getDetectedBackendBaseUrl();
}

export function getToken() {
  try {
    return localStorage.getItem(TOKEN_KEY) || localStorage.getItem(LEGACY_TOKEN_KEY) || null;
  } catch {
    return null;
  }
}

export function setToken(token) {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(LEGACY_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(LEGACY_TOKEN_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    setLocalGatewayToken(null);
    setCachedUserProfile(null);
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.clear();
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Generate cryptographically secure UUIDv4 for idempotency and unique IDs.
 */
export function generateUUID() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * Core HTTP Request Wrapper
 */
/**
 * Builds a query string, dropping undefined / null / empty values
 * (URLSearchParams would otherwise send the literal string "undefined").
 */
function qs(params = {}) {
  const q = new URLSearchParams();
  Object.entries(params || {}).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') q.set(k, v);
  });
  return q.toString();
}

function emitNetworkStatus(status, detail = {}) {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cafe_network_status', { detail: { status, ...detail } }));
  }
}

async function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const inFlightGetRequests = new Map();

async function executeRequest(endpoint, options = {}, url, config, method, meta = {}) {
  const headers = config.headers;
  const hasIdempotencyKey = Object.keys(headers).some(
    (k) => k.toLowerCase() === 'x-idempotency-key' && Boolean(headers[k])
  );
  const canRetry = !options.noRetry && (method === 'GET' || method === 'HEAD' || hasIdempotencyKey);
  const retryDelays = [400, 1000];
  const maxAttempts = canRetry ? retryDelays.length + 1 : 1;

  let response;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      response = await fetch(url, config);
      if (canRetry && [502, 503, 504].includes(response.status) && attempt < maxAttempts) {
        emitNetworkStatus('retrying', { attempt, endpoint });
        await sleepMs(retryDelays[attempt - 1]);
        continue;
      }
      emitNetworkStatus('online', { endpoint });
      if (meta.usingLocalGateway) {
        emitGatewayStatus({ localGatewayReachable: true, activeRoute: 'local_gateway' });
      } else {
        emitGatewayStatus({ cloudReachable: true, activeRoute: 'cloud' });
      }
      break;
    } catch (networkErr) {
      if (canRetry && attempt < maxAttempts) {
        emitNetworkStatus('retrying', { attempt, endpoint });
        await sleepMs(retryDelays[attempt - 1]);
        continue;
      }
      // Only allow fresh /auth/login to fail over from unreachable Cloud to a verified Local Gateway.
      // Operational mutations/reads MUST NOT fail over from Local Gateway to Cloud (prevents split-brain).
      const pairedOrigin = !meta.usingLocalGateway && !meta.isFailoverRetry && endpoint === '/auth/login'
        ? getPairedLocalGatewayUrl()
        : '';
      if (pairedOrigin) {
        const localAlive = await probeLocalGatewayHealth(1500);
        if (localAlive) {
          const localHeaders = { ...headers };
          const localToken = getLocalGatewayToken();
          if (localToken) {
            localHeaders['Authorization'] = `Bearer ${localToken}`;
          }
          return executeRequest(
            endpoint,
            options,
            `${pairedOrigin}/api/v1${endpoint}`,
            { ...config, headers: localHeaders },
            method,
            { usingLocalGateway: true, isFailoverRetry: true }
          );
        }
      }
      if (meta.usingLocalGateway) {
        emitGatewayStatus({ localGatewayReachable: false });
        emitNetworkStatus('offline', { endpoint });
        const err = new Error(
          'Local POS Gateway is unreachable. Check tablet power or restaurant Wi-Fi — operational writes are blocked to prevent split-brain billing.'
        );
        err.code = 'LOCAL_GATEWAY_UNREACHABLE';
        err.statusCode = 0;
        throw err;
      }
      emitGatewayStatus({ cloudReachable: false });
      emitNetworkStatus('offline', { endpoint });
      const err = new Error(networkErr.message || 'Network connection failed. Please check your internet connection.');
      err.code = 'NETWORK_ERROR';
      err.statusCode = 0;
      throw err;
    }
  }

  let json = null;
  try {
    json = await response.json();
  } catch {
    // Response had no JSON body
  }

  if (!response.ok) {
    const isExplicitTokenError = response.status === 401 && (
      endpoint.includes('/auth/me') ||
      json?.error?.code === 'TOKEN_EXPIRED' ||
      json?.error?.code === 'TOKEN_REVOKED' ||
      json?.error?.code === 'INVALID_TOKEN' ||
      json?.error?.code === 'UNAUTHORIZED' ||
      json?.error?.message?.toLowerCase().includes('token') ||
      json?.error?.message?.toLowerCase().includes('authorization') ||
      json?.error?.message?.toLowerCase().includes('authentication') ||
      json?.error?.message?.toLowerCase().includes('session has been invalidated')
    );

    if (isExplicitTokenError && !endpoint.includes('/auth/login')) {
      if (meta.usingLocalGateway) {
        setLocalGatewayToken(null);
        const cloudStillValid = !isSameOriginGateway() && isJwtNotExpired(getToken());
        if (!cloudStillValid && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cafe_auth_expired', { detail: { endpoint, scope: 'local' } }));
        }
      } else {
        try {
          localStorage.removeItem(TOKEN_KEY);
          localStorage.removeItem(LEGACY_TOKEN_KEY);
        } catch {
          // ignore
        }
        const localStillValid = isJwtNotExpired(getLocalGatewayToken());
        if (!localStillValid && typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('cafe_auth_expired', { detail: { endpoint, scope: 'cloud' } }));
        }
      }
    }

    const errorObj = (json && json.error) ? json.error : {};
    let defaultMsg = `Request failed with status ${response.status}`;
    if (response.status === 502) {
      defaultMsg = 'Backend service connection failed (HTTP 502 Bad Gateway). Please verify backend connectivity and try again.';
    } else if (response.status === 503) {
      defaultMsg = 'Service temporarily unavailable (HTTP 503). Please try again shortly.';
    } else if (response.status === 504) {
      defaultMsg = 'Gateway timed out (HTTP 504). Please try again.';
    }
    const err = new Error(errorObj.message || defaultMsg);
    err.code = errorObj.code || 'HTTP_ERROR';
    err.statusCode = response.status;
    err.details = errorObj.details || null;
    err.meta = json?.meta || null;
    throw err;
  }

  if (response.status === 202 && json?.pendingGatewayExecution && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('8it:admin-command-queued', { detail: json.data || {} }));
  }

  return json;
}

async function waitForRelayedGatewayCommand(commandData, authHeaders) {
  const commandId = commandData?.commandId;
  if (!commandId) return { success: true, data: commandData };
  const gatewayOnline = commandData?.gatewayOnline !== false;
  const maxWaitMs = gatewayOnline ? 15000 : 4000;
  const deadline = Date.now() + maxWaitMs;
  const delays = [250, 400, 600, 800, 1000];
  let idx = 0;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId = null;

    const cleanup = () => {
      if (timerId) clearTimeout(timerId);
      if (typeof window !== 'undefined') {
        window.removeEventListener('8it:command-updated', onWsEvent);
      }
    };

    const finishFromStatus = (status, resultJson, errorMessage) => {
      if (settled) return;
      if (status === 'EXECUTED') {
        settled = true;
        cleanup();
        let parsedResult = resultJson;
        if (typeof resultJson === 'string') {
          try { parsedResult = JSON.parse(resultJson); } catch { /* keep raw */ }
        }
        resolve({ success: true, relayedViaGateway: true, data: parsedResult || commandData });
      } else if (status === 'REJECTED' || status === 'EXPIRED') {
        settled = true;
        cleanup();
        const err = new Error(errorMessage || 'Operation rejected by local gateway.');
        err.code = status === 'EXPIRED' ? 'GATEWAY_COMMAND_EXPIRED' : 'GATEWAY_COMMAND_REJECTED';
        reject(err);
      }
    };

    const onWsEvent = (ev) => {
      const d = ev?.detail || {};
      if (d.id === commandId) {
        finishFromStatus(String(d.status || '').toUpperCase(), d.result, d.errorMessage);
      }
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('8it:command-updated', onWsEvent);
    }

    const pollOnce = async () => {
      if (settled) return;
      try {
        const res = await fetch(`${API_BASE}/hybrid/commands/${encodeURIComponent(commandId)}/status`, {
          method: 'GET',
          headers: { Authorization: authHeaders.Authorization || authHeaders.authorization || '' }
        });
        if (res.ok) {
          const json = await res.json();
          const row = json?.data || {};
          finishFromStatus(String(row.status || '').toUpperCase(), row.result_json, row.error_message);
          if (settled) return;
        }
      } catch {
        // transient network hiccup while polling; retry until deadline
      }

      if (Date.now() >= deadline) {
        if (!settled) {
          // Final status check before declaring timeout
          try {
            const finalRes = await fetch(`${API_BASE}/hybrid/commands/${encodeURIComponent(commandId)}/status`, {
              method: 'GET',
              headers: { Authorization: authHeaders.Authorization || authHeaders.authorization || '' }
            });
            if (finalRes.ok) {
              const finalJson = await finalRes.json();
              const finalRow = finalJson?.data || {};
              finishFromStatus(String(finalRow.status || '').toUpperCase(), finalRow.result_json, finalRow.error_message);
              if (settled) return;
            }
          } catch { /* ignore */ }
          settled = true;
          cleanup();
          const err = new Error(
            gatewayOnline
              ? 'Timed out waiting for local tablet confirmation. Please refresh before retrying.'
              : 'Local tablet gateway is currently offline. Your request is queued and will execute when the tablet reconnects.'
          );
          err.code = gatewayOnline ? 'GATEWAY_COMMAND_TIMEOUT' : 'GATEWAY_OFFLINE';
          err.commandId = commandId;
          reject(err);
        }
        return;
      }

      const delay = delays[Math.min(idx++, delays.length - 1)];
      timerId = setTimeout(pollOnce, delay);
    };

    timerId = setTimeout(pollOnce, 200);
  });
}

async function request(endpoint, options = {}) {
  const useLocal = !options.forceCloud && shouldRouteToLocalGateway(endpoint);
  const pairedOrigin = getPairedLocalGatewayUrl();
  const runtimeCloudOrigin = isSameOriginGateway() ? getCloudBaseUrlFromRuntime() : '';
  const cloudBase = runtimeCloudOrigin ? `${runtimeCloudOrigin}/api/v1` : API_BASE;
  const base = useLocal
    ? (isSameOriginGateway() ? API_BASE : `${pairedOrigin}/api/v1`)
    : cloudBase;
  const url = `${base}${endpoint}`;
  const isFormDataBody = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = {
    ...(isFormDataBody ? {} : { 'Content-Type': 'application/json' }),
    ...(options.headers || {})
  };

  const token = useLocal
    ? (getLocalGatewayToken() || getToken())
    : getToken();
  const hasAuthHeader = Object.keys(headers).some(k => k.toLowerCase() === 'authorization');
  if (token && !hasAuthHeader) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const config = {
    ...options,
    method: options.method || 'GET',
    headers
  };
  const method = String(config.method).toUpperCase();
  const hasIdemHeader = Object.keys(headers).some(k => k.toLowerCase() === 'x-idempotency-key');
  if (method !== 'GET' && !useLocal && !hasIdemHeader && /^\/(tables|digital-menu)(\/|$)/.test(endpoint)) {
    headers['X-Idempotency-Key'] = generateUUID();
  }

  const isBinaryBody =
    (typeof FormData !== 'undefined' && options.body instanceof FormData) ||
    (typeof Blob !== 'undefined' && options.body instanceof Blob) ||
    (typeof ArrayBuffer !== 'undefined' && options.body instanceof ArrayBuffer);
  if (options.body && typeof options.body === 'object' && !isBinaryBody) {
    config.body = JSON.stringify(options.body);
  }

  if (method === 'GET' && !options.skipDedup) {
    const authScope = headers['Authorization'] || headers['authorization'] || token || 'anon';
    const tenantScope = options.companyId || '';
    const dedupKey = `${authScope}|${tenantScope}|${url}`;
    const existingPromise = inFlightGetRequests.get(dedupKey);
    if (existingPromise) {
      return existingPromise;
    }
    const promise = executeRequest(endpoint, options, url, config, method, { usingLocalGateway: useLocal }).finally(() => {
      inFlightGetRequests.delete(dedupKey);
    });
    inFlightGetRequests.set(dedupKey, promise);
    return promise;
  }

  const result = await executeRequest(endpoint, options, url, config, method, { usingLocalGateway: useLocal });
  if (
    result?.pendingGatewayExecution &&
    result?.data?.commandId &&
    options.waitForGateway !== false &&
    (String(result.data.commandType || '').startsWith('WAITER_') || result.data.commandType === 'REOPEN_SESSION')
  ) {
    return waitForRelayedGatewayCommand(result.data, headers);
  }
  return result;
}

// ============================================================================
// DOMAIN ENDPOINT METHODS
// ============================================================================

export const api = {
  getBackendBaseUrl,

  // Authentication & Staff PIN
  auth: {
    login: (username, password, companyId) => {
      const body = { username, password };
      if (companyId) {
        body.companyId = companyId;
      }
      return request('/auth/login', { method: 'POST', body });
    },
    getMe: () =>
      request('/auth/me'),
    logout: () =>
      request('/auth/logout', { method: 'POST' }),
    switchCashier: (targetUserId, pin) =>
      request('/auth/switch-cashier', { method: 'POST', body: { targetUserId, pin } }),
    setupPin: (pin) =>
      request('/auth/pin/setup', { method: 'POST', body: { pin } }),
    changePin: (currentPin, newPin) =>
      request('/auth/pin/change', { method: 'POST', body: { currentPin, newPin } }),
    offlineLogin: (username, pin, companyId) => {
      const body = { username, pin };
      if (companyId) body.companyId = companyId;
      return request('/auth/offline-login', { method: 'POST', body });
    }
  },

  gateway: {
    getDiagnostics: () => request('/gateway/diagnostics', { noRetry: true }),
    failoverLocal: () => request('/gateway/failover-local', { method: 'POST', noRetry: true }),
    restoreOnline: () => request('/gateway/restore-online', { method: 'POST', noRetry: true })
  },

  hybrid: {
    listOutlets: () => request('/hybrid/outlets'),
    getReconciliation: (outletId) => request(`/hybrid/outlets/${outletId}/reconciliation`),
    listAdminCommands: (limit = 25) => request(`/sync/commands/admin-list?limit=${limit}`),
    getAdminCommandStatus: (id) => request(`/sync/commands/${id}/status`)
  },

  // Company Profile
  company: {
    get: () => request('/company'),
    update: (data) => request('/company', { method: 'PATCH', body: data })
  },

  // Brands Management
  brands: {
    list: (params = {}) => {
      const inc = typeof params === 'boolean' ? params : (params?.includeInactive || params?.include_inactive);
      return request(`/brands${inc ? '?includeInactive=true' : ''}`);
    },
    create: (data) => request('/brands', { method: 'POST', body: data }),
    update: (id, data) => request(`/brands/${id}`, { method: 'PATCH', body: data }),
    toggleStatus: (id, isActive) =>
      request(`/brands/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/brands/${id}`, {
        method: 'DELETE'
      })
  },

  // Categories Management
  categories: {
    list: (brandIdOrParams = '') => {
      let brandId = '';
      let includeInactive = false;
      if (typeof brandIdOrParams === 'string') {
        brandId = brandIdOrParams;
      } else if (brandIdOrParams && typeof brandIdOrParams === 'object') {
        brandId = brandIdOrParams.brandId || brandIdOrParams.brand_id || '';
        includeInactive = Boolean(brandIdOrParams.includeInactive || brandIdOrParams.include_inactive);
      }
      const q = new URLSearchParams();
      if (brandId) q.set('brand_id', brandId);
      if (includeInactive) q.set('include_inactive', 'true');
      const qs = q.toString();
      return request(`/categories${qs ? `?${qs}` : ''}`);
    },
    create: (data) => {
      const brandId = data.brandId || data.brand_id;
      const displayOrder = data.displayOrder !== undefined ? data.displayOrder : (data.display_order !== undefined ? Number(data.display_order) : 0);
      return request('/categories', {
        method: 'POST',
        body: {
          ...data,
          brandId,
          brand_id: brandId,
          displayOrder,
          display_order: displayOrder
        }
      });
    },
    update: (id, data) => {
      const displayOrder = data.displayOrder !== undefined ? data.displayOrder : (data.display_order !== undefined ? Number(data.display_order) : undefined);
      return request(`/categories/${id}`, {
        method: 'PATCH',
        body: {
          ...data,
          ...(displayOrder !== undefined ? { displayOrder, display_order: displayOrder } : {})
        }
      });
    },
    toggleStatus: (id, isActive) =>
      request(`/categories/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/categories/${id}`, {
        method: 'DELETE'
      })
  },

  // Products Management
  products: {
    list: (params = {}) => {
      const q = new URLSearchParams();
      if (params.brand_id || params.brandId) q.set('brand_id', params.brand_id || params.brandId);
      if (params.category_id || params.categoryId) q.set('category_id', params.category_id || params.categoryId);
      if (params.search) q.set('search', params.search);
      if (params.page) q.set('page', params.page);
      if (params.limit) q.set('limit', params.limit);
      if (params.is_active !== undefined) q.set('is_active', params.is_active);
      if (params.includeInactive || params.include_inactive) q.set('include_inactive', 'true');
      return request(`/products?${q.toString()}`);
    },
    get: (id) => request(`/products/${id}`),
    create: (data) => {
      const brandId = data.brandId || data.brand_id;
      const categoryId = data.categoryId || data.category_id;
      const taxRateId = data.taxRateId || data.tax_rate_id;
      const basePrice = data.basePrice !== undefined ? data.basePrice : (data.selling_price !== undefined ? data.selling_price : data.price);
      const hsnSacCode = data.hsnSacCode || data.hsn_code || '996331';
      const isKitchenItem = data.isKitchenItem !== undefined ? Boolean(data.isKitchenItem) : (data.is_kitchen_item !== undefined ? Boolean(data.is_kitchen_item) : false);
      const imageUrl = data.imageUrl !== undefined ? data.imageUrl : (data.image_url !== undefined ? data.image_url : null);
      const itemCode = data.item_code !== undefined ? data.item_code : (data.itemCode !== undefined ? data.itemCode : data.sku);
      return request('/products', {
        method: 'POST',
        body: {
          ...data,
          brandId,
          brand_id: brandId,
          categoryId,
          category_id: categoryId,
          taxRateId,
          tax_rate_id: taxRateId,
          basePrice,
          selling_price: basePrice,
          hsnSacCode,
          hsn_code: hsnSacCode,
          isKitchenItem,
          is_kitchen_item: isKitchenItem,
          imageUrl,
          image_url: imageUrl,
          ...(itemCode !== undefined ? { item_code: itemCode, itemCode } : {})
        }
      });
    },
    update: (id, data) => {
      const categoryId = data.categoryId || data.category_id;
      const taxRateId = data.taxRateId || data.tax_rate_id;
      const basePrice = data.basePrice !== undefined ? data.basePrice : (data.selling_price !== undefined ? data.selling_price : data.price);
      const hsnSacCode = data.hsnSacCode !== undefined ? data.hsnSacCode : data.hsn_code;
      const isKitchenItem = data.isKitchenItem !== undefined ? Boolean(data.isKitchenItem) : (data.is_kitchen_item !== undefined ? Boolean(data.is_kitchen_item) : undefined);
      const imageUrl = data.imageUrl !== undefined ? data.imageUrl : data.image_url;
      const itemCode = data.item_code !== undefined ? data.item_code : (data.itemCode !== undefined ? data.itemCode : undefined);
      return request(`/products/${id}`, {
        method: 'PATCH',
        body: {
          ...data,
          ...(categoryId ? { categoryId, category_id: categoryId } : {}),
          ...(taxRateId ? { taxRateId, tax_rate_id: taxRateId } : {}),
          ...(basePrice !== undefined ? { basePrice, selling_price: basePrice } : {}),
          ...(hsnSacCode !== undefined ? { hsnSacCode, hsn_code: hsnSacCode } : {}),
          ...(isKitchenItem !== undefined ? { isKitchenItem, is_kitchen_item: isKitchenItem } : {}),
          ...(imageUrl !== undefined ? { imageUrl, image_url: imageUrl } : {}),
          ...(itemCode !== undefined ? { item_code: itemCode, itemCode } : {})
        }
      });
    },
    toggleStatus: (id, isActive) =>
      request(`/products/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/products/${id}`, {
        method: 'DELETE'
      })
  },

  // Tax Rates & GST
  taxRates: {
    list: (params = {}) => {
      const inc = typeof params === 'boolean' ? params : (params?.includeInactive || params?.include_inactive);
      return request(`/tax-rates${inc ? '?includeInactive=true' : ''}`);
    },
    create: (data) => request('/tax-rates', { method: 'POST', body: data }),
    preview: (data) => request('/tax-rates/calculate-preview', { method: 'POST', body: data }),
    update: (id, data) => request(`/tax-rates/${id}`, { method: 'PATCH', body: data }),
    toggleStatus: (id, isActive) =>
      request(`/tax-rates/${id}/status`, {
        method: 'PATCH',
        body: { isActive: Boolean(isActive), is_active: Boolean(isActive) }
      }),
    delete: (id) =>
      request(`/tax-rates/${id}`, {
        method: 'DELETE'
      })
  },

  // Billing, Invoicing & Checkout
  billing: {
    // Live Server-Authoritative Cart Calculation Preview
    calculateCartPreview: (items, placeOfSupplyState = null) =>
      request('/billing/calculate', {
        method: 'POST',
        body: { items, placeOfSupplyState }
      }),

    // Create Draft or Immediate-Settled Invoice
    createInvoice: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/billing/invoices', { method: 'POST', headers, body: data });
    },

    // List Invoices with Search & Filters
    listInvoices: (params = {}, reqOpts = {}) => {
      const q = new URLSearchParams();
      if (params.search) q.set('search', params.search);
      if (params.status) q.set('status', params.status);
      if (params.payment_status) q.set('payment_status', params.payment_status);
      if (params.startDate) q.set('startDate', params.startDate);
      if (params.endDate) q.set('endDate', params.endDate);
      if (params.limit) q.set('limit', params.limit);
      if (params.offset) q.set('offset', params.offset);
      if (params.includeItems) q.set('includeItems', 'true');
      return request(`/billing/invoices?${q.toString()}`, reqOpts);
    },

    // Retrieve Single Invoice with Snapshots
    getInvoice: (id) => request(`/billing/invoices/${id}`),

    // Trigger / Reprint Receipt on COUNTER_RECEIPT Thermal Printer
    printReceipt: (id, data = {}) =>
      request(`/billing/invoices/${id}/print-receipt`, {
        method: 'POST',
        body: data
      }),

    // Atomic Checkout & Settlement
    checkoutInvoice: (id, tendersOrPayload, idempotencyKey) => {
      const headers = { 'X-Idempotency-Key': idempotencyKey || generateUUID() };
      const body = Array.isArray(tendersOrPayload)
        ? { tenders: tendersOrPayload }
        : (tendersOrPayload && tendersOrPayload.tenders ? tendersOrPayload : { tenders: [tendersOrPayload] });
      return request(`/billing/invoices/${id}/checkout`, {
        method: 'POST',
        headers,
        body
      });
    },

    // Void Invoice (Admin / Manager)
    voidInvoice: (id, reason) =>
      request(`/billing/invoices/${id}/void`, { method: 'POST', body: { reason } }),

    // Admin-Only Invoice Editing (Strictly ADMIN only)
    updateInvoice: (id, data) =>
      request(`/billing/invoices/${id}`, { method: 'PATCH', body: data }),

    // Permanently Delete Operational Invoice (Admin Only - Transactional Retention/Correction)
    deleteInvoice: (id, reason) => {
      const body =
        typeof reason === 'string'
          ? { reason }
          : (reason || {});
      return request(`/billing/invoices/${id}/delete`, { method: 'POST', body });
    },

    // Restore Soft-Deleted Invoice (Admin Recovery Path)
    restoreInvoice: (id, reason) =>
      request(`/billing/invoices/${id}/restore`, { method: 'POST', body: { reason } }),

    // Refund Invoice (Admin / Manager)
    refundInvoice: (id, refundData) =>
      request(`/billing/invoices/${id}/refund`, { method: 'POST', body: refundData }),

    // Change Payment Mode (Cashier, Store Manager, Admin - Cash Invoices Only)
    changePaymentMode: (id, data) =>
      request(`/billing/invoices/${id}/change-payment-mode`, {
        method: 'PATCH',
        body: data
      }),

    // Partial Interim Payment
    recordPartialPayment: (id, paymentData, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/billing/invoices/${id}/payments`, {
        method: 'POST',
        headers,
        body: paymentData
      });
    },

    // Cashier Register Daily Summary
    getCashierSummary: (cashierId = null, date = null) => {
      const q = new URLSearchParams();
      if (cashierId) q.set('cashierId', cashierId);
      if (date) q.set('date', date);
      const queryStr = q.toString();
      return request(`/billing/cashier/summary${queryStr ? `?${queryStr}` : ''}`);
    },

    // Open Cashier Shift with Opening Float
    openCashierShift: (openingFloat = '0.00', notes = null) =>
      request('/billing/cashier/shift/open', {
        method: 'POST',
        body: { openingFloat, notes }
      }),

    // Close Cashier Shift & Reconcile Counted Cash
    closeCashierShift: (actualCash, shiftId = null, notes = null) =>
      request('/billing/cashier/shift/close', {
        method: 'POST',
        body: { actualCash, shiftId, notes }
      }),

    // List Cashier Shift Reconciliations (Admin / Manager)
    getCashierReconciliations: (params = {}) => {
      const q = new URLSearchParams();
      if (params.limit) q.set('limit', params.limit);
      if (params.offset) q.set('offset', params.offset);
      const queryStr = q.toString();
      return request(`/billing/cashier/reconciliations${queryStr ? `?${queryStr}` : ''}`);
    }
  },

  // Kitchen Order Ticket (KOT)
  media: {
    // Uploads a product image (Blob/File). Returns { url } to store in product image_url.
    uploadProductImage: (blob) =>
      request('/media/product-images', {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'image/jpeg' },
        body: blob
      })
  },
  kot: {
    list: (params = {}, reqOpts = {}) => request(`/kot?${qs(params)}`, reqOpts),
    sendParcelKot: (payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/kot/parcel', {
        method: 'POST',
        headers,
        body: payload
      });
    },
    verifyParcelDispatch: (payload) =>
      request('/kot/parcel/verify-dispatch', {
        method: 'POST',
        body: payload
      }),
    printKot: (invoiceId, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/kot/invoices/${invoiceId}/print-kot`, {
        method: 'POST',
        headers
      });
    },
    reprint: (kotId, reason = 'Kitchen requested reprint') =>
      request(`/kot/tickets/${kotId}/reprint`, {
        method: 'POST',
        body: { reason }
      }),
    getForInvoice: (invoiceId) => request(`/kot/invoices/${invoiceId}`),
    listCancellations: (params = {}) => request(`/kot/cancellations?${qs(params)}`)
  },

  // Parcel Order History & Reopening
  parcelOrders: {
    list: (params = {}) => request(`/parcel-orders?${qs(params)}`),
    get: (id) => request(`/parcel-orders/${id}`),
    reopen: (id, reason = '', idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/reopen`, {
        method: 'POST',
        headers,
        body: { reason }
      });
    },
    update: (id, payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/update`, {
        method: 'POST',
        headers,
        body: payload
      });
    },
    cancel: (id, payload, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/parcel-orders/${id}/cancel`, {
        method: 'POST',
        headers,
        body: payload
      });
    }
  },

  // Restaurant Tables & Floor Management
  tables: {
    list: (reqOpts = {}) => request('/tables', reqOpts),
    create: (data = {}) => request('/tables', { method: 'POST', body: data }),
    update: (id, data = {}) => request(`/tables/${id}`, { method: 'PATCH', body: data }),
    remove: (id) => request(`/tables/${id}`, { method: 'DELETE' }),
    get: (id, reqOpts = {}) => {
      const { billingGroupId, ...rest } = reqOpts || {};
      const qs = billingGroupId ? `?billingGroupId=${encodeURIComponent(billingGroupId)}` : '';
      return request(`/tables/${id}${qs}`, rest);
    },
    open: (id, data = {}) => request(`/tables/${id}/open`, { method: 'POST', body: data }),
    updateCustomerName: (sessionId, customerName) =>
      request(`/tables/sessions/${sessionId}/customer-name`, { method: 'PATCH', body: { customerName } }),
    updateItems: (sessionId, items) =>
      request(`/tables/sessions/${sessionId}/items`, { method: 'POST', body: { items } }),
    removeItem: (sessionId, itemId) =>
      request(`/tables/sessions/${sessionId}/items/${itemId}`, { method: 'DELETE' }),
    sendKot: (sessionId, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/send-kot`, { method: 'POST', headers });
    },
    requestBill: (sessionId) =>
      request(`/tables/sessions/${sessionId}/request-bill`, { method: 'POST' }),
    release: (sessionId) =>
      request(`/tables/sessions/${sessionId}/release`, { method: 'POST' }),
    reopen: (sessionId) =>
      request(`/tables/sessions/${sessionId}/reopen`, { method: 'POST' }),
    checkout: (sessionId, checkoutData = {}, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/checkout`, {
        method: 'POST',
        headers,
        body: checkoutData
      });
    },
    cancel: (sessionId, payload = {}, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/tables/sessions/${sessionId}/cancel`, {
        method: 'POST',
        headers,
        body: payload
      });
    },
    listKots: (sessionId) => request(`/tables/sessions/${sessionId}/kots`),
    ops: {
      merge: (data = {}) => request('/tables/ops/merge', { method: 'POST', body: data }),
      extendGroup: (diningGroupId, data = {}) =>
        request(`/tables/ops/dining-groups/${encodeURIComponent(diningGroupId)}/extend`, { method: 'POST', body: data }),
      releaseGroupTable: (diningGroupId, data = {}) =>
        request(`/tables/ops/dining-groups/${encodeURIComponent(diningGroupId)}/release-table`, { method: 'POST', body: data }),
      reconfigureGroup: (diningGroupId, data = {}) =>
        request(`/tables/ops/dining-groups/${encodeURIComponent(diningGroupId)}/reconfigure`, { method: 'POST', body: data }),
      transferSession: (sessionId, data = {}) =>
        request(`/tables/ops/sessions/${encodeURIComponent(sessionId)}/transfer`, { method: 'POST', body: data }),
      previewCombinedBill: (sessionIds = []) =>
        request('/tables/ops/combined-bill/preview', { method: 'POST', body: { sessionIds } }),
      requestCombinedBill: (data = {}) =>
        request('/tables/ops/combined-bill/request', { method: 'POST', body: data }),
      listCombinedBillRequests: (status = 'PENDING') =>
        request(`/tables/ops/combined-bill/requests${status ? `?status=${encodeURIComponent(status)}` : ''}`),
      checkoutCombinedBill: (data = {}, idempotencyKey = null) => {
        const headers = {};
        if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
        return request('/tables/ops/combined-bill/checkout', { method: 'POST', headers, body: data });
      },
      listHistory: (limit = 50) =>
        request(`/tables/ops/history?limit=${encodeURIComponent(limit)}`)
    }
  },

  // Staff Users & Roles
  users: {
    list: (params = {}) => {
      const q = new URLSearchParams();
      if (params.includeInactive !== undefined) q.set('includeInactive', params.includeInactive);
      const queryStr = q.toString();
      return request(`/users${queryStr ? `?${queryStr}` : ''}`);
    },
    create: (data) =>
      request('/users', {
        method: 'POST',
        body: {
          username: data.username,
          password: data.password,
          fullName: data.fullName || data.full_name,
          roleId: data.roleId || data.role_id,
          email: data.email || null,
          phone: data.phone || null
        }
      }),
    update: (id, data) =>
      request(`/users/${id}`, {
        method: 'PATCH',
        body: {
          fullName: data.fullName !== undefined ? data.fullName : data.full_name,
          email: data.email,
          phone: data.phone
        }
      }),
    updateRole: (id, roleId) =>
      request(`/users/${id}/role`, {
        method: 'PATCH',
        body: { roleId, role_id: roleId }
      }),
    toggleStatus: (id, isActive) =>
      request(`/users/${id}/status`, {
        method: 'PATCH',
        body: { isActive, is_active: isActive }
      }),
    delete: (id) =>
      request(`/users/${id}`, {
        method: 'DELETE'
      }),
    resetPassword: (id, newPassword) =>
      request(`/users/${id}/reset-password`, {
        method: 'POST',
        body: { newPassword, new_password: newPassword }
      }),
    resetPin: (id, newPin) =>
      request(`/users/${id}/reset-pin`, {
        method: 'POST',
        body: { newPin, new_pin: newPin }
      })
  },

  // Roles
  roles: {
    list: () => request('/roles')
  },

  // Printers & Android Print Agents
  printers: {
    getBackendUrl: getBackendBaseUrl,
    getDetectedBackendUrl: getDetectedBackendBaseUrl,
    validateBackendUrl: validateBackendUrl,
    saveBackendUrl: (url) => {
      const res = validateBackendUrl(url);
      if (!res.valid) return res;
      try {
        localStorage.setItem(BACKEND_URL_STORAGE_KEY, res.cleanUrl);
      } catch (err) {
        return { valid: false, error: 'Storage access error: ' + err.message };
      }
      return { valid: true, cleanUrl: res.cleanUrl };
    },
    resetBackendUrl: () => {
      try {
        localStorage.removeItem(BACKEND_URL_STORAGE_KEY);
      } catch { }
      return getDetectedBackendBaseUrl();
    },
    storageKey: BACKEND_URL_STORAGE_KEY,
    list: (reqOpts = {}) => request('/printers', reqOpts),
    create: (data) => request('/printers', { method: 'POST', body: data }),
    update: (id, data) => request(`/printers/${id}`, { method: 'PUT', body: data }),
    testPrint: (id) => request(`/printers/${id}/test-print`, { method: 'POST' }),
    testConnection: (id) => request(`/printers/${id}/test-connection`, { method: 'POST' }),
    getMonitoring: (reqOpts = {}) => request('/printers/monitoring', reqOpts),
    getAlerts: (reqOpts = {}) => request('/printers/alerts', reqOpts),
    retryJob: (jobId, data = {}) => request(`/printers/jobs/${jobId}/retry`, { method: 'POST', body: data }),
    listAgents: (reqOpts = {}) => request('/printers/agents', reqOpts),
    registerAgent: (data) =>
      request('/printers/agents/register', {
        method: 'POST',
        body: {
          agentCode: data.agentCode || data.agent_code,
          agentName: data.agentName || data.agent_name,
          deviceType: data.deviceType || data.device_type || 'CASHIER_TABLET'
        }
      }),
    rotateAgentCredential: (agentId) =>
      request(`/printers/agents/${agentId}/rotate-credential`, { method: 'POST' }),
    revokeAgent: (agentId) =>
      request(`/printers/agents/${agentId}/revoke`, { method: 'POST' }),
    deleteAgent: (agentId) =>
      request(`/printers/agents/${agentId}`, { method: 'DELETE' })
  },

  // Inventory & Recipes
  inventory: {
    getOverview: () => request('/inventory/reports/current-stock'),
    listItems: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/items?${q.toString()}`);
    },
    getItem: (id) => request(`/inventory/items/${id}`),
    createItem: (data) =>
      request('/inventory/items', {
        method: 'POST',
        body: {
          sku: data.sku,
          name: data.name,
          description: data.description || null,
          uomId: data.uomId || data.uom_id,
          purchaseUomId: data.purchaseUomId || data.purchase_uom_id || data.uomId || data.uom_id,
          recipeUomId: data.recipeUomId || data.recipe_uom_id || data.uomId || data.uom_id,
          itemType: data.itemType || data.item_type || 'INGREDIENT',
          categoryId: data.categoryId || data.category_id || null,
          brandId: data.brandId || data.brand_id || null,
          defaultLocationId: data.defaultLocationId || data.default_location_id || null,
          currentCost: data.currentCost !== undefined ? data.currentCost : (data.cost_price || '0.00'),
          minimumStock: data.minimumStock !== undefined ? data.minimumStock : (data.minimum_stock_level || '0'),
          reorderLevel: data.reorderLevel !== undefined ? data.reorderLevel : (data.reorder_level || '0'),
          reorderQuantity: data.reorderQuantity !== undefined ? data.reorderQuantity : (data.reorder_quantity || '0'),
          trackExpiry: Boolean(data.trackExpiry || data.track_expiry)
        }
      }),
    updateItem: (id, data) => request(`/inventory/items/${id}`, { method: 'PATCH', body: data }),
    toggleItemActive: (id, isActive) =>
      request(`/inventory/items/${id}/active`, { method: 'PATCH', body: { isActive } }),
    listLocations: () => request('/inventory/locations'),
    listUoms: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/uom${qs ? `?${qs}` : ''}`);
    },
    createUom: (data) => request('/inventory/uom', { method: 'POST', body: data }),
    updateUom: (id, data) => request(`/inventory/uom/${id}`, { method: 'PATCH', body: data }),
    deleteUom: (id) => request(`/inventory/uom/${id}`, { method: 'DELETE' }),
    seedStarterUoms: () => request('/inventory/uom/seed-starter', { method: 'POST' }),
    listCategories: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/categories${qs ? `?${qs}` : ''}`);
    },
    createCategory: (data) => request('/inventory/categories', { method: 'POST', body: data }),
    updateCategory: (id, data) => request(`/inventory/categories/${id}`, { method: 'PATCH', body: data }),
    deleteCategory: (id) => request(`/inventory/categories/${id}`, { method: 'DELETE' }),
    seedStarterCategories: () => request('/inventory/categories/seed-starter', { method: 'POST' }),
    listConversions: (itemId) => request(`/inventory/items/${itemId}/conversions`),
    createConversion: (itemId, data) =>
      request(`/inventory/items/${itemId}/conversions`, { method: 'POST', body: data }),
    previewConversion: (itemId, data) =>
      request(`/inventory/items/${itemId}/conversions/preview`, { method: 'POST', body: data }),
    updateConversion: (conversionId, data) =>
      request(`/inventory/conversions/${conversionId}`, { method: 'PATCH', body: data }),
    deleteConversion: (conversionId) =>
      request(`/inventory/conversions/${conversionId}`, { method: 'DELETE' }),
    getSetupStatus: () => request('/inventory/setup-status'),
    activateTracking: (enabled = true) =>
      request('/inventory/setup-activate', { method: 'POST', body: { enabled } }),
    initializeOpeningStock: (data) =>
      request('/inventory/opening-stock/initialize', { method: 'POST', body: data }),
    getSupplierOverview: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/suppliers/overview${qs ? `?${qs}` : ''}`);
    },
    listSuppliers: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/suppliers${qs ? `?${qs}` : ''}`);
    },
    getSupplier: (id) => request(`/inventory/suppliers/${id}`),
    getSupplierLedger: (id, params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/suppliers/${id}/ledger${qs ? `?${qs}` : ''}`);
    },
    createSupplier: (data) => request('/inventory/suppliers', { method: 'POST', body: data }),
    updateSupplier: (id, data) => request(`/inventory/suppliers/${id}`, { method: 'PATCH', body: data }),
    recordSupplierPayment: (supplierId, data) =>
      request(`/inventory/suppliers/${supplierId}/payments`, { method: 'POST', body: data }),
    listPurchases: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/purchases${qs ? `?${qs}` : ''}`);
    },
    getPurchase: (id) => request(`/inventory/purchases/${id}`),
    createPurchase: (data) => request('/inventory/purchases', { method: 'POST', body: data }),
    receivePurchase: (id) => request(`/inventory/purchases/${id}/receive`, { method: 'POST' }),
    completePurchaseCosting: (id, items) =>
      request(`/inventory/purchases/${id}/complete-costing`, { method: 'POST', body: { items } }),
    listStockCounts: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/stock-counts${qs ? `?${qs}` : ''}`);
    },
    submitStockCount: (data) => request('/inventory/stock-counts/submit', { method: 'POST', body: data }),
    reviewStockCount: (sessionId, data) =>
      request(`/inventory/stock-counts/${sessionId}/review`, { method: 'POST', body: data }),
    submitWastageAdjustment: (data) =>
      request('/inventory/wastage-adjustments', { method: 'POST', body: data }),
    getDashboard: (locationId = '') =>
      request(`/inventory/dashboard${locationId ? `?locationId=${encodeURIComponent(locationId)}` : ''}`),
    getCashierContext: () => request('/inventory/cashier/context'),
    getRecipeDashboard: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/recipes/dashboard${qs ? `?${qs}` : ''}`);
    },
    getRecipeCosting: (productId, params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/recipes/${productId}/costing${qs ? `?${qs}` : ''}`);
    },
    listRecipeVersions: (productId) => request(`/inventory/recipes/${productId}/versions`),
    saveRecipe: (data) => request('/inventory/recipes/save', { method: 'POST', body: data }),
    activateRecipeVersion: (recipeId) =>
      request(`/inventory/recipes/${recipeId}/activate`, { method: 'POST' }),
    duplicateRecipe: (recipeId, targetProductId = null) =>
      request(`/inventory/recipes/${recipeId}/duplicate`, { method: 'POST', body: { targetProductId } }),
    resolveRecipe: (productId, data) =>
      request(`/inventory/recipes/${productId}/resolve`, { method: 'POST', body: data }),
    recordBatchProduction: (data) =>
      request('/inventory/batch-production', { method: 'POST', body: data }),
    getShortagePolicy: (locationId = '') =>
      request(`/inventory/shortage-policy${locationId ? `?locationId=${encodeURIComponent(locationId)}` : ''}`),
    updateShortagePolicy: (data) =>
      request('/inventory/shortage-policy', { method: 'PATCH', body: data }),
    listReservations: () => request('/inventory/reservations'),
    listAlerts: () => request('/inventory/reports/low-stock'),
    getLowStockReport: () => request('/inventory/reports/low-stock'),
    getOutOfStockReport: () => request('/inventory/reports/out-of-stock'),
    getWastageReport: (params = {}) => {
      const q = new URLSearchParams(params);
      const qs = q.toString();
      return request(`/inventory/reports/wastage${qs ? `?${qs}` : ''}`);
    },
    getValuationReport: () => request('/inventory/reports/valuation'),
    listHistory: (params = {}) => {
      const q = new URLSearchParams(params);
      return request(`/inventory/movements?${q.toString()}`);
    },
    recordAdjustment: (data) => {
      const items = (data.items || []).map(it => ({
        inventoryItemId: it.inventoryItemId || it.item_id || it.inventory_item_id,
        quantity: it.quantity,
        unitCost: it.unitCost !== undefined ? it.unitCost : it.unit_cost,
        notes: it.notes || null
      }));
      return request('/inventory/adjustments', {
        method: 'POST',
        body: {
          locationId: data.locationId || data.location_id || null,
          adjustmentType: data.adjustmentType || data.adjustment_type || 'INCREASE',
          reason: data.reason,
          items,
          notes: data.notes || null
        }
      });
    },
    recordWastage: (data) => {
      const items = (data.items || []).map(it => ({
        inventoryItemId: it.inventoryItemId || it.item_id || it.inventory_item_id,
        quantity: it.quantity,
        unitCost: it.unitCost !== undefined ? it.unitCost : it.unit_cost,
        notes: it.notes || null
      }));
      return request('/inventory/adjustments', {
        method: 'POST',
        body: {
          locationId: data.locationId || data.location_id || null,
          adjustmentType: 'WASTAGE',
          reason: data.reason,
          items,
          notes: data.notes || null
        }
      });
    },
    recordCount: (data) => request('/inventory/counts', { method: 'POST', body: data }),
    getRecipe: (productId, version = null) =>
      request(`/inventory/recipes/${productId}${version ? `?version=${version}` : ''}`),
    listRecipes: (productId = '') =>
      productId ? request(`/inventory/recipes/${productId}`) : Promise.resolve({ data: [] }),
    createRecipe: (data) => {
      const components = (data.components || data.ingredients || []).map(c => ({
        inventoryItemId: c.inventoryItemId || c.item_id || c.inventory_item_id,
        quantity: c.quantity,
        uomId: c.uomId || c.uom_id || null
      }));
      return request('/inventory/recipes', {
        method: 'POST',
        body: {
          productId: data.productId || data.product_id,
          yieldQuantity: data.yieldQuantity || data.yield_quantity || '1',
          yieldUnit: data.yieldUnit || data.yield_unit || 'portion',
          instructions: data.instructions || null,
          components
        }
      });
    },
    getMapping: (productId) => request(`/inventory/mappings/${productId}`),
    listMappings: (productId = '') =>
      productId ? request(`/inventory/mappings/${productId}`) : Promise.resolve({ data: [] }),
    createMapping: (data) =>
      request('/inventory/mappings', {
        method: 'POST',
        body: {
          productId: data.productId || data.product_id,
          inventoryItemId: data.inventoryItemId || data.inventory_item_id || data.item_id,
          quantityMultiplier: data.quantityMultiplier || data.quantity_multiplier || data.conversion_ratio || '1.0'
        }
      })
  },

  // Restaurant Expense Management (Phase 5)
  expenses: {
    listCategories: (params = {}) => request(`/expenses/categories?${qs(params)}`),
    createCategory: (data) => request('/expenses/categories', { method: 'POST', body: data }),
    updateCategory: (id, data) => request(`/expenses/categories/${id}`, { method: 'PATCH', body: data }),
    seedStarterCategories: () => request('/expenses/categories/seed-starter', { method: 'POST' }),
    getDashboard: (params = {}, reqOpts = {}) => request(`/expenses/dashboard?${qs(params)}`, reqOpts),
    listRecurring: () => request('/expenses/recurring'),
    createRecurring: (data) => request('/expenses/recurring', { method: 'POST', body: data }),
    generateDueRecurring: () => request('/expenses/recurring/generate-due', { method: 'POST' }),
    create: (data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request('/expenses', { method: 'POST', headers, body: data });
    },
    review: (id, data) => request(`/expenses/${id}/review`, { method: 'POST', body: data }),
    correct: (id, data) => request(`/expenses/${id}`, { method: 'PATCH', body: data }),
    recordPayment: (id, data, idempotencyKey = null) => {
      const headers = {};
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      return request(`/expenses/${id}/payments`, { method: 'POST', headers, body: data });
    },
    reversePayment: (paymentId, data) => request(`/expenses/payments/${paymentId}/reverse`, { method: 'POST', body: data }),
    uploadAttachment: (id, file) => {
      const fd = new FormData();
      fd.append('file', file);
      return request(`/expenses/${id}/attachment`, { method: 'POST', body: fd });
    },
    downloadAttachment: async (id) => {
      const token = getToken();
      const res = await fetch(`${API_BASE}/expenses/${id}/attachment`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {}
      });
      if (!res.ok) throw new Error('Failed to download attachment');
      return res.blob();
    }
  },

  // Business Analytics & Reports
  reports: {
    getDashboard: (params = {}, reqOpts = {}) => {
      return request(`/reports/dashboard?${qs(params)}`, reqOpts);
    },
    getDaily: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/daily?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/daily?${q.toString()}`);
    },
    getWeekly: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/weekly?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/weekly?${q.toString()}`);
    },
    getMonthly: (yearOrParams, month, brandId) => {
      if (yearOrParams && typeof yearOrParams === 'object') {
        return request(`/reports/sales/monthly?${qs(yearOrParams)}`);
      }
      const q = new URLSearchParams({ year: yearOrParams, month });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/monthly?${q.toString()}`);
    },
    getFinancialYear: (yearOrParams, brandId) => {
      if (yearOrParams && typeof yearOrParams === 'object') {
        return request(`/reports/sales/financial-year?${qs(yearOrParams)}`);
      }
      const q = new URLSearchParams({ financialYear: yearOrParams });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/financial-year?${q.toString()}`);
    },
    getBrandWise: (params = {}, reqOpts = {}) => request(`/reports/sales/brand-wise?${qs(params)}`, reqOpts),
    getProductWise: (params = {}, reqOpts = {}) => request(`/reports/sales/product-wise?${qs(params)}`, reqOpts),
    getCategoryWise: (params = {}) => request(`/reports/sales/category-wise?${qs(params)}`),
    getHourly: (dateOrParams, brandId) => {
      if (dateOrParams && typeof dateOrParams === 'object') {
        return request(`/reports/sales/hourly?${qs(dateOrParams)}`);
      }
      const q = new URLSearchParams({ date: dateOrParams || '' });
      if (brandId) q.set('brandId', brandId);
      return request(`/reports/sales/hourly?${q.toString()}`);
    },
    getCashierWise: (params = {}) => request(`/reports/cashier-wise?${qs(params)}`),
    getCashierWiseDetail: (cashierId, params = {}) => request(`/reports/cashier-wise/${encodeURIComponent(cashierId)}?${qs(params)}`),
    getPaymentMethods: (params = {}) => request(`/reports/payments?${qs(params)}`),
    getPayments: (params = {}, reqOpts = {}) => request(`/reports/payments?${qs(params)}`, reqOpts),
    getCashierReconciliation: (params = {}) => request(`/reports/cashier-reconciliation?${qs(params)}`),
    getRefunds: (params = {}) => request(`/reports/refunds?${qs(params)}`),
    getTaxSummary: (params = {}) => request(`/reports/tax-summary?${qs(params)}`),
    getInventory: (locationId = '') => request(`/reports/inventory${locationId ? `?locationId=${locationId}` : ''}`),
    getProfitability: (params = {}) => request(`/reports/profitability?${qs(params)}`),
    getWastage: (params = {}) => request(`/reports/wastage?${qs(params)}`)
  },

  // Audit Logs (Phase 13)
  audit: {
    list: (params = {}) => request(`/audit-logs?${qs(params)}`)
  },

  // Database Backup & Disaster Recovery (Phase 13)
  backup: {
    list: () => request('/backups'),
    create: () => request('/backups/create', { method: 'POST' }),
    verify: (filename) => request(`/backups/verify/${encodeURIComponent(filename)}`, { method: 'POST' }),
    testRestore: (filename) => request('/backups/restore-test', { method: 'POST', body: { filename } }),
    getDownloadUrl: (filename) => `/api/v1/backups/download/${encodeURIComponent(filename)}`
  },

  // Real-Time WebSocket Ticket & Event Replay (Phase B)
  realtime: {
    getTicket: () => request('/realtime/ticket', { method: 'POST', noRetry: true }),
    getEvents: (sinceSeq = 0, limit = 200) =>
      request(`/realtime/events?sinceSeq=${encodeURIComponent(sinceSeq)}&limit=${encodeURIComponent(limit)}`, {
        noRetry: true
      }),
    getMetrics: (reqOpts = {}) => request('/realtime/metrics', reqOpts)
  },

  // Digital Menu & Waiter-Approved QR Orders (Staff)
  digitalMenu: {
    getSettings: () => request('/digital-menu/settings'),
    updateSettings: (data) => request('/digital-menu/settings', { method: 'PATCH', body: data }),
    getCatalog: () => request('/digital-menu/catalog'),
    updateItem: (productId, data) => request(`/digital-menu/items/${productId}`, { method: 'PATCH', body: data }),
    updateCategory: (categoryId, data) => request(`/digital-menu/categories/${categoryId}`, { method: 'PATCH', body: data }),
    listQrCodes: () => request('/digital-menu/qr-codes'),
    toggleQr: (tableId, enabled) => request(`/digital-menu/qr-codes/${tableId}/toggle`, { method: 'PATCH', body: { enabled } }),
    regenerateQr: (tableId) => request(`/digital-menu/qr-codes/${tableId}/regenerate`, { method: 'POST' }),
    listOrders: (params = {}) => request(`/digital-menu/orders${qs(params) ? `?${qs(params)}` : ''}`),
    approveOrder: (requestId, data = {}) => request(`/digital-menu/orders/${requestId}/approve`, { method: 'POST', body: data }),
    reviseOrder: (requestId, data = {}) => request(`/digital-menu/orders/${requestId}/revise`, { method: 'POST', body: data }),
    rejectOrder: (requestId, data = {}) => request(`/digital-menu/orders/${requestId}/reject`, { method: 'POST', body: data }),
    listServiceCalls: (params = {}) => request(`/digital-menu/service-calls${qs(params) ? `?${qs(params)}` : ''}`),
    acknowledgeServiceCall: (callId) => request(`/digital-menu/service-calls/${callId}/acknowledge`, { method: 'POST' }),
    resolveServiceCall: (callId) => request(`/digital-menu/service-calls/${callId}/resolve`, { method: 'POST' })
  },

  // Public Customer QR Digital Menu (Unauthenticated + X-Guest-Token)
  publicMenu: {
    resolveTable: (tableToken, guestToken = null) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}`, {
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    confirmTable: (tableToken, data = {}, guestToken = null) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/confirm-table`, {
        method: 'POST',
        body: data,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    getCatalog: (tableToken) => request(`/public/menu/${encodeURIComponent(tableToken)}/catalog`),
    getSession: (tableToken, guestToken) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/session`, {
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    requestJoin: (tableToken, guestToken, data = {}) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/join-request`, {
        method: 'POST',
        body: data,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    submitOrder: (tableToken, guestToken, data, idempotencyKey) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/orders`, {
        method: 'POST',
        body: data,
        headers: {
          ...(guestToken ? { 'X-Guest-Token': guestToken } : {}),
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {})
        }
      }),
    listOrders: (tableToken, guestToken) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/orders`, {
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    confirmRevision: (tableToken, guestToken, requestId) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/orders/${requestId}/confirm-revision`, {
        method: 'POST',
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    cancelOrder: (tableToken, guestToken, requestId) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/orders/${requestId}/cancel`, {
        method: 'POST',
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    callWaiter: (tableToken, guestToken = null, idempotencyKey = null) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/service-calls`, {
        method: 'POST',
        headers: {
          ...(guestToken ? { 'X-Guest-Token': guestToken } : {}),
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {})
        }
      }),
    getActiveServiceCall: (tableToken, guestToken = null, callId = null) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/service-calls/active${callId ? `?callId=${encodeURIComponent(callId)}` : ''}`, {
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    realtimeTicket: (tableToken, guestToken) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/realtime/ticket`, {
        method: 'POST',
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      }),
    realtimeEvents: (tableToken, guestToken, sinceSeq = 0, limit = 200) =>
      request(`/public/menu/${encodeURIComponent(tableToken)}/realtime/events?sinceSeq=${encodeURIComponent(sinceSeq)}&limit=${encodeURIComponent(limit)}`, {
        noRetry: true,
        headers: guestToken ? { 'X-Guest-Token': guestToken } : {}
      })
  }
};
