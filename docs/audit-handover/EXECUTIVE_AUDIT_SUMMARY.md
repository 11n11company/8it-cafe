# 1. Executive Audit Summary — 8it Cafe Cloud POS

**Audit Branch**: `audit/production-handover-readiness` (from `main` @ `7296ca2`)  
**Audit Date**: 2027-01-02  
**Audit Mode**: Read-only baseline inspection (no code removed, no production data modified).

## Overall System Condition
8it Cafe Cloud POS operates on an **Online-First with Local Offline Backup** architecture:
- **Cloud Primary**: React 19 + Vite (`8it-cafe-frontend.vercel.app`) -> Node.js/Express (`8it-cafe-production.up.railway.app`) -> PostgreSQL 16/18 (`103` tables, `368` indexes, `67` applied migrations).
- **Local Offline Backup & Print Agent**: Android `v1.6.6-onlinefirst` (`versionCode = 42`, SHA-256 `45417E42260A5B5CF702CEF4E103125C9F4FC962803AACE73BBE40587CBD7324`) running embedded Ktor CIO (`127.0.0.1:8080` + LAN TLS terminator), SQLite WAL (`19` migrations), `PrintQueueForegroundService` (LAN ESC/POS `9100`), and `GatewayForegroundService` (`AndroidSyncWorker` + WebSocket wakeup).
- **Manual-Only Bidirectional Switching**: Unsolicited automatic outage takeover is disabled by default; when offline, pressing **Switch to Local Mode** sets `pending_local_takeover = 1` and completes automatically after lease expiry without repeated taps. Manual Local Mode stays active until the operator clicks **Switch Back to Online Mode**.
- **Local Data Parity & Backup Security Fixed**: `AndroidBillingEngine.listInvoices`, `AndroidTableAndKotEngine.listParcelOrders`, and `resolveIstDateRange` now return `parcel_order_number`, `cashier_name_snapshot`, `payment_method`, `item_count`, `items`, `kot_status`, and `Asia/Kolkata` date bounds. `GatewaySettingsActivity` one-click backup now uses `GatewayForegroundService.getOrCreateBackupAesKey(context)` (`SecureRandom` + `CredentialVault`).
- **Production Authority Snapshot (Read-Only)**: `authority_mode = CLOUD_PRIMARY`, `active_authority_generation = 7`, `active_gateway_id = dab3dc73-dc7f-404e-9204-20efa3298ab5` (`8ITCAFETAB`), `last_replica_seq = 63` (`max_seq = 63`), `openConflicts = 0`, `pendingCmds = 0`, `failover_lease_enabled = true`, `failover_lease_seconds = 420` (still 420s pending controlled 20s maintenance-window transition).

## Production Readiness Verdict: **CONDITIONAL PASS**
Core Cloud Mode billing, GST accounting, inventory/SOP deductions, supplier payables, P&L, WebSocket real-time updates, combined billing, and manual Cloud <-> Local switching are functional and backed by passing CI (`53259035619`) and local unit suites (`165/165` backend, `176/176` frontend). **Three conditional items remain before unconditional handover:**
1. **P1 — Production Lease Still at 420s**: `outlet_hybrid_configs.failover_lease_seconds` is `420` (7 min). Automatic WAN-outage takeover will take ~7 minutes until transitioned to `20s` (Migration `067` is already applied).
2. **P1 — Physical WAN-Outage & Recovery Acceptance Not Yet Executed**: Manual online switching (`generation 3 -> 7`) and replica catch-up (`63/63`) succeeded, but physical router WAN disconnect, 20–26s automatic takeover, offline waiter/cashier/printing, and post-outage reconciliation remain `NOT TESTED` on hardware.
3. **P2 — Legacy Node Gateway & Minor Dead Code Hygiene**: Superseded Node local-gateway files (`backend/src/gateway/`), `GatewayServerPrototype.kt`, `AuditLogAdmin.jsx`, `BackupRecoveryAdmin.jsx`, and duplicated `report-calculations.js` should be cleaned up in a controlled post-approval pass.

## Recommended Priorities
1. Transition production `failover_lease_seconds` from `420` to `20` under approved Policy A (Restaurant Continuity Priority) and execute Phase 4–5 physical WAN outage & recovery tests.
2. Execute approved Category A/B dead-code cleanup on `audit/production-handover-readiness`.
3. Complete client credential transfer & hardware/staff handover using `PRODUCTION_HANDOVER_CHECKLIST.md`.
