const { WebSocketServer, WebSocket } = require('ws');
const { Client } = require('pg');
const { config } = require('../config/env');
const { getDatabaseConfig } = require('../../../database/db-config');
const { pool } = require('../config/database');
const { verifyAgentToken } = require('../utils/jwt');
const logger = require('../utils/logger');
const {
  REALTIME_CHANNEL,
  isPrincipalAuthorizedForEvent,
  consumeConnectionTicket,
  cleanupRealtimeRetention
} = require('../services/realtime-events.service');

const MAX_MESSAGE_BYTES = 16 * 1024;
const MAX_BUFFERED_BYTES = 256 * 1024;
const HEARTBEAT_INTERVAL_MS = 25000;
const SESSION_CHECK_INTERVAL_MS = 60000;
const RETENTION_CLEANUP_INTERVAL_MS = 3600000;
const UPGRADE_RATE_WINDOW_MS = 60000;
const UPGRADE_RATE_MAX_PER_IP = 60;
const MAX_TOTAL_CONNECTIONS = 1000;
const MAX_CONNECTIONS_PER_COMPANY = 200;
const REPORT_COALESCE_MS = 1000;

function isRealtimeEnabled() {
  return process.env.ENABLE_REALTIME_WS === 'true';
}

function isOriginAllowed(origin) {
  if (!origin) return true;
  const allowedOrigins = config.allowedOrigins || ['http://localhost:5173'];
  return allowedOrigins.some((allowed) => {
    if (allowed === '*') return config.NODE_ENV !== 'production';
    return allowed === origin;
  });
}

function createRealtimeHub({ httpServer, dbPool = pool, dbConfigOverride = null, upgradeRateMaxPerIp = UPGRADE_RATE_MAX_PER_IP } = {}) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES
  });

  const clientsByCompany = new Map();
  const upgradeRateByIp = new Map();
  const pendingCoalescedReports = new Map();

  let listenerClient = null;
  let listenerConnected = false;
  let listenerReconnects = 0;
  let listenerReconnectTimer = null;
  let heartbeatTimer = null;
  let sessionCheckTimer = null;
  let retentionCleanupTimer = null;
  let isShuttingDown = false;

  const metrics = {
    eventsReceivedFromPg: 0,
    eventsDelivered: 0,
    droppedSlowClients: 0,
    rejectedUpgrades: 0
  };

  function checkUpgradeRateLimit(ip) {
    const now = Date.now();
    const key = ip || 'unknown';
    const entry = upgradeRateByIp.get(key);
    if (!entry || now - entry.windowStart > UPGRADE_RATE_WINDOW_MS) {
      upgradeRateByIp.set(key, { windowStart: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= upgradeRateMaxPerIp;
  }

  function addClient(ws, principal) {
    ws.principal = principal;
    ws.isAlive = true;
    ws.lastDeliveredSeq = 0;
    ws.seenEventIds = new Set();

    let set = clientsByCompany.get(principal.companyId);
    if (!set) {
      set = new Set();
      clientsByCompany.set(principal.companyId, set);
    }
    set.add(ws);
  }

  function removeClient(ws) {
    const companyId = ws.principal?.companyId;
    if (!companyId) return;
    const set = clientsByCompany.get(companyId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) clientsByCompany.delete(companyId);
    }
  }

  function sendJson(ws, payloadObj) {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      metrics.droppedSlowClients += 1;
      try {
        ws.close(4008, 'Slow client backpressure exceeded');
      } catch {
        // ignore
      }
      removeClient(ws);
      return false;
    }
    ws.send(JSON.stringify(payloadObj));
    return true;
  }

  function dispatchEventToLocalClients(event) {
    const companyClients = clientsByCompany.get(event.companyId);
    if (!companyClients || companyClients.size === 0) return;

    for (const ws of Array.from(companyClients)) {
      if (!isPrincipalAuthorizedForEvent(ws.principal, event)) continue;
      if (ws.seenEventIds.has(event.id)) continue;

      ws.seenEventIds.add(event.id);
      if (ws.seenEventIds.size > 2000) {
        const oldest = ws.seenEventIds.values().next().value;
        ws.seenEventIds.delete(oldest);
      }
      if (event.seq && (!ws.lastDeliveredSeq || event.seq > ws.lastDeliveredSeq)) {
        ws.lastDeliveredSeq = event.seq;
      }

      if (sendJson(ws, { kind: 'event', data: event })) {
        metrics.eventsDelivered += 1;
      }
    }
  }

  function handlePgNotification(msg) {
    if (!msg || msg.channel !== REALTIME_CHANNEL || !msg.payload) return;
    let event;
    try {
      event = JSON.parse(msg.payload);
    } catch {
      return;
    }
    metrics.eventsReceivedFromPg += 1;

    if (event.type === 'reports.invalidate') {
      const existingTimer = pendingCoalescedReports.get(event.companyId);
      if (existingTimer) {
        clearTimeout(existingTimer.timer);
      }
      const timer = setTimeout(() => {
        pendingCoalescedReports.delete(event.companyId);
        dispatchEventToLocalClients(event);
      }, REPORT_COALESCE_MS);
      pendingCoalescedReports.set(event.companyId, { timer, event });
      return;
    }

    dispatchEventToLocalClients(event);
  }

  function broadcastResyncRequired() {
    for (const set of clientsByCompany.values()) {
      for (const ws of set) {
        sendJson(ws, { kind: 'resync_required', ts: new Date().toISOString() });
      }
    }
  }

  async function startPgListener() {
    if (isShuttingDown || !isRealtimeEnabled()) return;
    try {
      const cfg = dbConfigOverride || getDatabaseConfig(process.env);
      const client = new Client(cfg);
      listenerClient = client;

      client.on('notification', handlePgNotification);
      client.on('error', (err) => {
        logger.warn('PostgreSQL LISTEN client error', { error: err.message });
      });
      client.on('end', () => {
        listenerConnected = false;
        if (!isShuttingDown) {
          scheduleListenerReconnect();
        }
      });

      await client.connect();
      await client.query(`LISTEN ${REALTIME_CHANNEL}`);
      const wasReconnect = listenerReconnects > 0;
      listenerConnected = true;
      logger.info('PostgreSQL LISTEN channel subscribed', { channel: REALTIME_CHANNEL });
      if (wasReconnect) {
        broadcastResyncRequired();
      }
    } catch (err) {
      listenerConnected = false;
      logger.warn('Failed to start PostgreSQL LISTEN client', { error: err.message });
      if (!isShuttingDown) {
        scheduleListenerReconnect();
      }
    }
  }

  function scheduleListenerReconnect() {
    if (isShuttingDown || listenerReconnectTimer) return;
    listenerReconnects += 1;
    const base = Math.min(30000, 1000 * Math.pow(2, Math.min(listenerReconnects, 5)));
    const jitter = Math.floor(Math.random() * 500);
    listenerReconnectTimer = setTimeout(() => {
      listenerReconnectTimer = null;
      startPgListener();

  if (isRealtimeEnabled()) {
    retentionCleanupTimer = setInterval(() => {
      cleanupRealtimeRetention(dbPool).catch((err) => {
        logger.warn('Realtime retention cleanup failed', { error: err.message });
      });
    }, RETENTION_CLEANUP_INTERVAL_MS);
    retentionCleanupTimer.unref();
  }
    }, base + jitter);
    listenerReconnectTimer.unref();
  }

  async function authenticateUpgrade(req) {
    const reqUrl = new URL(req.url, 'http://localhost');
    if (reqUrl.pathname !== '/ws') return { ok: false, code: 404, message: 'Not Found' };
    if (!isRealtimeEnabled()) return { ok: false, code: 503, message: 'Realtime Disabled' };

    const origin = req.headers.origin || null;
    if (!isOriginAllowed(origin)) {
      return { ok: false, code: 403, message: 'Origin Not Allowed' };
    }

    const clientIp = req.socket?.remoteAddress || 'unknown';
    if (!checkUpgradeRateLimit(clientIp)) {
      return { ok: false, code: 429, message: 'Rate Limit Exceeded' };
    }

    // 1. Short-lived single-use connection ticket (preferred for browsers)
    const ticket = reqUrl.searchParams.get('ticket');
    if (ticket) {
      const principal = await consumeConnectionTicket(dbPool, ticket, origin);
      if (!principal || (principal.principalType === 'CUSTOMER' && !principal.tableSessionId && !principal.guestSessionId)) {
        return { ok: false, code: 401, message: 'Invalid or Expired Ticket' };
      }
      const totalClients = Array.from(clientsByCompany.values()).reduce((sum, s) => sum + s.size, 0);
      if (totalClients >= MAX_TOTAL_CONNECTIONS) {
        return { ok: false, code: 503, message: 'WebSocket connection limit reached' };
      }
      const companyCount = clientsByCompany.get(principal.companyId)?.size || 0;
      if (companyCount >= MAX_CONNECTIONS_PER_COMPANY) {
        return { ok: false, code: 429, message: 'Tenant WebSocket connection limit reached' };
      }
      return { ok: true, principal };
    }

    // 2. Bearer Authorization header (Android Print Agent only — never in URL!)
    const authHeader = req.headers.authorization || '';
    if (authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      try {
        const decoded = verifyAgentToken(token);
        const agentId = decoded?.sub;
        if (decoded && agentId && decoded.companyId) {
          const aRes = await dbPool.query(
            `SELECT id, company_id, device_type, is_active, token_version FROM print_agents WHERE id = $1 AND company_id = $2`,
            [agentId, decoded.companyId]
          );
          if (
            aRes.rows.length > 0 &&
            aRes.rows[0].is_active &&
            Number(aRes.rows[0].token_version) === Number(decoded.tokenVersion)
          ) {
            return {
              ok: true,
              principal: {
                companyId: decoded.companyId,
                userId: null,
                agentId,
                principalType: 'AGENT',
                roleCode: aRes.rows[0].device_type || 'AGENT',
                tokenVersion: Number(aRes.rows[0].token_version),
                tableSessionId: null
              }
            };
          }
        }
      } catch {
        // invalid token
      }
    }

    return { ok: false, code: 401, message: 'Unauthorized' };
  }

  function handleUpgrade(req, socket, head) {
    authenticateUpgrade(req)
      .then((authRes) => {
        if (!authRes.ok) {
          metrics.rejectedUpgrades += 1;
          socket.write(`HTTP/1.1 ${authRes.code} ${authRes.message}\r\nConnection: close\r\n\r\n`);
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req, authRes.principal);
        });
      })
      .catch(() => {
        metrics.rejectedUpgrades += 1;
        socket.destroy();
      });
  }

  wss.on('connection', (ws, _req, principal) => {
    addClient(ws, principal);
    sendJson(ws, {
      kind: 'connected',
      companyId: principal.companyId,
      principalType: principal.principalType,
      roleCode: principal.roleCode,
      ts: new Date().toISOString()
    });

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        ws.close(4002, 'Invalid JSON');
        return;
      }

      // Reject any cross-tenant subscription attempt
      if (msg && msg.companyId && msg.companyId !== principal.companyId) {
        ws.close(4003, 'Cross-tenant subscription forbidden');
        return;
      }

      if (msg && msg.kind === 'ping') {
        sendJson(ws, { kind: 'pong', ts: new Date().toISOString() });
      }
    });

    ws.on('close', () => removeClient(ws));
    ws.on('error', () => removeClient(ws));
  });

  if (httpServer) {
    httpServer.on('upgrade', handleUpgrade);
  }

  heartbeatTimer = setInterval(() => {
    for (const set of clientsByCompany.values()) {
      for (const ws of set) {
        if (!ws.isAlive) {
          ws.terminate();
          removeClient(ws);
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref();

  sessionCheckTimer = setInterval(async () => {
    for (const set of clientsByCompany.values()) {
      for (const ws of set) {
        if (ws.principal?.principalType === 'STAFF' && ws.principal.userId) {
          try {
            const r = await dbPool.query(
              `SELECT is_active, token_version FROM users WHERE id = $1`,
              [ws.principal.userId]
            );
            if (
              r.rows.length === 0 ||
              !r.rows[0].is_active ||
              Number(r.rows[0].token_version) !== Number(ws.principal.tokenVersion)
            ) {
              ws.close(4001, 'Session expired or revoked');
              removeClient(ws);
            }
          } catch {
            // ignore transient DB error during periodic check
          }
        }
      }
    }
  }, SESSION_CHECK_INTERVAL_MS);
  sessionCheckTimer.unref();

  startPgListener();

  if (isRealtimeEnabled()) {
    retentionCleanupTimer = setInterval(() => {
      cleanupRealtimeRetention(dbPool).catch((err) => {
        logger.warn('Realtime retention cleanup failed', { error: err.message });
      });
    }, RETENTION_CLEANUP_INTERVAL_MS);
    retentionCleanupTimer.unref();
  }

  function getMetrics() {
    let connectedClients = 0;
    const activeByCompany = {};
    for (const [cid, set] of clientsByCompany.entries()) {
      connectedClients += set.size;
      activeByCompany[cid] = set.size;
    }
    return {
      enabled: isRealtimeEnabled(),
      connectedClients,
      activeByCompany,
      listenerConnected,
      listenerReconnects,
      ...metrics
    };
  }

  async function close() {
    isShuttingDown = true;
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (sessionCheckTimer) clearInterval(sessionCheckTimer);
    if (retentionCleanupTimer) clearInterval(retentionCleanupTimer);
    if (listenerReconnectTimer) clearTimeout(listenerReconnectTimer);
    for (const entry of pendingCoalescedReports.values()) {
      clearTimeout(entry.timer);
    }
    pendingCoalescedReports.clear();

    if (httpServer) {
      httpServer.off('upgrade', handleUpgrade);
    }

    for (const set of clientsByCompany.values()) {
      for (const ws of set) {
        try {
          ws.close(1001, 'Server shutting down');
        } catch {
          // ignore
        }
      }
    }
    clientsByCompany.clear();
    wss.close();

    if (listenerClient) {
      try {
        await listenerClient.end();
      } catch {
        // ignore
      }
      listenerClient = null;
    }
  }

  return {
    wss,
    handleUpgrade,
    handlePgNotification,
    getMetrics,
    close
  };
}

module.exports = {
  isRealtimeEnabled,
  isOriginAllowed,
  createRealtimeHub
};
