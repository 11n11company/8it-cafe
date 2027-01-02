# 11. Cleanup & Stabilization Plan

## Proposed Cleanup Sequence (Awaiting Approval)
1. **Batch 1 — Confirmed Safe Dead Code (Category A, ~1h, Low Risk)**:
   - Remove `android-print-agent/.../gateway/GatewayServerPrototype.kt` and `GatewayFeasibilityPrototypeTest.kt`.
   - Remove `frontend/src/components/admin/AuditLogAdmin.jsx` and `BackupRecoveryAdmin.jsx` (after confirming neither is needed in `AdminDashboard`).
   - Run `frontend:build`, `frontend:test`, and `gradlew testDebugUnitTest`.
2. **Batch 2 — Duplicate Logic Consolidation (Category B, ~2h, Low Risk)**:
   - Consolidate `backend/src/services/report-calculations.js` into `reports.service.js` (or export shared helpers used by both) and verify `backend:test:unit` + `reports.integration.test.js`.
3. **Batch 3 — Legacy Node Gateway Retirement (Category C, ~4h, Medium Risk)**:
   - Migrate `hybrid-pos-phase3/4/5/6.integration.test.js` assertions to `AndroidSyncWorker` / `GatewayKtorServer` / `online-first-e2e.integration.test.js`, then remove `backend/src/gateway/local-gateway.server.js` and `sync-worker.js`.
4. **Batch 4 — Controlled 20s Lease & Physical Acceptance (Production)**:
   - Transition `failover_lease_seconds` from `420` -> `20` via `PATCH /api/v1/hybrid/outlets/4f817986-a973-407a-95cf-52abf3299fb7/failover-lease` (Policy A).
   - Execute physical WAN outage, waiter LAN, printer, and recovery reconciliation tests.

## Rollback Procedure
- Code rollback: `git revert` individual cleanup batch commits.
- Lease rollback: `PATCH /failover-lease` back to `leaseSeconds: 420` (no transaction data overwritten).
