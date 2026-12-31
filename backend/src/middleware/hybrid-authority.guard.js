/**
 * Cafe Cloud POS - Single-Writer Operational Authority Guard
 * Enforces at backend boundaries that cloud-only operational write endpoints cannot mutate
 * an outlet whose operational authority is HYBRID_ACTIVE on a local gateway.
 */

const { pool } = require('../config/database');
const { getRuntimeMode } = require('../config/runtime-mode');
const { verifyAccessToken } = require('../utils/jwt');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createHybridAuthorityGuard(options = {}) {
  const dbPool = options.dbPool || pool;

  return async function hybridAuthorityGuard(req, res, next) {
    try {
      // Only guard mutating HTTP methods
      if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
        return next();
      }

      // Local gateway is the authoritative writer; sync receiver authenticates req.gateway
      if (getRuntimeMode() !== 'CLOUD_SERVER' || req.gateway) {
        return next();
      }

      let companyId = req.tenant?.companyId || req.user?.company?.id || req.user?.companyId;
      let userId = req.user?.id || null;
      let userRole = req.user?.role || null;
      if ((!companyId || !userRole) && req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        try {
          const decoded = verifyAccessToken(req.headers.authorization.slice(7).trim());
          companyId = companyId || decoded?.companyId || null;
          userId = userId || decoded?.sub || decoded?.userId || null;
          userRole = userRole || decoded?.role || null;
        } catch {
          // Let downstream authenticate middleware handle invalid/expired tokens
        }
      }
      if (!companyId) {
        return next();
      }

      const rawOutletId = req.headers['x-outlet-id'] || req.body?.outletId || req.query?.outletId || null;
      const outletId = rawOutletId && UUID_REGEX.test(String(rawOutletId).trim()) ? String(rawOutletId).trim() : null;

      let resDb;
      if (outletId) {
        resDb = await dbPool.query(
          `SELECT outlet_id, authority_mode, active_gateway_id, active_authority_generation AS authority_generation,
                  failover_lease_enabled, cloud_writer_lease_until
           FROM outlet_hybrid_configs
           WHERE company_id = $1 AND outlet_id = $2
             AND hybrid_mode_enabled = TRUE
             AND authority_mode IN ('CLOUD_PRIMARY', 'LOCAL_FAILOVER', 'HYBRID_ACTIVE', 'RECOVERY_REQUIRED')
           LIMIT 1`,
          [companyId, outletId]
        );
      } else {
        // If no outletId header is supplied, check the company's default/active outlet
        resDb = await dbPool.query(
          `SELECT ohc.outlet_id, ohc.authority_mode, ohc.active_gateway_id, ohc.active_authority_generation AS authority_generation,
                  ohc.failover_lease_enabled, ohc.cloud_writer_lease_until
           FROM outlet_hybrid_configs ohc
           JOIN outlets o ON o.id = ohc.outlet_id
           WHERE ohc.company_id = $1
             AND ohc.hybrid_mode_enabled = TRUE
             AND ohc.authority_mode IN ('CLOUD_PRIMARY', 'LOCAL_FAILOVER', 'HYBRID_ACTIVE', 'RECOVERY_REQUIRED')
             AND o.is_default = TRUE
           LIMIT 1`,
          [companyId]
        );
      }

      if (resDb.rows.length > 0) {
        const cfg = resDb.rows[0];
        if (cfg.authority_mode === 'CLOUD_PRIMARY') {
          if (cfg.failover_lease_enabled && cfg.cloud_writer_lease_until && new Date(cfg.cloud_writer_lease_until) <= new Date()) {
            return res.status(409).json({
              success: false,
              error: {
                code: 'CLOUD_LEASE_EXPIRED_FAILOVER_ACTIVE',
                message: 'Cloud writer lease expired while the local gateway was unreachable. Remote writes are fenced to prevent split-brain.'
              }
            });
          }
          return next();
        }
        const normalizedRole = String(userRole || '').toUpperCase();
        const isAdminRole = ['ADMIN', 'STORE_MANAGER'].includes(normalizedRole);
        const isWaiterCapableRole = ['WAITER', 'CASHIER', 'ADMIN', 'STORE_MANAGER'].includes(normalizedRole);
        const relPath = String(req.originalUrl || req.url || '').split('?')[0];

        // Class A: Cloud-authoritative master-data mutations on /inventory and /tables
        // execute directly on Cloud PostgreSQL (which atomically bumps config_version)
        const isCloudMasterData = isAdminRole && (
          /^\/api\/v1\/inventory\/(uom|categories|items|conversions|recipes|mappings|suppliers|shortage-policy|setup-activate)(\/|$)/.test(relPath) ||
          (relPath === '/api/v1/tables' && req.method === 'POST') ||
          (/^\/api\/v1\/tables\/[0-9a-fA-F-]{36}$/.test(relPath) && ['PATCH', 'PUT', 'DELETE'].includes(req.method))
        );
        if (isCloudMasterData) {
          return next();
        }

        // Class B: Explicitly allowlisted gateway-authoritative operational commands
        let cmdSpec = null;
        const synthId = require('crypto').randomUUID();

        if (isAdminRole) {
          const mDelInv = req.method === 'DELETE' && relPath.match(/\/billing\/invoices\/([0-9a-fA-F-]{36})$/);
          const mRefundInv = req.method === 'POST' && relPath.match(/\/billing\/invoices\/([0-9a-fA-F-]{36})\/refund$/);
          const mPur = req.method === 'POST' && /\/inventory\/purchases$/.test(relPath);
          const mRecPur = req.method === 'POST' && relPath.match(/\/inventory\/purchases\/([0-9a-fA-F-]{36})\/receive$/);
          const mAdj = req.method === 'POST' && /\/inventory\/(adjustments|wastage-adjustments)$/.test(relPath);
          const mOpenStk = req.method === 'POST' && /\/inventory\/opening-stock\/initialize$/.test(relPath);
          const mRevCnt = req.method === 'POST' && relPath.match(/\/inventory\/stock-counts\/([0-9a-fA-F-]{36})\/review$/);
          const mExp = req.method === 'POST' && /\/expenses$/.test(relPath);
          const mRevExp = req.method === 'POST' && relPath.match(/\/expenses\/([0-9a-fA-F-]{36})\/review$/);
          const mReopen = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/reopen$/);
          const mCancelSess = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/cancel$/);

          if (mDelInv) {
            cmdSpec = { commandType: 'DELETE_INVOICE', aggregateType: 'INVOICE', aggregateId: mDelInv[1], payload: { invoiceId: mDelInv[1], reason: req.body?.reason || 'Cloud Admin delete' } };
          } else if (mRefundInv) {
            cmdSpec = { commandType: 'REFUND_INVOICE', aggregateType: 'INVOICE', aggregateId: mRefundInv[1], payload: { ...(req.body || {}), invoiceId: mRefundInv[1] } };
          } else if (mPur) {
            cmdSpec = { commandType: 'INVENTORY_PURCHASE', aggregateType: 'PURCHASE', aggregateId: synthId, payload: req.body || {} };
          } else if (mRecPur) {
            cmdSpec = { commandType: 'INVENTORY_RECEIVE_PURCHASE', aggregateType: 'PURCHASE', aggregateId: mRecPur[1], payload: { purchaseId: mRecPur[1] } };
          } else if (mAdj) {
            cmdSpec = { commandType: 'INVENTORY_ADJUSTMENT', aggregateType: 'INVENTORY', aggregateId: synthId, payload: req.body || {} };
          } else if (mOpenStk) {
            cmdSpec = { commandType: 'INVENTORY_OPENING_STOCK', aggregateType: 'INVENTORY', aggregateId: synthId, payload: req.body || {} };
          } else if (mRevCnt) {
            cmdSpec = { commandType: 'REVIEW_STOCK_COUNT', aggregateType: 'STOCK_COUNT', aggregateId: mRevCnt[1], payload: { ...(req.body || {}), sessionId: mRevCnt[1] } };
          } else if (mExp) {
            cmdSpec = { commandType: 'CREATE_EXPENSE', aggregateType: 'EXPENSE', aggregateId: synthId, payload: req.body || {} };
          } else if (mRevExp) {
            cmdSpec = { commandType: 'REVIEW_EXPENSE', aggregateType: 'EXPENSE', aggregateId: mRevExp[1], payload: { ...(req.body || {}), expenseId: mRevExp[1] } };
          } else if (mReopen) {
            cmdSpec = { commandType: 'REOPEN_SESSION', aggregateType: 'TABLE_SESSION', aggregateId: mReopen[1], payload: { ...(req.body || {}), sessionId: mReopen[1] } };
          } else if (mCancelSess) {
            cmdSpec = { commandType: 'CANCEL_EMPTY_SESSION', aggregateType: 'TABLE_SESSION', aggregateId: mCancelSess[1], payload: { ...(req.body || {}), sessionId: mCancelSess[1] } };
          }
        }

        // Waiter-scoped operational relay commands (never grants admin privileges)
        if (!cmdSpec && isWaiterCapableRole) {
          const mOpenTable = req.method === 'POST' && relPath.match(/\/tables\/([0-9a-fA-F-]{36})\/open$/);
          const mUpdateItems = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/items$/);
          const mRemoveItem = req.method === 'DELETE' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/items\/([0-9a-fA-F-]{36})$/);
          const mCustName = req.method === 'PATCH' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/customer-name$/);
          const mSendKot = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/(kot|send-kot)$/);
          const mReqBill = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/request-bill$/);
          const mRelease = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/release$/);
          const mReopenW = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/reopen$/);
          const mCancelW = req.method === 'POST' && relPath.match(/\/tables\/sessions\/([0-9a-fA-F-]{36})\/cancel$/);
          const mQrApprove = req.method === 'POST' && relPath.match(/\/digital-menu\/orders\/([0-9a-fA-F-]{36})\/approve$/);
          const mQrRevise = req.method === 'POST' && relPath.match(/\/digital-menu\/orders\/([0-9a-fA-F-]{36})\/revise$/);
          const mQrReject = req.method === 'POST' && relPath.match(/\/digital-menu\/orders\/([0-9a-fA-F-]{36})\/reject$/);
          const mScAck = req.method === 'POST' && relPath.match(/\/digital-menu\/service-calls\/([0-9a-fA-F-]{36})\/acknowledge$/);
          const mScRes = req.method === 'POST' && relPath.match(/\/digital-menu\/service-calls\/([0-9a-fA-F-]{36})\/resolve$/);

          if (mOpenTable) {
            cmdSpec = { commandType: 'WAITER_OPEN_TABLE', aggregateType: 'TABLE', aggregateId: mOpenTable[1], payload: { ...(req.body || {}), tableId: mOpenTable[1] } };
          } else if (mUpdateItems) {
            cmdSpec = { commandType: 'WAITER_UPDATE_ITEMS', aggregateType: 'TABLE_SESSION', aggregateId: mUpdateItems[1], payload: { ...(req.body || {}), sessionId: mUpdateItems[1] } };
          } else if (mRemoveItem) {
            cmdSpec = { commandType: 'WAITER_REMOVE_ITEM', aggregateType: 'TABLE_SESSION', aggregateId: mRemoveItem[1], payload: { sessionId: mRemoveItem[1], itemId: mRemoveItem[2] } };
          } else if (mCustName) {
            cmdSpec = { commandType: 'WAITER_UPDATE_CUSTOMER_NAME', aggregateType: 'TABLE_SESSION', aggregateId: mCustName[1], payload: { ...(req.body || {}), sessionId: mCustName[1] } };
          } else if (mSendKot) {
            cmdSpec = { commandType: 'WAITER_SEND_KOT', aggregateType: 'TABLE_SESSION', aggregateId: mSendKot[1], payload: { ...(req.body || {}), sessionId: mSendKot[1] } };
          } else if (mReqBill) {
            cmdSpec = { commandType: 'WAITER_REQUEST_BILL', aggregateType: 'TABLE_SESSION', aggregateId: mReqBill[1], payload: { sessionId: mReqBill[1] } };
          } else if (mRelease) {
            cmdSpec = { commandType: 'WAITER_RELEASE_SESSION', aggregateType: 'TABLE_SESSION', aggregateId: mRelease[1], payload: { sessionId: mRelease[1] } };
          } else if (mReopenW) {
            cmdSpec = { commandType: 'REOPEN_SESSION', aggregateType: 'TABLE_SESSION', aggregateId: mReopenW[1], payload: { ...(req.body || {}), sessionId: mReopenW[1] } };
          } else if (mCancelW) {
            cmdSpec = { commandType: 'WAITER_CANCEL_SESSION', aggregateType: 'TABLE_SESSION', aggregateId: mCancelW[1], payload: { ...(req.body || {}), sessionId: mCancelW[1] } };
          } else if (mQrApprove) {
            cmdSpec = { commandType: 'WAITER_APPROVE_QR_ORDER', aggregateType: 'DIGITAL_MENU_ORDER', aggregateId: mQrApprove[1], payload: { ...(req.body || {}), orderId: mQrApprove[1] } };
          } else if (mQrRevise) {
            cmdSpec = { commandType: 'WAITER_REVISE_QR_ORDER', aggregateType: 'DIGITAL_MENU_ORDER', aggregateId: mQrRevise[1], payload: { ...(req.body || {}), orderId: mQrRevise[1] } };
          } else if (mQrReject) {
            cmdSpec = { commandType: 'WAITER_REJECT_QR_ORDER', aggregateType: 'DIGITAL_MENU_ORDER', aggregateId: mQrReject[1], payload: { ...(req.body || {}), orderId: mQrReject[1] } };
          } else if (mScAck) {
            cmdSpec = { commandType: 'WAITER_ACK_SERVICE_CALL', aggregateType: 'SERVICE_CALL', aggregateId: mScAck[1], payload: { callId: mScAck[1] } };
          } else if (mScRes) {
            cmdSpec = { commandType: 'WAITER_RESOLVE_SERVICE_CALL', aggregateType: 'SERVICE_CALL', aggregateId: mScRes[1], payload: { callId: mScRes[1] } };
          }
        }

        if (cmdSpec) {
          try {
            const crypto = require('crypto');
            const cmdId = crypto.randomUUID();
            const idempKey = req.headers['x-idempotency-key'] || null;
            const payloadStr = JSON.stringify(cmdSpec.payload);
            const payloadSha256 = crypto.createHash('sha256').update(payloadStr).digest('hex');
            const expiresInSec = Math.min(Math.max(Number(req.body?.expiresInSeconds || 86400), 60), 7 * 86400);
            const gwHealthRes = cfg.active_gateway_id
              ? await dbPool.query(
                  `SELECT is_active, (last_heartbeat_at > clock_timestamp() - INTERVAL '90 seconds') AS online
                   FROM hybrid_gateways WHERE id = $1 LIMIT 1`,
                  [cfg.active_gateway_id]
                )
              : { rows: [] };
            const gatewayOnline = Boolean(gwHealthRes.rows[0]?.is_active && gwHealthRes.rows[0]?.online);
            const insRes = await dbPool.query(
              `INSERT INTO hybrid_admin_commands (
                 id, company_id, outlet_id, target_gateway_id, authority_generation, command_type,
                 aggregate_type, aggregate_id, payload_json, idempotency_key, payload_sha256, requested_by, requested_role, expires_at
               ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, clock_timestamp() + ($14 || ' seconds')::interval)
               ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
               RETURNING id, status`,
              [
                cmdId,
                companyId,
                cfg.outlet_id,
                cfg.active_gateway_id || null,
                Number(cfg.authority_generation || 1),
                cmdSpec.commandType,
                cmdSpec.aggregateType,
                cmdSpec.aggregateId,
                payloadStr,
                idempKey,
                payloadSha256,
                userId,
                normalizedRole,
                String(expiresInSec)
              ]
            );
            let finalId = insRes.rows[0]?.id || cmdId;
            let finalStatus = insRes.rows[0]?.status || 'PENDING_GATEWAY';
            if (insRes.rowCount > 0) {
              try {
                const { publishEventTx } = require('../services/realtime-events.service');
                publishEventTx(dbPool, {
                  companyId,
                  eventType: 'hybrid.admin_command_queued',
                  aggregateType: cmdSpec.aggregateType,
                  aggregateId: cmdSpec.aggregateId,
                  minRole: 'GATEWAY',
                  payload: { commandId: finalId, commandType: cmdSpec.commandType, outletId: cfg.outlet_id }
                }).catch(() => {});
              } catch {}
            }
            if (insRes.rowCount === 0 && idempKey) {
              const existingCmd = await dbPool.query(
                `SELECT id, status, payload_sha256, result_json, error_message FROM hybrid_admin_commands WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1`,
                [companyId, idempKey]
              );
              if (existingCmd.rowCount > 0) {
                if (existingCmd.rows[0].payload_sha256 && existingCmd.rows[0].payload_sha256 !== payloadSha256) {
                  return res.status(409).json({
                    success: false,
                    error: {
                      code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
                      message: 'Idempotency key cannot be reused with a different command payload.'
                    }
                  });
                }
                finalId = existingCmd.rows[0].id;
                finalStatus = existingCmd.rows[0].status;
                if (finalStatus === 'EXECUTED' && existingCmd.rows[0].result_json) {
                  return res.status(200).json({
                    success: true,
                    relayedViaGateway: true,
                    data: existingCmd.rows[0].result_json
                  });
                }
              }
            }
            return res.status(202).json({
              success: true,
              pendingGatewayExecution: true,
              data: {
                commandId: finalId,
                commandType: cmdSpec.commandType,
                status: finalStatus,
                gatewayOnline,
                authorityGeneration: Number(cfg.authority_generation || 1),
                message: gatewayOnline
                  ? `Queued ${cmdSpec.commandType} for Local Gateway execution.`
                  : `Local tablet gateway is offline; ${cmdSpec.commandType} queued until connectivity returns.`
              }
            });
          } catch {
            // Fall through to 409 if relay table not migrated yet
          }
        }
        return res.status(409).json({
          success: false,
          error: {
            code: 'HYBRID_LOCAL_AUTHORITY_ACTIVE',
            message: 'This outlet is operating under Local Gateway authority. Operational writes must be performed on the local POS gateway.'
          }
        });
      }

      return next();
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = {
  createHybridAuthorityGuard
};
