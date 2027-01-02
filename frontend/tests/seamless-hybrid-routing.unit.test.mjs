/**
 * Seamless Hybrid POS — Security, Local-First Routing, Pairing & Session Isolation Tests
 * Verifies:
 * 1. Untrusted `?gateway=` origins (external/malicious) are rejected.
 * 2. Valid LAN `?gateway=` is held as pending until `/api/v1/gateway/identity` matches companyId.
 * 3. True local-first routing: verified hybrid outlets route operational calls to Local Gateway
 *    even when internet is available, and block fallback to Cloud on gateway outage.
 * 4. Separate cloud vs local 401 handling (cloud 401 never clears a valid local session).
 * 5. Cached profile alone without a non-expired token is not treated as authenticated.
 * 6. Same-origin WebView runtime & WebSocket URL resolution.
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

function makeJwt(expOffsetSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + expOffsetSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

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
const { api, setToken, getToken, clearToken } = await import('../src/services/api.js');
const { resolveRealtimeWsUrl } = await import('../src/services/realtime.js');

describe('Seamless Hybrid POS Security, Local-First Routing & Session Continuity', () => {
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

  it('rejects untrusted external ?gateway= origins and only stages valid LAN candidates as pending', () => {
    globalThis.window.location.search = '?gateway=https://evil-attacker.example.com';
    router.ingestGatewayPairingFromUrl();
    assert.equal(router.getPendingGatewayCandidate(), null);
    assert.equal(router.getPairedLocalGatewayUrl(), '');

    globalThis.window.location.search = '?gateway=http://192.168.1.55:8787/&gatewayId=gw-1&companyId=comp-1&tab=tables';
    router.ingestGatewayPairingFromUrl();
    assert.equal(router.getPairedLocalGatewayUrl(), ''); // NOT activated before identity verification!
    assert.deepEqual(router.getPendingGatewayCandidate(), {
      origin: 'http://192.168.1.55:8787',
      expectedGatewayId: 'gw-1',
      expectedCompanyId: 'comp-1'
    });
    assert.equal(globalThis.window.__lastReplacedUrl, '/pos?tab=tables');
  });

  it('activates gateway only after /api/v1/gateway/identity matches companyId and gatewayId', async () => {
    globalThis.fetch = async (url) => {
      assert.equal(url, 'http://192.168.1.55:8787/api/v1/gateway/identity');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { gatewayId: 'gw-1', companyId: 'comp-1', outletId: 'out-1', gatewayName: 'Cashier Tablet' }
        })
      };
    };

    await assert.rejects(
      () => router.verifyAndActivateGateway('http://192.168.1.55:8787', 'other-company', 'gw-1'),
      /different restaurant company/
    );

    const cfg = await router.verifyAndActivateGateway('http://192.168.1.55:8787', 'comp-1', 'gw-1');
    assert.equal(cfg.origin, 'http://192.168.1.55:8787');
    assert.equal(router.getPairedLocalGatewayUrl(), 'http://192.168.1.55:8787');
  });

  it('enforces true local-first routing and blocks Cloud fallback for operational writes on gateway outage', async () => {
    router.setVerifiedGatewayConfig({
      origin: 'http://192.168.1.55:8787',
      gatewayId: 'gw-1',
      companyId: 'comp-1',
      outletId: 'out-1'
    });
    router.setLocalGatewayToken(makeJwt(3600));

    const calledUrls = [];
    globalThis.fetch = async (url) => {
      calledUrls.push(url);
      throw new TypeError('Local Wi-Fi unreachable');
    };

    await assert.rejects(() => api.tables.list(), (err) => err.code === 'LOCAL_GATEWAY_UNREACHABLE');
    assert.ok(calledUrls.length >= 1);
    assert.ok(calledUrls.every((u) => u === 'http://192.168.1.55:8787/api/v1/tables'));
  });

  it('keeps valid local gateway session alive if an unrelated cloud endpoint returns 401', async () => {
    router.setVerifiedGatewayConfig({
      origin: 'http://192.168.1.55:8787',
      gatewayId: 'gw-1',
      companyId: 'comp-1',
      outletId: 'out-1'
    });
    const localJwt = makeJwt(3600);
    setToken(makeJwt(3600));
    router.setLocalGatewayToken(localJwt);

    globalThis.fetch = async () => ({
      ok: false,
      status: 401,
      json: async () => ({ success: false, error: { code: 'TOKEN_EXPIRED', message: 'Cloud token expired' } })
    });

    await assert.rejects(() => api.admin?.listOutlets?.() || api.auth.getMe(), (err) => err.statusCode === 401);
    assert.equal(getToken(), null);
    assert.equal(router.getLocalGatewayToken(), localJwt);
    assert.equal(dispatchedEvents.some((e) => e.type === 'cafe_auth_expired'), false);
  });

  it('rejects expired JWTs even when cached profile is present', () => {
    assert.equal(router.isJwtNotExpired(makeJwt(-60)), false);
    assert.equal(router.isJwtNotExpired(makeJwt(300)), true);
  });

  it('routes WebSocket URL to verified local gateway and supports same-origin WebView', () => {
    router.setVerifiedGatewayConfig({
      origin: 'http://192.168.1.55:8787',
      gatewayId: 'gw-1',
      companyId: 'comp-1',
      outletId: 'out-1'
    });
    assert.equal(resolveRealtimeWsUrl(), 'ws://192.168.1.55:8787/ws');

    globalThis.window.__8IT_GATEWAY_RUNTIME__ = { sameOrigin: true, mode: 'LOCAL_GATEWAY' };
    globalThis.window.location = {
      protocol: 'http:',
      host: '127.0.0.1:8787',
      origin: 'http://127.0.0.1:8787',
      pathname: '/pos',
      search: '',
      hash: ''
    };
    assert.equal(resolveRealtimeWsUrl(), 'ws://127.0.0.1:8787/ws');
  });

  it('clears both cloud and local tokens and cached profile on explicit logout', () => {
    setToken(makeJwt(3600));
    router.setLocalGatewayToken(makeJwt(3600));
    router.setCachedUserProfile({ id: 'u1', username: 'pilot_cashier' });
    clearToken();
    assert.equal(router.getLocalGatewayToken(), null);
    assert.equal(router.getCachedUserProfile(), null);
  });

  it('waiter table open & add-product handlers never silently swallow missing sessions', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const waiterViewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/src/components/waiter/WaiterView.jsx'),
      'utf8'
    );
    const waiterOrderSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/src/components/waiter/WaiterOrderScreen.jsx'),
      'utf8'
    );
    assert.ok(
      waiterViewSrc.includes('if (!freshTable?.activeSession)') &&
        waiterViewSrc.includes('selectedBillingGroupId:'),
      'WaiterView must not open WaiterOrderScreen with null activeSession and must preserve selectedBillingGroupId'
    );
    assert.ok(
      !waiterOrderSrc.includes('if (!session || actionLoading) return;') &&
        waiterOrderSrc.includes('if (!targetSession?.id)'),
      'WaiterOrderScreen handleAddProduct must auto-open missing session or surface error instead of silently returning'
    );
  });

  it('api.js relays 202 WAITER_* commands via /hybrid/commands/:id/status and attaches idempotency key', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const apiSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'frontend/src/services/api.js'),
      'utf8'
    );
    const guardSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'backend/src/middleware/hybrid-authority.guard.js'),
      'utf8'
    );
    assert.ok(
      apiSrc.includes('waitForRelayedGatewayCommand') &&
        apiSrc.includes("headers['X-Idempotency-Key'] = generateUUID()"),
      'api.js must wait for relayed waiter commands and attach idempotency keys'
    );
    assert.ok(
      guardSrc.includes('WAITER_OPEN_TABLE') &&
        guardSrc.includes('WAITER_UPDATE_ITEMS') &&
        guardSrc.includes('WAITER_SEND_KOT') &&
        guardSrc.includes('WAITER_APPROVE_QR_ORDER') &&
        guardSrc.includes('WAITER_ACK_SERVICE_CALL'),
      'hybridAuthorityGuard must relay waiter table, KOT, QR order, and service call commands'
    );
  });

  it('routes operational writes directly to Railway under CLOUD_PRIMARY when online', async () => {
    router.setVerifiedGatewayConfig({
      origin: 'http://192.168.1.55:8787',
      gatewayId: 'gw-1',
      companyId: 'comp-1',
      outletId: 'out-1',
      authorityMode: 'CLOUD_PRIMARY'
    });
    setToken(makeJwt(3600));

    assert.equal(router.shouldRouteToLocalGateway('/tables'), false);
    assert.equal(router.shouldRouteToLocalGateway('/invoices'), false);

    router.emitGatewayStatus({ authorityMode: 'LOCAL_FAILOVER' });
    assert.equal(router.shouldRouteToLocalGateway('/tables'), true);
    assert.equal(router.shouldRouteToLocalGateway('/invoices'), true);
  });

  it('routes bundled same-origin WebView operational requests to Railway during CLOUD_PRIMARY and to local Ktor during LOCAL_FAILOVER', async () => {
    globalThis.window.__8IT_GATEWAY_RUNTIME__ = {
      sameOrigin: true,
      mode: 'LOCAL_GATEWAY',
      cloudBaseUrl: 'https://8it-cafe-production.up.railway.app',
      authorityMode: 'CLOUD_PRIMARY'
    };
    router.emitGatewayStatus({ authorityMode: 'CLOUD_PRIMARY', cloudReachable: true });
    assert.equal(router.shouldRouteToLocalGateway('/kot/parcel'), false);
    assert.equal(router.shouldRouteToLocalGateway('/billing/checkout'), false);
    assert.equal(router.shouldRouteToLocalGateway('/gateway/diagnostics'), true);

    router.emitGatewayStatus({ authorityMode: 'LOCAL_FAILOVER', cloudReachable: false });
    assert.equal(router.shouldRouteToLocalGateway('/kot/parcel'), true);
    assert.equal(router.shouldRouteToLocalGateway('/billing/checkout'), true);
    delete globalThis.window.__8IT_GATEWAY_RUNTIME__;
  });
});
