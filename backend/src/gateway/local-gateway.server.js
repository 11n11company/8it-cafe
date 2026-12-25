/**
 * Cafe Cloud POS - Local Gateway Express Extensions & Server Entry
 * Provides:
 *  - Runtime injection (/gateway-runtime.js) forcing same-origin API & WS on local browsers
 *  - Scoped offline staff PIN login (POST /api/v1/auth/offline-login)
 *  - Gateway diagnostics API & offline status page (GET /api/v1/gateway/diagnostics, GET /gateway/status)
 *  - Local PostgreSQL readiness, disk check, sync worker lifecycle, and graceful shutdown
 */

const fs = require('fs');
const path = require('path');
const express = require('express');
const { pool, closePool } = require('../config/database');
const { config } = require('../config/env');
const { getRuntimeMode } = require('../config/runtime-mode');
const { createApp } = require('../app');
const { createRealtimeHub } = require('../realtime/ws-hub');
const { verifyOfflineStaffPin, HybridError } = require('../services/hybrid-gateway.service');
const { signAccessToken } = require('../utils/jwt');
const { createLoginRateLimiter } = require('../middleware/rate-limiter');
const { GatewaySyncWorker } = require('./sync-worker');
const logger = require('../utils/logger');

function getDiskSpaceInfo(targetPath = process.cwd()) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const stats = fs.statfsSync(targetPath);
      const totalBytes = Number(stats.blocks) * Number(stats.bsize);
      const freeBytes = Number(stats.bfree) * Number(stats.bsize);
      return {
        totalMb: Math.round(totalBytes / (1024 * 1024)),
        freeMb: Math.round(freeBytes / (1024 * 1024))
      };
    }
  } catch {
    // non-fatal
  }
  return { totalMb: null, freeMb: null };
}

function createGatewayRoutes({ dbPool = pool, getWorkerStatus = () => ({}), getWsMetrics = () => ({}) } = {}) {
  const router = express.Router();
  const loginLimiter = createLoginRateLimiter();

  // Same-origin runtime script for local frontend hosting (prevents baked-in VITE_WS_URL from hitting Railway)
  router.get('/gateway-runtime.js', (req, res) => {
    res.setHeader('Content-Type', 'application/javascript');
    res.setHeader('Cache-Control', 'no-store');
    res.send('window.__8IT_GATEWAY_RUNTIME__ = { sameOrigin: true, mode: "LOCAL_GATEWAY" };');
  });

  // Inject same-origin runtime flag into SPA HTML responses served by local gateway
  const distIndexPath = path.join(__dirname, '../../../frontend/dist/index.html');
  router.get(['/', '/pos', '/admin', '/admin/dashboard', '/invoices', '/reports', '/login', '/checkout', '/waiter/tables', '/cashier/tables', '/tables'], (req, res, next) => {
    if (!fs.existsSync(distIndexPath)) return next();
    const html = fs.readFileSync(distIndexPath, 'utf8');
    const injected = html.replace(
      '<head>',
      '<head><script>window.__8IT_GATEWAY_RUNTIME__={sameOrigin:true,mode:"LOCAL_GATEWAY"};</script>'
    );
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(injected);
  });

  // Scoped offline staff PIN authentication (never extends max_offline_until)
  router.post('/api/v1/auth/offline-login', loginLimiter, async (req, res, next) => {
    try {
      const { username, pin, companyId } = req.body || {};
      if (!username || !pin) {
        return res.status(400).json({
          success: false,
          error: { code: 'VALIDATION_FAILED', message: 'username and pin are required.' }
        });
      }

      const stateRes = await dbPool.query(`SELECT * FROM local_gateway_state WHERE id = 1`);
      if (stateRes.rows.length === 0) {
        return res.status(503).json({
          success: false,
          error: { code: 'GATEWAY_NOT_PROVISIONED', message: 'Local gateway is not provisioned yet.' }
        });
      }
      const gwState = stateRes.rows[0];
      const targetCompanyId = companyId || gwState.company_id;

      const userRes = await dbPool.query(
        `SELECT u.id, u.username, u.full_name, u.is_active, u.token_version, r.code AS role_code
         FROM users u
         JOIN roles r ON r.id = u.role_id
         WHERE u.username = $1 AND u.company_id = $2`,
        [String(username).trim(), targetCompanyId]
      );
      if (userRes.rows.length === 0 || !userRes.rows[0].is_active) {
        return res.status(401).json({
          success: false,
          error: { code: 'INVALID_CREDENTIALS', message: 'Invalid username or PIN.' }
        });
      }
      const user = userRes.rows[0];

      const verified = await verifyOfflineStaffPin(gwState.gateway_id, user.id, String(pin), new Date(), dbPool);
      const token = signAccessToken({
        sub: user.id,
        username: user.username,
        role: verified.roleCode,
        companyId: verified.companyId,
        tokenVersion: verified.tokenVersion,
        offlineAuth: true,
        gatewayId: gwState.gateway_id
      });

      return res.json({
        success: true,
        data: {
          token,
          offlineMode: true,
          maxOfflineUntil: verified.maxOfflineUntil,
          user: {
            id: user.id,
            username: user.username,
            fullName: user.full_name,
            role: verified.roleCode,
            companyId: verified.companyId
          }
        }
      });
    } catch (err) {
      if (err instanceof HybridError || err?.name === 'HybridError') {
        return res.status(err.statusCode || 401).json({
          success: false,
          error: { code: err.code, message: err.message }
        });
      }
      return next(err);
    }
  });

  // Gateway diagnostics API (no credentials or customer payloads exposed)
  router.get('/api/v1/gateway/diagnostics', async (req, res) => {
    let dbHealthy = false;
    let state = null;
    let pendingCount = 0;

    try {
      await dbPool.query('SELECT 1');
      dbHealthy = true;
      const stRes = await dbPool.query(`SELECT * FROM local_gateway_state WHERE id = 1`);
      state = stRes.rows[0] || null;
      if (state) {
        const obRes = await dbPool.query(
          `SELECT COUNT(*)::int AS c FROM sync_outbox WHERE gateway_id = $1 AND status IN ('PENDING', 'RETRY_REQUIRED', 'PROCESSING')`,
          [state.gateway_id]
        );
        pendingCount = obRes.rows[0].c;
      }
    } catch {
      dbHealthy = false;
    }

    const worker = getWorkerStatus();
    const wsMetrics = getWsMetrics();
    const disk = getDiskSpaceInfo();

    res.json({
      success: true,
      data: {
        serverHealth: 'ok',
        runtimeMode: getRuntimeMode(),
        localDatabaseAvailable: dbHealthy,
        gatewayIdentity: state ? { id: state.gateway_id, name: state.gateway_name } : null,
        outletId: state?.outlet_id || null,
        companyId: state?.company_id || null,
        authorityMode: state ? 'HYBRID_ACTIVE' : 'UNPROVISIONED',
        cloudConnectivity: Boolean(worker.cloudOnline),
        lastSuccessfulSyncAt: worker.lastSyncAt || state?.last_sync_at || null,
        pendingSyncOperations: pendingCount,
        configVersion: state ? Number(state.last_config_version) : 0,
        localStorage: disk,
        backupStatus: {
          lastBackupAt: state?.last_backup_at || null,
          hasBackup: Boolean(state?.last_backup_at)
        },
        connectedLocalDevices: wsMetrics?.connectedClients || 0,
        applicationVersion: config.APP_VERSION
      }
    });
  });

  // Simple offline HTML status page
  router.get('/gateway/status', (req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!doctype html>
<html><head><title>8it Cafe Local Gateway Status</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;background:#f8fafc;color:#0f172a}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:1.25rem;box-shadow:0 1px 3px rgba(0,0,0,.05)}
pre{background:#0f172a;color:#e2e8f0;padding:1rem;border-radius:8px;overflow:auto}</style></head>
<body><div class="card"><h2>8it Cafe Local POS Gateway</h2>
<p>Local operational status (available offline):</p>
<pre id="out">Loading...</pre>
<script>fetch('/api/v1/gateway/diagnostics').then(r=>r.json()).then(d=>{document.getElementById('out').textContent=JSON.stringify(d.data,null,2)}).catch(e=>{document.getElementById('out').textContent=String(e)});</script>
</div></body></html>`);
  });

  return router;
}

function createLocalGatewayApp(options = {}) {
  const dbPool = options.dbPool || pool;
  const baseApp = createApp({ ...options, dbPool });

  // Wrap baseApp so /gateway-runtime.js, /api/v1/auth/offline-login, /api/v1/gateway/diagnostics,
  // and /gateway/status are handled before baseApp's notFoundHandler.
  const wrapper = express();
  wrapper.use(express.json({ limit: '1mb' }));
  wrapper.use(createGatewayRoutes({
    dbPool,
    getWorkerStatus: options.getWorkerStatus,
    getWsMetrics: () => (typeof baseApp.locals.getRealtimeMetrics === 'function' ? baseApp.locals.getRealtimeMetrics() : {})
  }));
  wrapper.use(baseApp);
  return { app: wrapper, baseApp };
}

function startLocalGatewayServer() {
  if (!process.env.RUNTIME_MODE) {
    process.env.RUNTIME_MODE = 'LOCAL_GATEWAY';
  }
  if (process.env.ENABLE_REALTIME_WS === undefined) {
    process.env.ENABLE_REALTIME_WS = 'true';
  }
  const syncWorker = new GatewaySyncWorker({ dbPool: pool });
  const { app, baseApp } = createLocalGatewayApp({
    dbPool: pool,
    getWorkerStatus: () => syncWorker.getStatus()
  });

  const PORT = Number(process.env.GATEWAY_PORT || config.PORT || 5050);
  const HOST = process.env.HOST || '0.0.0.0';
  const server = app.listen(PORT, HOST, () => {
    logger.info('8it Cafe Local POS Gateway started', { host: HOST, port: PORT, mode: getRuntimeMode() });
    syncWorker.start();
  });

  const realtimeHub = createRealtimeHub({ httpServer: server });
  baseApp.locals.getRealtimeMetrics = () => realtimeHub.getMetrics();

  async function shutdown(signal) {
    logger.info(`Local gateway shutting down (${signal})...`);
    syncWorker.stop();
    await realtimeHub.close().catch(() => {});
    server.close(async () => {
      await closePool().catch(() => {});
      process.exit(0);
    });
  }
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  return { server, syncWorker, realtimeHub };
}

if (require.main === module) {
  startLocalGatewayServer();
}

module.exports = {
  createGatewayRoutes,
  createLocalGatewayApp,
  startLocalGatewayServer
};
