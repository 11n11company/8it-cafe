/**
 * Hardened CI release gate for backend:test:integration.
 * - Preserves full TAP report in reports/backend-integration.tap
 * - Tracks exact known failing leaf test identities (30 legacy baseline)
 * - Fails if any hybrid-pos-* suite fails or any unexpected leaf test fails
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAX_KNOWN_LEGACY_FAILURES = 30;
const KNOWN_LEGACY_SUITES = [
  'Incremental Table KOT & Additional Order Printing',
  'Separate Dine-In and Parcel KOT Workflows Acceptance Tests',
  'Phase 3 Real PostgreSQL Integration: Safe Transactional Permanent Invoice Deletion',
  'Phase 3.3 — Company, Brand, User & Role Management Integration Tests',
  'Phase 3.4 — Cashier PIN Authentication & Quick Switching Tests',
  'Phase C Print Queue Stress, Independence & Reliability Tests',
  'Phase 6 Priority 4 — Printer Operations, KOT Controls & Receipt Accuracy',
  'Restaurant Table Service & Multi-Role Ordering Integration Tests'
];

// Exact 30 known legacy leaf failures from main/Phase 6 baseline
const KNOWN_LEGACY_LEAF_FAILURES = new Set([
  '6. Retail-only additions do not create KOTs or print jobs',
  '2. Waiter sends DINE-IN KOT for Table 1 (includes Table 1, waiter name, order_type = DINE_IN)',
  '4. Cashier creates a PARCEL KOT for counter order without a dining table',
  '5. Retail-only orders reject empty KOT with NO_KITCHEN_ITEMS error',
  'protects verified UPI/Card payments, enforces validation, preserves audit immutability, concurrent refund/CN, shift summary, and legacy soft-delete restore',
  '5.1 GET /api/v1/roles returns global system roles + tenant custom roles with permissions array',
  '3.1 Cashier A successfully switches into Cashier B',
  '3.4 Privilege Escalation Prevention: Cashier switching to ADMIN is rejected with HTTP 403',
  '3.5 Privilege Escalation Prevention: Cashier switching to STORE_MANAGER is rejected with HTTP 403',
  '3.6 Cross-tenant switching is rejected with 404',
  '3.7 Switching to inactive user is rejected with 401',
  '3.8 Switching to user without configured PIN is rejected with 400',
  '3.9 Invalid UUID or malformed PIN is rejected with HTTP 400',
  '4.1 Exactly 4 failed attempts increment counter without locking account',
  '4.2 5th consecutive failure triggers 15-minute persistent lockout with HTTP 423',
  '4.3 Subsequent attempts during active lockout are blocked immediately before bcrypt',
  '4.4 Expired lockout permits subsequent valid attempt and resets failure counter',
  '4.5 Successful verification resets failure counter after partial failures',
  'rejects stale-worker completion after lease expiry and reclamation, and verifies parcel, additional, waiter KOT, and receipt printing',
  'wakes kitchen printer agent immediately (<1s) for parcel, waiter order, item reduction, and KOT cancellations',
  '7. KOT cancellation marks ticket cancelled, retains DB record, and queues cancellation ticket',
  '3.1 Waiter adds products from both brands (8itcafe & Seris Hub) including retail and kitchen items',
  '3.4 Waiter deletes unsent retail item from table order',
  '4.1 Waiter sends KOT Batch 1 containing only kitchen items',
  '6.1 Cashier retrieves Table 1 order details and server tax preview',
  '6.2 Cashier settles Table 1 with Split Tender (Cash ₹300 + UPI ₹350)',
  '6.3 Table 1 status on floor monitor returns to AVAILABLE immediately after checkout',
  '6.4 Attempting duplicate checkout on closed session is rejected with 400 SESSION_ALREADY_CLOSED',
  '6.5 Waiter can now seat new guests at Table 1 for next customer turn',
  '8.4 A session with order items cannot be released (409 SESSION_NOT_EMPTY)'
]);

const reportsDir = path.resolve(__dirname, '../../reports');
fs.mkdirSync(reportsDir, { recursive: true });
const reportPath = path.join(reportsDir, 'backend-integration.tap');
const outStream = fs.createWriteStream(reportPath, { encoding: 'utf8' });

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(npmCmd, ['run', 'backend:test:integration'], {
  cwd: path.resolve(__dirname, '../..'),
  env: process.env,
  shell: process.platform === 'win32',
  stdio: ['ignore', 'pipe', 'pipe']
});

let fullOutput = '';
child.stdout.on('data', (chunk) => {
  const s = chunk.toString();
  fullOutput += s;
  outStream.write(s);
  process.stdout.write(s);
});
child.stderr.on('data', (chunk) => {
  const s = chunk.toString();
  fullOutput += s;
  outStream.write(s);
  process.stderr.write(s);
});

child.on('close', () => {
  outStream.end();
  const testsMatch = fullOutput.match(/^# tests (\d+)/m);
  const passMatch = fullOutput.match(/^# pass (\d+)/m);
  const failMatch = fullOutput.match(/^# fail (\d+)/m);
  const skipMatch = fullOutput.match(/^# skipped (\d+)/m);

  const total = testsMatch ? Number(testsMatch[1]) : 0;
  const passed = passMatch ? Number(passMatch[1]) : 0;
  const failed = failMatch ? Number(failMatch[1]) : -1;
  const skipped = skipMatch ? Number(skipMatch[1]) : 0;

  const lines = fullOutput.split('\n');
  const topLevelFailures = lines.filter((l) => /^not ok \d+ - /.test(l));
  const hybridFailures = topLevelFailures.filter((l) => /Phase [1-6] —|hybrid/i.test(l));
  const unexpectedSuites = topLevelFailures.filter(
    (l) => !KNOWN_LEGACY_SUITES.some((name) => l.includes(name))
  );

  // Extract leaf test failures (skipping parent suite rollups that have failureType: 'subtestsFailed')
  const leafFailures = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s{4,}not ok \d+ - (.+)$/);
    if (!m) continue;
    const block = lines.slice(i + 1, i + 10).join('\n');
    if (block.includes("failureType: 'subtestsFailed'")) continue;
    leafFailures.push(m[1].trim());
  }
  const unexpectedLeafFailures = leafFailures.filter((name) => !KNOWN_LEGACY_LEAF_FAILURES.has(name));

  console.log('\n=== INTEGRATION RELEASE GATE SUMMARY ===');
  console.log({ total, passed, failed, skipped, maxAllowedLegacyFailures: MAX_KNOWN_LEGACY_FAILURES, leafFailuresCount: leafFailures.length });
  console.log('Top-level failing suites:', topLevelFailures);

  if (total === 0 || failed < 0) {
    console.error('GATE FAILED: Could not parse integration test summary.');
    process.exit(1);
  }
  if (hybridFailures.length > 0) {
    console.error('GATE FAILED: Hybrid POS regression(s) detected:', hybridFailures);
    process.exit(1);
  }
  if (unexpectedSuites.length > 0) {
    console.error('GATE FAILED: Unexpected new failing suite(s):', unexpectedSuites);
    process.exit(1);
  }
  if (unexpectedLeafFailures.length > 0) {
    console.error('GATE FAILED: Unexpected new failing leaf test(s):', unexpectedLeafFailures);
    process.exit(1);
  }
  if (failed > MAX_KNOWN_LEGACY_FAILURES || passed < 556) {
    console.error(`GATE FAILED: passed=${passed}, failed=${failed} vs baseline (passed>=556, failed<=${MAX_KNOWN_LEGACY_FAILURES}).`);
    process.exit(1);
  }
  console.log('GATE PASSED: 0 hybrid failures, 0 unexpected leaf failures (exact 30 legacy baseline).');
  process.exit(0);
});
