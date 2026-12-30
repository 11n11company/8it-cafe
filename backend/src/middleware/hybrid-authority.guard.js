/**
 * Cafe Cloud POS - Single-Writer Operational Authority Guard
 * Enforces at backend boundaries that cloud-only operational write endpoints cannot mutate
 * an outlet whose operational authority is HYBRID_ACTIVE on a local gateway.
 */

const { pool } = require('../config/database');
const { getRuntimeMode } = require('../config/runtime-mode');
const { verifyAccessToken } = require('../utils/jwt');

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

      const outletId = req.headers['x-outlet-id'] || req.body?.outletId || req.query?.outletId || null;

      let resDb;
      if (outletId) {
        resDb = await dbPool.query(
          `SELECT outlet_id, authority_mode, active_gateway_id
           FROM outlet_hybrid_configs
           WHERE company_id = $1 AND outlet_id = $2 AND hybrid_mode_enabled = TRUE AND authority_mode = 'HYBRID_ACTIVE'
           LIMIT 1`,
          [companyId, outletId]
        );
      } else {
        // If no outletId header is supplied, block if the company's default/active outlet is HYBRID_ACTIVE
        resDb = await dbPool.query(
          `SELECT ohc.outlet_id, ohc.authority_mode, ohc.active_gateway_id
           FROM outlet_hybrid_configs ohc
           JOIN outlets o ON o.id = ohc.outlet_id
           WHERE ohc.company_id = $1
             AND ohc.hybrid_mode_enabled = TRUE
             AND ohc.authority_mode = 'HYBRID_ACTIVE'
             AND o.is_default = TRUE
           LIMIT 1`,
          [companyId]
        );
      }

      if (resDb.rows.length > 0) {
        const cfg = resDb.rows[0];
        const isAdminRole = ['ADMIN', 'STORE_MANAGER'].includes(String(userRole || '').toUpperCase());
        const relPath = String(req.originalUrl || req.url || '');
        const deleteInvoiceMatch = req.method === 'DELETE' && relPath.match(/\/billing\/invoices\/([0-9a-fA-F-]{36})/);
        if (isAdminRole && deleteInvoiceMatch) {
          try {
            const cmdId = require('crypto').randomUUID();
            const idempKey = req.headers['x-idempotency-key'] || null;
            await dbPool.query(
              `INSERT INTO hybrid_admin_commands (
                 id, company_id, outlet_id, target_gateway_id, command_type,
                 aggregate_type, aggregate_id, payload_json, idempotency_key, requested_by
               ) VALUES ($1, $2, $3, $4, 'DELETE_INVOICE', 'INVOICE', $5, $6, $7, $8)
               ON CONFLICT (company_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
              [
                cmdId,
                companyId,
                cfg.outlet_id,
                cfg.active_gateway_id || null,
                deleteInvoiceMatch[1],
                JSON.stringify({ invoiceId: deleteInvoiceMatch[1], reason: req.body?.reason || 'Cloud Admin delete' }),
                idempKey,
                userId
              ]
            );
            return res.status(202).json({
              success: true,
              pendingGatewayExecution: true,
              data: {
                commandId: cmdId,
                status: 'PENDING_GATEWAY',
                message: 'Invoice deletion command queued for Local Gateway execution.'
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
