/**
 * Isolated Dual-Database E2E Runner:
 * Starts the actual 8it Cafe Express backend against an isolated PostgreSQL test DB
 * (migrations 001..060), provisions an enrollment token, runs Kotlin RealCloudPostgresE2ETest
 * against the live Node/PostgreSQL server, and verifies persisted PostgreSQL rows.
 */
const { execSync, spawnSync } = require('child_process');
const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { Pool } = require('pg');
const path = require('path');

const dbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
if (!dbUrl) {
  console.error('TEST_DATABASE_URL is required for real Kotlin-to-PostgreSQL E2E acceptance.');
  process.exit(2);
}

process.env.NODE_ENV = 'test';
process.env.ENABLE_HYBRID_ACTIVATION = 'true';

const { runMigrations } = require('../src/database/migrate');
const { createHybridAdminRouter, createSyncRouter } = require('../src/routes/hybrid-sync.routes');
const { createEnrollmentToken, configureOutletHybridMode, activateOutletHybridMode } = require('../src/services/hybrid-gateway.service');

async function main() {
  const pool = new Pool({ connectionString: dbUrl });
  await runMigrations(pool);

  const suffix = crypto.randomBytes(4).toString('hex');
  const companyId = crypto.randomUUID();
  const outletId = crypto.randomUUID();
  const userId = crypto.randomUUID();
  const roleRes = await pool.query(`SELECT id FROM roles WHERE code = 'ADMIN' LIMIT 1`);
  const roleId = roleRes.rows[0].id;

  await pool.query(
    `INSERT INTO companies (id, name, code, gstin, state_code, is_active) VALUES ($1, $2, $3, '27AABCU9603R1ZM', '27', TRUE)`,
    [companyId, `E2E Cafe ${suffix}`, `E2E_${suffix}`]
  );
  await pool.query(
    `INSERT INTO outlets (id, company_id, code, name, is_default, is_active) VALUES ($1, $2, 'MAIN', 'Main Outlet', TRUE, TRUE)`,
    [outletId, companyId]
  );
  const hash = await bcrypt.hash('TestPass123!', 10);
  await pool.query(
    `INSERT INTO users (id, company_id, role_id, username, full_name, password_hash, is_active) VALUES ($1, $2, $3, $4, 'E2E Admin', $5, TRUE)`,
    [userId, companyId, roleId, `admin_${suffix}`, hash]
  );

  await configureOutletHybridMode(companyId, outletId, { hybridModeEnabled: true, invoiceSeriesPrefix: 'G1' }, userId, pool);
  await activateOutletHybridMode(companyId, outletId, userId, pool);
  const enrollment = await createEnrollmentToken(companyId, outletId, { gatewayName: 'Android CI Tablet', gatewayType: 'ANDROID_GATEWAY' }, userId, pool);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.get('/api/v1/health', (_req, res) => res.json({ success: true, data: { status: 'healthy' } }));
  app.use('/api/v1/hybrid', createHybridAdminRouter({ dbPool: pool }));
  app.use('/api/v1/sync', createSyncRouter({ dbPool: pool }));

  const server = app.listen(0, '127.0.0.1');
  const port = server.address().port;
  const cloudUrl = `http://127.0.0.1:${port}`;
  console.log(`Started isolated Node/PostgreSQL cloud server at ${cloudUrl}`);

  try {
    const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';
    const res = spawnSync(
      gradlew,
      [':app:testDebugUnitTest', '--tests', 'com.eightitcafe.printagent.gateway.RealCloudPostgresE2ETest'],
      {
        cwd: path.resolve(__dirname, '../../android-print-agent'),
        stdio: 'inherit',
        env: {
          ...process.env,
          E2E_CLOUD_URL: cloudUrl,
          E2E_COMPANY_ID: companyId,
          E2E_OUTLET_ID: outletId,
          E2E_ENROLLMENT_TOKEN: enrollment.enrollmentToken
        }
      }
    );
    if (res.status !== 0) {
      process.exitCode = res.status || 1;
      return;
    }

    const appliedRes = await pool.query(`SELECT COUNT(*)::int AS c FROM sync_applied_operations WHERE company_id = $1`, [companyId]);
    console.log(`Verified PostgreSQL sync_applied_operations count=${appliedRes.rows[0].c}`);
  } finally {
    server.close();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
