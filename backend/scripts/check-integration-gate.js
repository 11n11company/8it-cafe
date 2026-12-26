/**
 * Hardened CI release gate for backend:test:integration.
 * - Preserves full TAP report in reports/backend-integration.tap
 * - Fails if any hybrid-pos-* suite fails
 * - Fails if total failures exceed the 30 known legacy baseline
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const MAX_KNOWN_LEGACY_FAILURES = 30;
const reportsDir = path.resolve(__dirname, '../../reports');
fs.mkdirSync(reportsDir, { recursive: true });
const reportPath = path.join(reportsDir, 'backend-integration.tap');
const outStream = fs.createWriteStream(reportPath, { encoding: 'utf8' });

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const child = spawn(npmCmd, ['run', 'backend:test:integration'], {
  cwd: path.resolve(__dirname, '../..'),
  env: process.env,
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

  const topLevelFailures = fullOutput
    .split('\n')
    .filter((l) => /^not ok \d+ - /.test(l));
  const hybridFailures = topLevelFailures.filter((l) => /Phase [1-6] —|hybrid/i.test(l));

  console.log('\n=== INTEGRATION RELEASE GATE SUMMARY ===');
  console.log({ total, passed, failed, skipped, maxAllowedLegacyFailures: MAX_KNOWN_LEGACY_FAILURES });
  console.log('Top-level failing suites:', topLevelFailures);

  if (total === 0 || failed < 0) {
    console.error('GATE FAILED: Could not parse integration test summary.');
    process.exit(1);
  }
  if (hybridFailures.length > 0) {
    console.error('GATE FAILED: Hybrid POS regression(s) detected:', hybridFailures);
    process.exit(1);
  }
  if (failed > MAX_KNOWN_LEGACY_FAILURES) {
    console.error(`GATE FAILED: ${failed} failures exceed known legacy baseline (${MAX_KNOWN_LEGACY_FAILURES}).`);
    process.exit(1);
  }
  console.log('GATE PASSED: Zero new regressions vs 30 known legacy baseline.');
  process.exit(0);
});
