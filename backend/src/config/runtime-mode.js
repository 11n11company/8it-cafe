/**
 * Cafe Cloud POS - Explicit Runtime Mode & Production DB Safety Guard
 * Distinguishes CLOUD_SERVER, LOCAL_GATEWAY, and TEST_GATEWAY.
 * Strictly prevents LOCAL_GATEWAY or TEST_GATEWAY from connecting to production Railway PostgreSQL.
 */

const VALID_RUNTIME_MODES = new Set(['CLOUD_SERVER', 'LOCAL_GATEWAY', 'TEST_GATEWAY']);

function getRuntimeMode(env = process.env) {
  const raw = (env.RUNTIME_MODE || '').trim().toUpperCase();
  if (!raw) return 'CLOUD_SERVER';
  if (!VALID_RUNTIME_MODES.has(raw)) {
    throw new Error(`Invalid RUNTIME_MODE "${raw}". Must be one of: CLOUD_SERVER, LOCAL_GATEWAY, TEST_GATEWAY.`);
  }
  return raw;
}

function assertLocalGatewayDatabaseSafety(dbConfig = {}, env = process.env) {
  const mode = getRuntimeMode(env);
  if (mode === 'CLOUD_SERVER') return;

  const host = String(dbConfig.host || env.DB_HOST || '').toLowerCase();
  const url = String(dbConfig.connectionString || env.DATABASE_URL || '').toLowerCase();
  const combined = `${host} ${url}`;

  const forbiddenMarkers = [
    'railway.internal',
    'rlwy.net',
    'railway.app',
    'supabase.co',
    'neon.tech',
    'rds.amazonaws.com'
  ];

  for (const marker of forbiddenMarkers) {
    if (combined.includes(marker)) {
      throw new Error(
        `[SECURITY FATAL] ${mode} is strictly prohibited from connecting to cloud/production PostgreSQL (${marker}).`
      );
    }
  }
}

module.exports = {
  VALID_RUNTIME_MODES,
  getRuntimeMode,
  assertLocalGatewayDatabaseSafety
};
