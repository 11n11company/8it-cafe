/**
 * Seamless Hybrid POS — Frontend Local-First Routing, Failover & Session Tests
 * Verifies:
 * 1. Zero manual mode toggle: ?gateway=<origin> auto-pairs & cleans URL.
 * 2. Local-first routing when paired local gateway is reachable.
 * 3. Automatic cloud-to-local failover on WAN/Railway outage without logout.
 * 4. Dual-token handling (cloud JWT vs local gateway JWT).
 * 5. Same-origin WebView runtime isolation & WebSocket URL resolution.
 * 6. Offline cached user profile persistence.
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear()
  };
}

// Install minimal browser globals before importing ES modules
const memLocal = createMemoryStorage();
const memSession = createMemoryStorage();
const dispatchedEvents = [];

globalThis.localStorage = memLocal;
globalThis.sessionStorage = memSession;
globalThis.CustomEvent = class CustomEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.detail = init.detail;
  }
};
globalThis.window = {
  location: {
    protocol: 'https:',
    host: '8it-cafe-frontend.vercel.app',
    origin: 'https://8it-cafe-frontend.vercel.app',
    pathname: '/pos',
    search: '',
    hash: ''
  },
  history: {
    replaceState: (_s, _t, url) => {
      globalThis.window.__lastReplacedUrl = url;
    }
  },
  localStorage: memLocal,
  sessionStorage: memSession,
  dispatchEvent: (ev) => dispatchedEvents.push(ev),
  __8IT_GATEWAY_RUNTIME__: undefined
};

const router = await import('../src/services/gatewayRouter.js');
const { api, setToken, clearToken } = await import('../src/services/api.js');
const { resolveRealtimeWsUrl } = await import('../src/services/realtime.js');

describe('Seamless Hybrid POS Frontend Routing & Auth Continuity', () => {
  beforeEach(() => {
    memLocal.clear();
    memSession.clear();
    dispatchedEvents.length = 0;
    globalThis.window.__8IT_GATEWAY_RUNTIME__ = undefined;
    globalThis.window.location = {
      protocol: 'https:',
      host: '8it-cafe-frontend.vercel.app',
      origin: 'https://8it-cafe-frontend.vercel.app',
      pathname: '/pos',
      search: '',
      hash: ''
    };
    router.resetGatewayTestState();
  });

  it('auto-pairs local gateway from ?gateway= query parameter and strips it from URL', () => {
    globalThis.window.location.search = '?gateway=http://192.168.1.55:8787/&tab=tables';
    const paired = router.ingestGatewayPairingFromUrl();
    assert.equal(paired, 'http://192.168.1.55:8787');
    assert.equal(router.getPairedLocalGatewayUrl(), 'http://192.168.1.55:8787');
    assert.equal(globalThis.window.__lastReplacedUrl, '/pos?tab=tables');
  });

  it('automatically fails over from unreachable Cloud to paired Local Android Gateway without logout', async () => {
    router.setPairedLocalGatewayUrl('http://192.168.1.55:8787');
    setToken('cloud-jwt-token');
    router.setLocalGatewayToken('local-gateway-jwt');
    router.setCachedUserProfile({ id: 'u1', username: 'pilot_cashier', role: 'CASHIER' });

    const calls = [];
    globalThis.fetch = async (url, opts) => {
      calls.push({ url, auth: opts?.headers?.Authorization });
      if (url.startsWith('https://8it-cafe-frontend.vercel.app/api/v1') || url.startsWith('/api/v1')) {
        throw new TypeError('Failed to fetch');
      }
      if (url === 'http://192.168.1.55:8787/api/v1/health') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { status: 'healthy', mode: 'LOCAL_GATEWAY' } })
        };
      }
      if (url === 'http://192.168.1.55:8787/api/v1/tables') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [{ id: 't1', tableNumber: 'T1' }] })
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const res = await api.tables.list();
    assert.equal(res.success, true);
    assert.equal(res.data[0].tableNumber, 'T1');
    assert.ok(calls.some((c) => c.url === 'http://192.168.1.55:8787/api/v1/tables' && c.auth === 'Bearer local-gateway-jwt'));
    assert.equal(dispatchedEvents.some((e) => e.type === 'cafe_auth_expired'), false);
    assert.equal(router.getCachedUserProfile().username, 'pilot_cashier');
  });

  it('routes WebSocket URL to paired local gateway when local gateway is active', () => {
    router.setPairedLocalGatewayUrl('http://192.168.1.55:8787');
    router.emitGatewayStatus({ localGatewayReachable: true, activeRoute: 'local_gateway' });
    assert.equal(resolveRealtimeWsUrl(), 'ws://192.168.1.55:8787/ws');
  });

  it('forces same-origin API & WebSocket routing inside Android WebView runtime', () => {
    globalThis.window.__8IT_GATEWAY_RUNTIME__ = { sameOrigin: true, mode: 'LOCAL_GATEWAY' };
    globalThis.window.location = {
      protocol: 'http:',
      host: '127.0.0.1:8787',
      origin: 'http://127.0.0.1:8787',
      pathname: '/pos',
      search: '',
      hash: ''
    };
    assert.equal(router.shouldPreferLocalGateway('/invoices'), true);
    assert.equal(resolveRealtimeWsUrl(), 'ws://127.0.0.1:8787/ws');
  });

  it('clears both cloud and local tokens and cached profile on explicit logout', () => {
    setToken('cloud-jwt');
    router.setLocalGatewayToken('local-jwt');
    router.setCachedUserProfile({ id: 'u1', username: 'pilot_cashier' });
    clearToken();
    assert.equal(router.getLocalGatewayToken(), null);
    assert.equal(router.getCachedUserProfile(), null);
  });
});
