# 2. Architecture & Dependency Map

## Component Inventory
- **Frontend (`frontend/src`)**: `67` files (`App.jsx`, `3` contexts, `1` hook, `3` service modules: `api.js`, `gatewayRouter.js`, `realtime.js`, `53` React components across `admin/`, `auth/`, `cashier/`, `common/`, `layout/`, `menu/`, `pos/`, `reports/`, `tables/`, `waiter/`).
- **Backend (`backend/src`)**: `57` files (`app.js`, `server.js`, `5` config modules, `6` middleware, `21` route files, `21` service files, `1` WS hub, `2` legacy gateway files, `2` CLI scripts, `4` utils).
- **Database (`database/migrations`)**: `67` up/down migrations (`001`..`067`), `103` public PostgreSQL tables, `368` indexes.
- **Android (`android-print-agent/app/src/main/java`)**: `41` Kotlin files (`4` Activities, `2` Foreground Services, `1` BootReceiver, `14` Gateway/Engine/Sync classes, `5` Network classes, `1` CredentialVault, `5` Data/ESC-POS classes, `1` App class).
- **CI/CD & Hosting**: GitHub Actions (`hybrid-e2e.yml`: PG16 + Playwright + Android + Integration Gate, PG18 + Real Kotlin E2E), Railway (Node + PG16), Vercel (Vite static SPA).

## Authoritative Request Flows
### Cloud Mode (`authority_mode = CLOUD_PRIMARY`, online)
`Client (Vercel or Bundled WebView via cloudBaseUrl)` -> `Railway Express` -> `hybridAuthorityGuard` (verifies `CLOUD_PRIMARY` & active lease) -> `PostgreSQL` (atomic tx + `hybrid_replica_changes` + `realtime_events`) -> `WebSocket /ws` -> `Cashier / Waiter / QR / Android Print Agent`.
- `AndroidSyncWorker` pulls `replica-delta` (`last_replica_seq = 63`) into SQLite WAL warm standby.

### Local Mode (`authority_mode = LOCAL_FAILOVER`)
`Client (Tablet WebView or LAN Waiter Phone via https://<LAN-IP>:8444)` -> `Android Ktor (127.0.0.1:8080)` -> `AndroidPosSupport.requireGatewayAuthority` -> `SQLite WAL` (atomic business write + `sync_outbox` + `print_jobs`) -> `LocalGatewayPrintBridge` -> `LAN ESC/POS :9100`.
- On internet return (and `manual_local_mode = 0`), `AndroidSyncWorker` drains `sync_outbox` idempotently (`POST /api/v1/sync/push`) and restores `CLOUD_PRIMARY` (`POST /api/v1/sync/restore-cloud`).

## Authority State Machine
1. `CLOUD_PRIMARY` -> `PREPARING_LOCAL` -> `LOCAL_FAILOVER` (via 1–3s acknowledged `POST /api/v1/sync/failover-local` OR automatic lease expiry `failover_lease_seconds + 5s`).
2. `LOCAL_FAILOVER` -> `SYNCHRONIZING` -> `PREPARING_CLOUD` -> `CLOUD_PRIMARY` (when `pendingOutbox == 0 && conflicts == 0`).
3. `SYNCHRONIZING` -> `RECOVERY_REQUIRED` (on `CONFLICT` / `VALIDATION_FAILED`).
