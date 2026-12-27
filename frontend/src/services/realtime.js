import { api, getBackendBaseUrl } from './api.js';
import { getGatewayRouterState, getPairedLocalGatewayUrl, isSameOriginGateway } from './gatewayRouter.js';

const MAX_SEEN_IDS = 2000;
const BASE_BACKOFF_MS = 1000;
const MAX_BACKOFF_MS = 30000;

/**
 * Resolves the direct WebSocket URL for the active operational backend
 * (Local Android Gateway when paired/same-origin, or Railway Cloud).
 * Never routes persistent WebSocket upgrades through the Vercel /api rewrite.
 */
export function resolveRealtimeWsUrl() {
  if (isSameOriginGateway() && typeof window !== 'undefined' && window.location) {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProtocol}//${window.location.host}/ws`;
  }

  const routerState = getGatewayRouterState();
  const pairedLocal = getPairedLocalGatewayUrl();
  if (pairedLocal && (routerState.localGatewayReachable || routerState.activeRoute === 'local_gateway')) {
    try {
      const parsed = new URL(pairedLocal);
      const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProtocol}//${parsed.host}/ws`;
    } catch {
      // ignore invalid URL
    }
  }

  const explicitWsUrl =
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.VITE_WS_URL) ||
    (typeof process !== 'undefined' && process.env && process.env.VITE_WS_URL) ||
    '';

  if (explicitWsUrl) {
    const clean = explicitWsUrl.trim().replace(/\/+$/, '');
    return clean.endsWith('/ws') ? clean : `${clean}/ws`;
  }

  const httpBase = getBackendBaseUrl();
  try {
    const parsed = new URL(httpBase);
    const wsProtocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProtocol}//${parsed.host}/ws`;
  } catch {
    if (typeof window !== 'undefined' && window.location) {
      const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      return `${wsProtocol}//${window.location.host}/ws`;
    }
    return 'ws://localhost:5000/ws';
  }
}

export class RealtimeClient {
  constructor({
    fetchTicket = () => api.realtime.getTicket(),
    fetchEventsSince = (sinceSeq) => api.realtime.getEvents(sinceSeq, 200),
    getWsUrl = resolveRealtimeWsUrl,
    WebSocketImpl = typeof WebSocket !== 'undefined' ? WebSocket : null
  } = {}) {
    this.fetchTicket = fetchTicket;
    this.fetchEventsSince = fetchEventsSince;
    this.getWsUrl = getWsUrl;
    this.WebSocketImpl = WebSocketImpl;

    this.ws = null;
    this.status = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'disabled'
    this.principalKey = null;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.connectPromise = null;
    this.hasConnectedOnce = false;
    this.lastSeq = 0;
    this.seenEventIds = new Set();
    this.subscribers = new Set(); // { eventTypes: Set<string>|null, handler: fn }
    this.statusListeners = new Set();
    this.disabledCooldownUntil = 0;
    this.disposed = false;
  }

  setStatus(nextStatus) {
    if (this.status === nextStatus) return;
    this.status = nextStatus;
    for (const listener of this.statusListeners) {
      try {
        listener(nextStatus);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  onStatusChange(listener) {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => this.statusListeners.delete(listener);
  }

  subscribe(eventTypes, handler) {
    const typeSet = Array.isArray(eventTypes) && eventTypes.length > 0 ? new Set(eventTypes) : null;
    const entry = { typeSet, handler };
    this.subscribers.add(entry);
    return () => this.subscribers.delete(entry);
  }

  /**
   * Reusable customer-specific subscription contract for the future digital menu.
   * Strictly scoped to `order.updated` (matching tableSessionId) and `menu.availability_changed`.
   */
  subscribeCustomerOrder(tableSessionId, handler) {
    return this.subscribe(['order.updated', 'menu.availability_changed'], (evt) => {
      if (evt.type === 'order.updated') {
        if (!tableSessionId || evt.tableSessionId !== tableSessionId) return;
      }
      handler(evt);
    });
  }

  recordAndDispatchEvent(event) {
    if (!event || !event.id) return false;
    if (this.seenEventIds.has(event.id)) return false;

    this.seenEventIds.add(event.id);
    if (this.seenEventIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenEventIds.values().next().value;
      this.seenEventIds.delete(oldest);
    }

    if (typeof event.seq === 'number' && event.seq > this.lastSeq) {
      this.lastSeq = event.seq;
    }

    for (const sub of this.subscribers) {
      if (!sub.typeSet || sub.typeSet.has(event.type) || sub.typeSet.has('*')) {
        try {
          sub.handler(event);
        } catch {
          // isolate subscriber failures
        }
      }
    }
    return true;
  }

  emitResync(reason) {
    const synthetic = {
      id: `resync-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      type: 'realtime.resync',
      payload: { reason }
    };
    for (const sub of this.subscribers) {
      if (!sub.typeSet || sub.typeSet.has('realtime.resync') || sub.typeSet.has('*')) {
        try {
          sub.handler(synthetic);
        } catch {
          // ignore
        }
      }
    }
  }

  async recoverMissedEvents(reason = 'reconnect') {
    if (this.lastSeq <= 0) {
      if (reason !== 'initial') this.emitResync(reason);
      return;
    }

    try {
      const res = await this.fetchEventsSince(this.lastSeq);
      const data = res?.data || res;
      if (data?.requiresFullResync) {
        this.emitResync('retention_expired');
      }
      if (Array.isArray(data?.events)) {
        for (const evt of data.events) {
          this.recordAndDispatchEvent(evt);
        }
      }
      if (typeof data?.latestSeq === 'number' && data.latestSeq > this.lastSeq) {
        this.lastSeq = data.latestSeq;
      }
      if (reason === 'resync_required' || reason === 'reconnect') {
        this.emitResync(reason);
      }
    } catch {
      this.emitResync('replay_failed');
    }
  }

  scheduleReconnect() {
    if (this.disposed || !this.principalKey || this.status === 'disabled') return;
    if (this.reconnectTimer) return;

    this.reconnectAttempt += 1;
    const exp = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, Math.min(this.reconnectAttempt - 1, 5)));
    const jitter = Math.floor(Math.random() * 500);
    const delayMs = exp + jitter;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  async connect({ companyId, userId, roleCode }) {
    if (!companyId || !userId) {
      this.disconnect();
      return;
    }

    const nextKey = `${companyId}:${userId}:${roleCode || ''}`;
    if (this.principalKey === nextKey && (this.ws || this.connectPromise)) {
      return this.connectPromise;
    }
    if (this.status === 'disabled' && Date.now() < this.disabledCooldownUntil) {
      return null;
    }

    if (this.principalKey && this.principalKey !== nextKey) {
      this.disconnect();
    }

    this.disposed = false;
    this.principalKey = nextKey;
    return this.openSocket();
  }

  async openSocket() {
    if (this.disposed || !this.principalKey || !this.WebSocketImpl) return null;
    if (this.connectPromise) return this.connectPromise;

    this.setStatus('connecting');

    this.connectPromise = (async () => {
      try {
        const ticketRes = await this.fetchTicket();
        const ticket = ticketRes?.data?.ticket || ticketRes?.ticket;
        if (!ticket) {
          throw new Error('Missing WebSocket connection ticket');
        }

        const wsUrl = `${this.getWsUrl()}?ticket=${encodeURIComponent(ticket)}`;
        const ws = new this.WebSocketImpl(wsUrl);
        this.ws = ws;

        ws.onopen = () => {
          const isReconnect = this.hasConnectedOnce;
          this.hasConnectedOnce = true;
          this.reconnectAttempt = 0;
          this.setStatus('connected');
          if (isReconnect) {
            this.recoverMissedEvents('reconnect');
          }
        };

        ws.onmessage = (msgEvent) => {
          let parsed;
          try {
            parsed = JSON.parse(msgEvent.data);
          } catch {
            return;
          }
          if (parsed?.kind === 'event' && parsed.data) {
            this.recordAndDispatchEvent(parsed.data);
          } else if (parsed?.kind === 'resync_required') {
            this.recoverMissedEvents('resync_required');
          }
        };

        ws.onclose = (closeEvent) => {
          if (this.ws === ws) this.ws = null;
          if (closeEvent?.code === 4001) {
            // Session expired or revoked
            this.disconnect();
            return;
          }
          if (!this.disposed && this.principalKey) {
            this.setStatus('disconnected');
            this.scheduleReconnect();
          }
        };

        ws.onerror = () => {
          // onclose handles reconnect
        };
      } catch (err) {
        if (err?.code === 'REALTIME_DISABLED' || err?.status === 503) {
          this.disabledCooldownUntil = Date.now() + 5 * 60 * 1000;
          this.setStatus('disabled');
        } else {
          this.setStatus('disconnected');
          if (err?.status !== 401 && err?.status !== 403) {
            this.scheduleReconnect();
          }
        }
      } finally {
        this.connectPromise = null;
      }
    })();

    return this.connectPromise;
  }

  handleVisibilityChange(isHidden) {
    if (isHidden) return;
    if (!this.principalKey || this.disposed) return;
    if (this.status === 'disabled' && Date.now() < this.disabledCooldownUntil) return;
    if ((this.status === 'disconnected' || this.status === 'disabled') && !this.ws && !this.connectPromise) {
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.openSocket();
    } else if (this.status === 'connected') {
      this.recoverMissedEvents('visibility');
    }
  }

  disconnect() {
    this.disposed = true;
    this.principalKey = null;
    this.hasConnectedOnce = false;
    this.reconnectAttempt = 0;
    this.lastSeq = 0;
    this.disabledCooldownUntil = 0;
    this.seenEventIds.clear();

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connectPromise = null;
    this.setStatus('disconnected');
  }
}

export const realtimeClient = new RealtimeClient();
