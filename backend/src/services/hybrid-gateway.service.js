/**
 * Cafe Cloud POS - Hybrid Gateway Registry, Authority & Fencing Service
 *
 * Implements outlet-scoped hybrid configuration, one-time admin-issued gateway enrollment,
 * single-active-writer authority fencing via authority_generation, credential rotation/revocation,
 * and scoped offline staff authorization metadata.
 */

const crypto = require('crypto');
const { pool } = require('../config/database');
const { getRuntimeMode } = require('../config/runtime-mode');
const { hashPin, verifyPin } = require('../utils/pin');
const { recordAuditEventTx } = require('./audit.service');

class HybridError extends Error {
  constructor(message, code = 'HYBRID_ERROR', statusCode = 400) {
    super(message);
    this.name = 'HybridError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isHybridActivationGloballyEnabled() {
  if (process.env.NODE_ENV === 'production') {
    return String(process.env.ENABLE_HYBRID_ACTIVATION || '').toLowerCase() === 'true';
  }
  return String(process.env.ENABLE_HYBRID_ACTIVATION || '').toLowerCase() !== 'false';
}

function assertHybridActivationEnabled() {
  if (!isHybridActivationGloballyEnabled()) {
    throw new HybridError(
      'Hybrid POS activation is disabled on this server (ENABLE_HYBRID_ACTIVATION=false). Complete physical hardware acceptance before enabling.',
      'HYBRID_ACTIVATION_DISABLED',
      403
    );
  }
}
const VALID_AUTHORITY_MODES = new Set([
  'CLOUD_ONLY',
  'CLOUD_PRIMARY',
  'PROVISIONING',
  'LOCAL_FAILOVER',
  'HYBRID_ACTIVE',
  'SUSPENDED',
  'RECOVERY_REQUIRED'
]);

function assertUuid(value, label = 'ID') {
  if (!value || !UUID_RE.test(String(value))) {
    throw new HybridError(`Invalid ${label}.`, 'VALIDATION_ERROR', 400);
  }
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest('hex');
}

const DUMMY_CRED_HASH = sha256Hex('hgw_dummy_credential_for_constant_time');

function timingSafeHexEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function generateSecretToken(prefix) {
  return `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
}

async function assertOutletBelongsToCompany(client, companyId, outletId) {
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  const res = await client.query(
    `SELECT id, company_id, name, code, is_active
     FROM outlets
     WHERE id = $1 AND company_id = $2`,
    [outletId, companyId]
  );
  if (res.rows.length === 0) {
    throw new HybridError('Outlet not found for company.', 'OUTLET_NOT_FOUND', 404);
  }
  return res.rows[0];
}

/**
 * Returns the outlet's hybrid configuration, defaulting to CLOUD_ONLY when unconfigured.
 */
async function getOutletHybridConfig(companyId, outletId, dbClient = pool) {
  await assertOutletBelongsToCompany(dbClient, companyId, outletId);
  const res = await dbClient.query(
    `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2`,
    [companyId, outletId]
  );
  if (res.rows.length === 0) {
    return {
      companyId,
      outletId,
      hybridModeEnabled: false,
      authorityMode: 'CLOUD_ONLY',
      activeGatewayId: null,
      activeAuthorityGeneration: 0,
      invoiceSeriesPrefix: null,
      maxOfflineAuthHours: 24,
      configVersion: 1,
      lastProvisionedAt: null
    };
  }
  const row = res.rows[0];
  return {
    id: row.id,
    companyId: row.company_id,
    outletId: row.outlet_id,
    hybridModeEnabled: Boolean(row.hybrid_mode_enabled),
    authorityMode: row.authority_mode,
    activeGatewayId: row.active_gateway_id,
    activeAuthorityGeneration: Number(row.active_authority_generation || 0),
    invoiceSeriesPrefix: row.invoice_series_prefix,
    maxOfflineAuthHours: Number(row.max_offline_auth_hours || 24),
    configVersion: Number(row.config_version || 1),
    lastProvisionedAt: row.last_provisioned_at
  };
}

/**
 * Updates outlet-specific hybrid configuration without affecting other outlets or companies.
 */
async function configureOutletHybridMode(
  companyId,
  outletId,
  { hybridModeEnabled, authorityMode, invoiceSeriesPrefix = null, maxOfflineAuthHours = 24 },
  actorUserId = null,
  dbPool = pool
) {
  if (!VALID_AUTHORITY_MODES.has(authorityMode)) {
    throw new HybridError('Invalid authority mode.', 'INVALID_AUTHORITY_MODE', 400);
  }
  if (hybridModeEnabled || authorityMode !== 'CLOUD_ONLY') {
    assertHybridActivationEnabled();
  }
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const existing = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2 FOR UPDATE`,
      [companyId, outletId]
    );

    const currentActiveGatewayId = existing.rows[0]?.active_gateway_id || null;
    const currentGen = Number(existing.rows[0]?.active_authority_generation || 0);

    if (authorityMode === 'HYBRID_ACTIVE' && !currentActiveGatewayId) {
      throw new HybridError(
        'Cannot activate HYBRID_ACTIVE without an enrolled active gateway.',
        'ACTIVE_GATEWAY_REQUIRED',
        409
      );
    }
    if (hybridModeEnabled && authorityMode === 'CLOUD_ONLY') {
      throw new HybridError(
        'authorityMode cannot be CLOUD_ONLY when hybridModeEnabled is true.',
        'INVALID_AUTHORITY_TRANSITION',
        400
      );
    }

    const prefix = invoiceSeriesPrefix ? String(invoiceSeriesPrefix).trim().toUpperCase().slice(0, 16) : null;
    const maxHours = Math.min(168, Math.max(1, Number(maxOfflineAuthHours || 24)));

    const upsertRes = await client.query(
      `INSERT INTO outlet_hybrid_configs (
         company_id, outlet_id, hybrid_mode_enabled, authority_mode,
         active_gateway_id, active_authority_generation, invoice_series_prefix,
         max_offline_auth_hours, config_version
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1)
       ON CONFLICT (company_id, outlet_id)
       DO UPDATE SET
         hybrid_mode_enabled = EXCLUDED.hybrid_mode_enabled,
         authority_mode = EXCLUDED.authority_mode,
         invoice_series_prefix = COALESCE(EXCLUDED.invoice_series_prefix, outlet_hybrid_configs.invoice_series_prefix),
         max_offline_auth_hours = EXCLUDED.max_offline_auth_hours,
         config_version = outlet_hybrid_configs.config_version + 1,
         updated_at = clock_timestamp()
       RETURNING *`,
      [companyId, outletId, Boolean(hybridModeEnabled), authorityMode, currentActiveGatewayId, currentGen, prefix, maxHours]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'HYBRID_OUTLET_CONFIGURED',
      entityType: 'OUTLET_HYBRID_CONFIG',
      entityId: upsertRes.rows[0].id,
      metadata: { outletId, hybridModeEnabled: Boolean(hybridModeEnabled), authorityMode }
    });

    await client.query('COMMIT');
    return getOutletHybridConfig(companyId, outletId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Admin issues a short-lived one-time enrollment token for a specific company + outlet.
 */
async function createEnrollmentToken(
  companyId,
  outletId,
  { gatewayName = 'Local POS Gateway', ttlMinutes = 30 } = {},
  actorUserId = null,
  dbPool = pool
) {
  assertHybridActivationEnabled();
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const rawToken = generateSecretToken('hge_');
    const tokenHash = sha256Hex(rawToken);
    const expiresMinutes = Math.min(1440, Math.max(1, Number(ttlMinutes || 30)));

    const res = await client.query(
      `INSERT INTO hybrid_gateway_enrollments (
         company_id, outlet_id, token_hash, gateway_name, expires_at, created_by
       )
       VALUES ($1, $2, $3, $4, clock_timestamp() + ($5 || ' minutes')::interval, $6)
       RETURNING id, company_id, outlet_id, gateway_name, expires_at, created_at`,
      [companyId, outletId, tokenHash, String(gatewayName).trim().slice(0, 120), String(expiresMinutes), actorUserId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'HYBRID_ENROLLMENT_CREATED',
      entityType: 'HYBRID_GATEWAY_ENROLLMENT',
      entityId: res.rows[0].id,
      metadata: { outletId, gatewayName }
    });

    await client.query('COMMIT');
    return {
      enrollmentId: res.rows[0].id,
      enrollmentToken: rawToken,
      companyId,
      outletId,
      gatewayName: res.rows[0].gateway_name,
      expiresAt: res.rows[0].expires_at
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Consumes a valid admin-issued enrollment token and registers an immutable gateway identity.
 * Prevents two active write authorities for the same outlet unless explicitly replacing via controlled transfer.
 */
async function enrollGateway(
  {
    enrollmentToken,
    companyId,
    outletId,
    deviceIdentity,
    gatewayName = null,
    protocolVersion = 1,
    replaceExisting = false,
    replaceReason = null,
    actorUserId = null
  },
  dbPool = pool
) {
  assertHybridActivationEnabled();
  if (!enrollmentToken || typeof enrollmentToken !== 'string') {
    throw new HybridError('Enrollment token is required.', 'ENROLLMENT_TOKEN_REQUIRED', 401);
  }
  if (!deviceIdentity || typeof deviceIdentity !== 'string' || !deviceIdentity.trim()) {
    throw new HybridError('deviceIdentity is required.', 'VALIDATION_ERROR', 400);
  }
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const lockKey = crypto.createHash('sha256').update(`hybrid_outlet:${companyId}:${outletId}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

    const tokenHash = sha256Hex(enrollmentToken.trim());
    const enrollRes = await client.query(
      `SELECT * FROM hybrid_gateway_enrollments WHERE token_hash = $1 FOR UPDATE`,
      [tokenHash]
    );
    if (enrollRes.rows.length === 0) {
      throw new HybridError('Invalid enrollment token.', 'INVALID_ENROLLMENT_TOKEN', 401);
    }
    const enrollment = enrollRes.rows[0];
    if (enrollment.company_id !== companyId) {
      throw new HybridError('Enrollment token belongs to another company.', 'TENANT_MISMATCH', 403);
    }
    if (enrollment.outlet_id !== outletId) {
      throw new HybridError('Enrollment token belongs to another outlet.', 'OUTLET_MISMATCH', 403);
    }
    if (enrollment.consumed_at) {
      throw new HybridError('Enrollment token has already been used.', 'ENROLLMENT_TOKEN_CONSUMED', 409);
    }
    if (new Date(enrollment.expires_at).getTime() <= Date.now()) {
      throw new HybridError('Enrollment token has expired.', 'ENROLLMENT_TOKEN_EXPIRED', 401);
    }

    const activeRes = await client.query(
      `SELECT id, authority_generation
       FROM hybrid_gateways
       WHERE company_id = $1 AND outlet_id = $2 AND is_active = TRUE AND credential_status = 'ACTIVE'
       FOR UPDATE`,
      [companyId, outletId]
    );

    if (activeRes.rows.length > 0 && !replaceExisting) {
      throw new HybridError(
        'An active gateway already holds write authority for this outlet. Use controlled authority replacement.',
        'ACTIVE_GATEWAY_EXISTS',
        409
      );
    }

    const maxGenRes = await client.query(
      `SELECT COALESCE(MAX(authority_generation), 0)::bigint AS max_gen
       FROM hybrid_gateways
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId]
    );
    const nextGeneration = Number(maxGenRes.rows[0].max_gen) + 1;

    if (activeRes.rows.length > 0 && replaceExisting) {
      for (const oldGw of activeRes.rows) {
        await client.query(
          `UPDATE hybrid_gateways
           SET is_active = FALSE,
               credential_status = 'REVOKED',
               revoked_at = clock_timestamp(),
               revoked_reason = $2,
               updated_at = clock_timestamp()
           WHERE id = $1`,
          [oldGw.id, replaceReason || 'Controlled authority transfer to replacement gateway']
        );
      }
    }

    const rawCredential = generateSecretToken('hgw_');
    const credentialHash = sha256Hex(rawCredential);
    const cleanName = (gatewayName || enrollment.gateway_name || 'Local POS Gateway').trim().slice(0, 120);

    const gwRes = await client.query(
      `INSERT INTO hybrid_gateways (
         company_id, outlet_id, device_identity, gateway_name,
         credential_hash, credential_status, token_version,
         authority_generation, protocol_version, is_active
       )
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', 1, $6, $7, TRUE)
       RETURNING *`,
      [companyId, outletId, deviceIdentity.trim().slice(0, 150), cleanName, credentialHash, nextGeneration, Number(protocolVersion || 1)]
    );
    const gw = gwRes.rows[0];

    await client.query(
      `UPDATE hybrid_gateway_enrollments
       SET consumed_at = clock_timestamp(), consumed_by_gateway_id = $2
       WHERE id = $1`,
      [enrollment.id, gw.id]
    );

    await client.query(
      `INSERT INTO sync_checkpoints (gateway_id, company_id, outlet_id, last_contiguous_seq, last_config_version)
       VALUES ($1, $2, $3, 0, 1)`,
      [gw.id, companyId, outletId]
    );

    await client.query(
      `INSERT INTO outlet_hybrid_configs (
         company_id, outlet_id, hybrid_mode_enabled, authority_mode,
         active_gateway_id, active_authority_generation, last_provisioned_at
       )
       VALUES ($1, $2, FALSE, 'PROVISIONING', $3, $4, clock_timestamp())
       ON CONFLICT (company_id, outlet_id)
       DO UPDATE SET
         active_gateway_id = EXCLUDED.active_gateway_id,
         active_authority_generation = EXCLUDED.active_authority_generation,
         authority_mode = CASE
           WHEN outlet_hybrid_configs.hybrid_mode_enabled THEN 'HYBRID_ACTIVE'
           ELSE 'PROVISIONING'
         END,
         last_provisioned_at = clock_timestamp(),
         config_version = outlet_hybrid_configs.config_version + 1,
         updated_at = clock_timestamp()`,
      [companyId, outletId, gw.id, nextGeneration]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: replaceExisting ? 'HYBRID_GATEWAY_REPLACED' : 'HYBRID_GATEWAY_ENROLLED',
      entityType: 'HYBRID_GATEWAY',
      entityId: gw.id,
      metadata: { outletId, authorityGeneration: nextGeneration, deviceIdentity: gw.device_identity }
    });

    await client.query('COMMIT');
    return {
      gateway: {
        id: gw.id,
        companyId: gw.company_id,
        outletId: gw.outlet_id,
        deviceIdentity: gw.device_identity,
        gatewayName: gw.gateway_name,
        authorityGeneration: Number(gw.authority_generation),
        protocolVersion: Number(gw.protocol_version),
        credentialStatus: gw.credential_status,
        registeredAt: gw.registered_at
      },
      credential: rawCredential
    };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Authenticates a gateway credential using timing-safe comparison and enforces company/outlet/status checks.
 */
async function authenticateGateway({ gatewayId, credential, companyId = null, outletId = null }, dbPool = pool) {
  assertUuid(gatewayId, 'gatewayId');
  if (!credential || typeof credential !== 'string') {
    throw new HybridError('Gateway credential is required.', 'GATEWAY_UNAUTHORIZED', 401);
  }

  const res = await dbPool.query(`SELECT * FROM hybrid_gateways WHERE id = $1`, [gatewayId]);
  if (res.rows.length === 0) {
    timingSafeHexEqual(sha256Hex(credential), DUMMY_CRED_HASH);
    throw new HybridError('Invalid gateway credentials.', 'GATEWAY_UNAUTHORIZED', 401);
  }

  const gw = res.rows[0];
  const candidateHash = sha256Hex(credential.trim());
  if (!timingSafeHexEqual(candidateHash, gw.credential_hash)) {
    throw new HybridError('Invalid gateway credentials.', 'GATEWAY_UNAUTHORIZED', 401);
  }

  if (companyId && gw.company_id !== companyId) {
    throw new HybridError('Gateway does not belong to this company.', 'TENANT_MISMATCH', 403);
  }
  if (outletId && gw.outlet_id !== outletId) {
    throw new HybridError('Gateway does not belong to this outlet.', 'OUTLET_MISMATCH', 403);
  }
  if (!gw.is_active || gw.credential_status !== 'ACTIVE') {
    throw new HybridError('Gateway credential has been revoked or deactivated.', 'GATEWAY_REVOKED', 401);
  }

  await dbPool.query(
    `UPDATE hybrid_gateways SET last_heartbeat_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1`,
    [gw.id]
  );

  return {
    id: gw.id,
    companyId: gw.company_id,
    outletId: gw.outlet_id,
    deviceIdentity: gw.device_identity,
    gatewayName: gw.gateway_name,
    authorityGeneration: Number(gw.authority_generation),
    protocolVersion: Number(gw.protocol_version),
    tokenVersion: Number(gw.token_version),
    credentialStatus: gw.credential_status
  };
}

async function rotateGatewayCredential(companyId, outletId, gatewayId, actorUserId = null, dbPool = pool) {
  assertUuid(gatewayId, 'gatewayId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const newCred = generateSecretToken('hgw_');
    const newHash = sha256Hex(newCred);
    const res = await client.query(
      `UPDATE hybrid_gateways
       SET credential_hash = $4,
           token_version = token_version + 1,
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2 AND outlet_id = $3 AND is_active = TRUE AND credential_status = 'ACTIVE'
       RETURNING id, token_version`,
      [gatewayId, companyId, outletId, newHash]
    );
    if (res.rows.length === 0) {
      throw new HybridError('Active gateway not found.', 'GATEWAY_NOT_FOUND', 404);
    }

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'HYBRID_GATEWAY_CREDENTIAL_ROTATED',
      entityType: 'HYBRID_GATEWAY',
      entityId: gatewayId,
      metadata: { outletId, tokenVersion: res.rows[0].token_version }
    });

    await client.query('COMMIT');
    return { gatewayId, tokenVersion: Number(res.rows[0].token_version), credential: newCred };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function revokeGateway(companyId, outletId, gatewayId, reason = 'Admin revoked', actorUserId = null, dbPool = pool) {
  assertUuid(gatewayId, 'gatewayId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const res = await client.query(
      `UPDATE hybrid_gateways
       SET is_active = FALSE,
           credential_status = 'REVOKED',
           revoked_at = clock_timestamp(),
           revoked_reason = $4,
           updated_at = clock_timestamp()
       WHERE id = $1 AND company_id = $2 AND outlet_id = $3
       RETURNING id`,
      [gatewayId, companyId, outletId, String(reason).slice(0, 500)]
    );
    if (res.rows.length === 0) {
      throw new HybridError('Gateway not found.', 'GATEWAY_NOT_FOUND', 404);
    }

    await client.query(
      `UPDATE outlet_hybrid_configs
       SET authority_mode = CASE WHEN hybrid_mode_enabled THEN 'RECOVERY_REQUIRED' ELSE 'CLOUD_ONLY' END,
           active_gateway_id = NULL,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND outlet_id = $2 AND active_gateway_id = $3`,
      [companyId, outletId, gatewayId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'HYBRID_GATEWAY_REVOKED',
      entityType: 'HYBRID_GATEWAY',
      entityId: gatewayId,
      metadata: { outletId, reason }
    });

    await client.query('COMMIT');
    return { gatewayId, revoked: true };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Issues or refreshes scoped offline staff authorization metadata (bounded maxOfflineUntil, never indefinite).
 */
async function issueOfflineStaffAuthorization(
  { companyId, outletId, gatewayId, userId, roleCode, tokenVersion = 1, rawPin = null, maxOfflineHours = 24 },
  dbClient = pool
) {
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  assertUuid(gatewayId, 'gatewayId');
  assertUuid(userId, 'userId');

  const hours = Math.min(168, Math.max(1, Number(maxOfflineHours || 24)));
  const pinHash = rawPin ? await hashPin(String(rawPin)) : null;

  const res = await dbClient.query(
    `INSERT INTO offline_staff_authorizations (
       company_id, outlet_id, gateway_id, user_id, role_code, token_version,
       pin_hash_scoped, max_offline_until, is_revoked, last_online_verified_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp() + ($8 || ' hours')::interval, FALSE, clock_timestamp())
     ON CONFLICT (gateway_id, user_id)
     DO UPDATE SET
       role_code = EXCLUDED.role_code,
       token_version = EXCLUDED.token_version,
       pin_hash_scoped = COALESCE(EXCLUDED.pin_hash_scoped, offline_staff_authorizations.pin_hash_scoped),
       max_offline_until = EXCLUDED.max_offline_until,
       is_revoked = FALSE,
       revoked_at = NULL,
       last_online_verified_at = clock_timestamp(),
       updated_at = clock_timestamp()
     RETURNING *`,
    [companyId, outletId, gatewayId, userId, roleCode, Number(tokenVersion), pinHash, String(hours)]
  );
  return res.rows[0];
}

async function revokeOfflineStaffAuthorization(companyId, userId, dbPool = pool) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE offline_staff_authorizations
       SET is_revoked = TRUE, revoked_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE company_id = $1 AND user_id = $2`,
      [companyId, userId]
    );
    await client.query(
      `UPDATE outlet_hybrid_configs
       SET config_version = config_version + 1, updated_at = clock_timestamp()
       WHERE company_id = $1`,
      [companyId]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function verifyOfflineStaffPin(gatewayId, userId, pin, now = new Date(), dbClient = pool) {
  const res = await dbClient.query(
    `SELECT * FROM offline_staff_authorizations WHERE gateway_id = $1 AND user_id = $2`,
    [gatewayId, userId]
  );
  if (res.rows.length === 0) {
    throw new HybridError('Staff member is not enrolled for offline access on this gateway.', 'OFFLINE_AUTH_NOT_ENROLLED', 403);
  }
  const auth = res.rows[0];
  if (auth.is_revoked) {
    throw new HybridError('Staff offline authorization has been revoked.', 'OFFLINE_AUTH_REVOKED', 401);
  }
  if (new Date(auth.max_offline_until).getTime() < now.getTime()) {
    throw new HybridError('Offline authorization window has expired; online renewal required.', 'OFFLINE_AUTH_EXPIRED', 401);
  }
  if (!auth.pin_hash_scoped) {
    throw new HybridError('Offline PIN not configured for this staff member.', 'OFFLINE_PIN_MISSING', 403);
  }
  const valid = await verifyPin(String(pin), auth.pin_hash_scoped);
  if (!valid) {
    throw new HybridError('Invalid offline PIN.', 'INVALID_OFFLINE_PIN', 401);
  }
  return {
    userId: auth.user_id,
    companyId: auth.company_id,
    outletId: auth.outlet_id,
    roleCode: auth.role_code,
    tokenVersion: Number(auth.token_version),
    maxOfflineUntil: auth.max_offline_until
  };
}

/**
 * Controlled authority activation: PROVISIONING -> HYBRID_ACTIVE.
 * Enforces readiness checks: active gateway, heartbeat, completed provisioning snapshot,
 * sync checkpoint, zero open sessions, zero pending payments, zero pending print jobs.
 */
async function activateOutletHybridMode(companyId, outletId, actorUserId = null, dbPool = pool) {
  assertHybridActivationEnabled();
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    await assertOutletBelongsToCompany(client, companyId, outletId);

    const cfgRes = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2 FOR UPDATE`,
      [companyId, outletId]
    );
    const cfg = cfgRes.rows[0];
    if (!cfg || !cfg.active_gateway_id) {
      throw new HybridError('No active enrolled gateway found for this outlet.', 'ACTIVE_GATEWAY_REQUIRED', 409);
    }

    const gwRes = await client.query(
      `SELECT * FROM hybrid_gateways WHERE id = $1 AND is_active = TRUE AND credential_status = 'ACTIVE'`,
      [cfg.active_gateway_id]
    );
    if (gwRes.rows.length === 0) {
      throw new HybridError('Enrolled gateway is not active.', 'GATEWAY_NOT_ACTIVE', 409);
    }
    if (!gwRes.rows[0].last_heartbeat_at) {
      throw new HybridError('Gateway readiness check failed: no heartbeat recorded yet.', 'GATEWAY_NOT_READY', 409);
    }

    const snapRes = await client.query(
      `SELECT id, completed_at FROM provisioning_snapshots
       WHERE company_id = $1 AND outlet_id = $2 AND gateway_id = $3 AND status = 'COMPLETED'
       ORDER BY completed_at DESC LIMIT 1`,
      [companyId, outletId, cfg.active_gateway_id]
    );
    if (snapRes.rows.length === 0) {
      throw new HybridError('Cannot activate HYBRID_ACTIVE before completing initial provisioning.', 'PROVISIONING_REQUIRED', 409);
    }

    const lockKey = crypto.createHash('sha256').update(`hybrid_outlet:${companyId}:${outletId}`).digest().readInt32BE(0);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

    const snapTime = snapRes.rows[0].completed_at;
    const staleCloudWrites = await client.query(
      `SELECT
         (SELECT COUNT(*)::int FROM invoices WHERE company_id = $1 AND created_at > $2) +
         (SELECT COUNT(*)::int FROM table_sessions WHERE company_id = $1 AND created_at > $2) +
         (SELECT COUNT(*)::int FROM kots WHERE company_id = $1 AND created_at > $2) AS cnt`,
      [companyId, snapTime]
    );
    if (Number(staleCloudWrites.rows[0]?.cnt || 0) > 0) {
      throw new HybridError(
        'Cloud transactions were committed after the latest provisioning snapshot. Re-provision before activating.',
        'SNAPSHOT_STALE_CLOUD_WRITES_DETECTED',
        409
      );
    }

    const cpRes = await client.query(`SELECT 1 FROM sync_checkpoints WHERE gateway_id = $1`, [cfg.active_gateway_id]);
    if (cpRes.rows.length === 0) {
      throw new HybridError('Missing synchronization checkpoint.', 'CHECKPOINT_REQUIRED', 409);
    }

    const openSessionsRes = await client.query(
      `SELECT id FROM table_sessions
       WHERE company_id = $1 AND closed_at IS NULL AND status NOT IN ('COMPLETED', 'CANCELLED', 'CLOSED')`,
      [companyId]
    );
    const openSessionIds = openSessionsRes.rows.map((r) => r.id);
    if (openSessionIds.length > 0) {
      const snapCounts = snapRes.rows[0].record_counts || {};
      const snapOpenCount = Number(snapCounts.openTableSessions ?? -1);
      const staleSessionUpdates = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM table_sessions WHERE company_id = $1 AND updated_at > $2) +
           (SELECT COUNT(*)::int FROM table_order_items WHERE company_id = $1 AND updated_at > $2) AS cnt`,
        [companyId, snapTime]
      );
      if (snapOpenCount !== openSessionIds.length || Number(staleSessionUpdates.rows[0]?.cnt || 0) > 0) {
        throw new HybridError('Close or settle all open table sessions before activating hybrid mode.', 'OPEN_SESSIONS_EXIST', 409);
      }
    }

    const pendingPayments = await client.query(
      `SELECT COUNT(*)::int AS c FROM payments WHERE company_id = $1 AND status = 'PENDING'`,
      [companyId]
    );
    if (pendingPayments.rows[0].c > 0) {
      throw new HybridError('Resolve all pending payments before activating hybrid mode.', 'PENDING_PAYMENTS_EXIST', 409);
    }

    const pendingPrintJobs = await client.query(
      `SELECT COUNT(*)::int AS c FROM print_jobs WHERE company_id = $1 AND status IN ('PENDING', 'CLAIMED')`,
      [companyId]
    );
    if (pendingPrintJobs.rows[0].c > 0) {
      throw new HybridError('Resolve all outstanding print jobs before activating hybrid mode.', 'PENDING_PRINT_JOBS_EXIST', 409);
    }

    await client.query(
      `UPDATE outlet_hybrid_configs
       SET hybrid_mode_enabled = TRUE,
           authority_mode = 'HYBRID_ACTIVE',
           config_version = config_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'HYBRID_AUTHORITY_ACTIVATED',
      entityType: 'OUTLET_HYBRID_CONFIG',
      entityId: cfg.id,
      metadata: {
        outletId,
        gatewayId: cfg.active_gateway_id,
        authorityGeneration: cfg.active_authority_generation,
        handedOverOpenSessionIds: openSessionIds
      }
    });

    await client.query('COMMIT');
    return getOutletHybridConfig(companyId, outletId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Transactional single-writer authority check.
 * Must be called inside operational write transactions on CLOUD_SERVER so no race condition
 * can occur between cloud writes and gateway activation.
 */
async function assertCloudWriteAllowedTx(client, companyId, outletId = null) {
  if (getRuntimeMode() !== 'CLOUD_SERVER' || !companyId) return;

  const res = outletId
    ? await client.query(
        `SELECT outlet_id, authority_mode, failover_lease_enabled, cloud_writer_lease_until
         FROM outlet_hybrid_configs
         WHERE company_id = $1 AND outlet_id = $2 AND hybrid_mode_enabled = TRUE
           AND authority_mode IN ('CLOUD_PRIMARY', 'LOCAL_FAILOVER', 'HYBRID_ACTIVE', 'RECOVERY_REQUIRED')
         LIMIT 1 FOR SHARE`,
        [companyId, outletId]
      )
    : await client.query(
        `SELECT ohc.outlet_id, ohc.authority_mode, ohc.failover_lease_enabled, ohc.cloud_writer_lease_until
         FROM outlet_hybrid_configs ohc
         JOIN outlets o ON o.id = ohc.outlet_id
         WHERE ohc.company_id = $1 AND ohc.hybrid_mode_enabled = TRUE
           AND ohc.authority_mode IN ('CLOUD_PRIMARY', 'LOCAL_FAILOVER', 'HYBRID_ACTIVE', 'RECOVERY_REQUIRED')
           AND o.is_default = TRUE
         LIMIT 1 FOR SHARE`,
        [companyId]
      );

  if (res.rows.length > 0) {
    const row = res.rows[0];
    if (row.authority_mode === 'CLOUD_PRIMARY') {
      if (row.failover_lease_enabled && row.cloud_writer_lease_until && new Date(row.cloud_writer_lease_until) <= new Date()) {
        throw new HybridError(
          'Cloud writer lease expired while the local gateway was unreachable. Remote writes are fenced to prevent split-brain.',
          'CLOUD_LEASE_EXPIRED_FAILOVER_ACTIVE',
          409
        );
      }
      return;
    }
    throw new HybridError(
      'This outlet is operating under Local Gateway authority. Operational writes must be performed on the local POS gateway.',
      'HYBRID_LOCAL_AUTHORITY_ACTIVE',
      409
    );
  }
}

/**
 * Transitions an outlet into LOCAL_FAILOVER (fencing cloud writes and incrementing authority_generation).
 * Can also be invoked by an admin/manager to perform a controlled failover.
 */
async function transitionToLocalFailover({ companyId, outletId, actorUserId = null, reason = 'Controlled local failover' }, dbPool = pool) {
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const cfgRes = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2 FOR UPDATE`,
      [companyId, outletId]
    );
    if (cfgRes.rowCount === 0) {
      throw new HybridError('Outlet hybrid configuration not found.', 'NOT_FOUND', 404);
    }
    const cfg = cfgRes.rows[0];
    if (!cfg.active_gateway_id) {
      throw new HybridError('Cannot fail over to local without an enrolled active gateway.', 'GATEWAY_REQUIRED', 409);
    }
    const nextGen = Number(cfg.active_authority_generation || 1) + 1;

    await client.query(
      `UPDATE outlet_hybrid_configs
       SET hybrid_mode_enabled = TRUE,
           authority_mode = 'LOCAL_FAILOVER',
           active_authority_generation = $3,
           cloud_writer_lease_until = NULL,
           config_version = config_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId, nextGen]
    );
    await client.query(
      `UPDATE hybrid_gateways SET authority_generation = $2, updated_at = clock_timestamp() WHERE id = $1`,
      [cfg.active_gateway_id, nextGen]
    );
    // Cancel stale queued cloud-to-gateway commands from prior generation
    await client.query(
      `UPDATE hybrid_admin_commands
       SET status = 'EXPIRED', error_message = COALESCE(error_message, 'Expired on authority failover to local')
       WHERE company_id = $1 AND outlet_id = $2 AND status = 'PENDING_GATEWAY'`,
      [companyId, outletId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'AUTHORITY_TRANSITION_LOCAL_FAILOVER',
      entityType: 'OUTLET_HYBRID_CONFIG',
      entityId: cfg.id,
      metadata: { outletId, gatewayId: cfg.active_gateway_id, previousGeneration: Number(cfg.active_authority_generation || 1), nextGeneration: nextGen, reason }
    });
    try {
      const { publishEventTx } = require('./realtime-events.service');
      await publishEventTx(client, {
        companyId,
        eventType: 'authority.changed',
        aggregateType: 'AUTHORITY',
        aggregateId: outletId,
        minRole: 'STAFF',
        payload: { outletId, authorityMode: 'LOCAL_FAILOVER', authorityGeneration: nextGen }
      });
    } catch {}
    await client.query('COMMIT');
    return getOutletHybridConfig(companyId, outletId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Safely hands authority back from LOCAL_FAILOVER / HYBRID_ACTIVE to CLOUD_PRIMARY.
 * Requires zero unresolved sync conflicts and zero unacknowledged outbox operations
 * from the active gateway, and reconciles daily sequence high-water marks.
 */
async function transitionToCloudPrimary({ companyId, outletId, actorUserId = null, gatewayReportedPendingOutbox = null }, dbPool = pool) {
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const cfgRes = await client.query(
      `SELECT * FROM outlet_hybrid_configs WHERE company_id = $1 AND outlet_id = $2 FOR UPDATE`,
      [companyId, outletId]
    );
    if (cfgRes.rowCount === 0) {
      throw new HybridError('Outlet hybrid configuration not found.', 'NOT_FOUND', 404);
    }
    const cfg = cfgRes.rows[0];
    if (gatewayReportedPendingOutbox !== null && Number(gatewayReportedPendingOutbox) > 0) {
      throw new HybridError(
        `Cannot restore CLOUD_PRIMARY while ${gatewayReportedPendingOutbox} local outbox operations remain unsynchronized.`,
        'RECONCILIATION_INCOMPLETE',
        409
      );
    }
    const conflictRes = await client.query(
      `SELECT COUNT(*)::int AS c FROM sync_conflicts WHERE company_id = $1 AND outlet_id = $2 AND status = 'OPEN'`,
      [companyId, outletId]
    );
    if (conflictRes.rows[0].c > 0) {
      throw new HybridError(
        `Cannot restore CLOUD_PRIMARY while ${conflictRes.rows[0].c} unresolved sync conflicts exist.`,
        'UNRESOLVED_SYNC_CONFLICTS',
        409
      );
    }
    const nextGen = Number(cfg.active_authority_generation || 1) + 1;
    await client.query(
      `UPDATE outlet_hybrid_configs
       SET hybrid_mode_enabled = TRUE,
           authority_mode = 'CLOUD_PRIMARY',
           active_authority_generation = $3,
           cloud_writer_lease_until = CASE
             WHEN failover_lease_enabled THEN clock_timestamp() + (failover_lease_seconds || ' seconds')::interval
             ELSE NULL
           END,
           config_version = config_version + 1,
           updated_at = clock_timestamp()
       WHERE company_id = $1 AND outlet_id = $2`,
      [companyId, outletId, nextGen]
    );
    if (cfg.active_gateway_id) {
      await client.query(
        `UPDATE hybrid_gateways SET authority_generation = $2, updated_at = clock_timestamp() WHERE id = $1`,
        [cfg.active_gateway_id, nextGen]
      );
    }
    await client.query(
      `UPDATE hybrid_admin_commands
       SET status = 'EXPIRED', error_message = COALESCE(error_message, 'Expired on transition to CLOUD_PRIMARY')
       WHERE company_id = $1 AND outlet_id = $2 AND status = 'PENDING_GATEWAY'`,
      [companyId, outletId]
    );

    await recordAuditEventTx(client, {
      companyId,
      userId: actorUserId,
      action: 'AUTHORITY_TRANSITION_CLOUD_PRIMARY',
      entityType: 'OUTLET_HYBRID_CONFIG',
      entityId: cfg.id,
      metadata: { outletId, gatewayId: cfg.active_gateway_id, previousGeneration: Number(cfg.active_authority_generation || 1), nextGeneration: nextGen }
    });
    try {
      const { publishEventTx } = require('./realtime-events.service');
      await publishEventTx(client, {
        companyId,
        eventType: 'authority.changed',
        aggregateType: 'AUTHORITY',
        aggregateId: outletId,
        minRole: 'STAFF',
        payload: { outletId, authorityMode: 'CLOUD_PRIMARY', authorityGeneration: nextGen }
      });
    } catch {}
    await client.query('COMMIT');
    return getOutletHybridConfig(companyId, outletId, dbPool);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function configureFailoverLease({ companyId, outletId, enabled, leaseSeconds = 180, actorUserId = null }, dbPool = pool) {
  assertUuid(companyId, 'companyId');
  assertUuid(outletId, 'outletId');
  const safeSec = Math.min(Math.max(Number(leaseSeconds || 180), 20), 900);
  // Never retroactively shorten an already-issued active cloud_writer_lease_until
  await dbPool.query(
    `UPDATE outlet_hybrid_configs
     SET failover_lease_enabled = $3,
         failover_lease_seconds = $4,
         cloud_writer_lease_until = CASE
           WHEN $3 = TRUE AND authority_mode = 'CLOUD_PRIMARY'
           THEN GREATEST(
             COALESCE(cloud_writer_lease_until, clock_timestamp()),
             clock_timestamp() + make_interval(secs => $4::int)
           )
           ELSE NULL
         END,
         updated_at = clock_timestamp()
     WHERE company_id = $1 AND outlet_id = $2`,
    [companyId, outletId, Boolean(enabled), safeSec]
  );
  return getOutletHybridConfig(companyId, outletId, dbPool);
}

const gatewayLanUrlRegistry = new Map();

function recordGatewayLanUrl(gatewayId, rawLanUrl) {
  if (!gatewayId || !rawLanUrl || typeof rawLanUrl !== 'string') return;
  const trimmed = rawLanUrl.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.|127\.0\.0\.1|localhost)/i.test(trimmed)) {
    return;
  }
  gatewayLanUrlRegistry.set(gatewayId, { lanBaseUrl: trimmed, updatedAt: Date.now() });
}

async function getActiveHybridGatewayInfo(dbPool, companyId) {
  if (!dbPool || !companyId) return null;
  try {
    const res = await dbPool.query(
      `SELECT ohc.outlet_id, ohc.authority_mode, ohc.active_gateway_id
       FROM outlet_hybrid_configs ohc
       JOIN outlets o ON o.id = ohc.outlet_id
       WHERE ohc.company_id = $1
         AND ohc.hybrid_mode_enabled = TRUE
         AND ohc.authority_mode IN ('CLOUD_PRIMARY', 'LOCAL_FAILOVER', 'HYBRID_ACTIVE', 'RECOVERY_REQUIRED')
         AND o.is_default = TRUE
       LIMIT 1`,
      [companyId]
    );
    if (!res?.rows?.length) return null;
    const row = res.rows[0];
    const cached = row.active_gateway_id ? gatewayLanUrlRegistry.get(row.active_gateway_id) : null;
    return {
      active: row.authority_mode === 'HYBRID_ACTIVE' || row.authority_mode === 'LOCAL_FAILOVER',
      outletId: row.outlet_id,
      authorityMode: row.authority_mode,
      gatewayId: row.active_gateway_id,
      lanBaseUrl: cached?.lanBaseUrl || null
    };
  } catch {
    return null;
  }
}

async function bumpOutletConfigVersionTx(dbClient, companyId) {
  if (!dbClient || !companyId) return;
  try {
    await dbClient.query(
      `UPDATE outlet_hybrid_configs
       SET config_version = config_version + 1, updated_at = clock_timestamp()
       WHERE company_id = $1 AND hybrid_mode_enabled = TRUE`,
      [companyId]
    );
  } catch {
    // Safe no-op in minimal unit test mocks or pre-058 schemas
  }
}

async function withConfigBumpTx(dbPool, companyId, fn) {
  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await bumpOutletConfigVersionTx(client, companyId);
    await client.query('COMMIT');
    try {
      const { publishEventTx } = require('./realtime-events.service');
      publishEventTx(dbPool, {
        companyId,
        eventType: 'hybrid.config_updated',
        aggregateType: 'CONFIG',
        aggregateId: companyId,
        minRole: 'GATEWAY',
        payload: { companyId }
      }).catch(() => {});
    } catch {}
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

module.exports = {
  HybridError,
  bumpOutletConfigVersionTx,
  withConfigBumpTx,
  recordGatewayLanUrl,
  getActiveHybridGatewayInfo,
  isHybridActivationGloballyEnabled,
  assertHybridActivationEnabled,
  getOutletHybridConfig,
  configureOutletHybridMode,
  activateOutletHybridMode,
  transitionToLocalFailover,
  transitionToCloudPrimary,
  configureFailoverLease,
  assertCloudWriteAllowedTx,
  createEnrollmentToken,
  enrollGateway,
  authenticateGateway,
  rotateGatewayCredential,
  revokeGateway,
  issueOfflineStaffAuthorization,
  revokeOfflineStaffAuthorization,
  verifyOfflineStaffPin
};
