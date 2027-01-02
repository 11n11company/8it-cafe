# 8. Performance Audit Report

## Measured Baselines
- **Frontend Production Build (`vite build`)**: `1.67s` (`1856` modules). Largest lazy chunk `reportPdfGenerator` (`1,114.57 kB` / `505.03 kB` gzip) and `AdminDashboard` (`870.52 kB` / `225.31 kB` gzip) are code-split and only loaded on Admin/Reports routes.
- **Backend Unit Suite**: `165 / 165` in `~10–13s`.
- **Frontend Unit & Routing Suite**: `176 / 176` in `~4.5–5.0s`.
- **WebSocket-First Architecture**: `RealtimeContext` & `AndroidSyncWorker` suppress continuous business-data polling when WebSocket is healthy; `GatewayForegroundService` uses `5–15s` quarter-lease keepalive when `failoverLeaseEnabled = true`.
- **Database Indexing**: `368` PostgreSQL indexes across `103` tables (including Migration `064_performance_indexes`).

## Improvement Opportunities (P2/P3)
1. **Bundle Chunking**: `AdminDashboard` (`870 kB`) and `reportPdfGenerator` (`1.11 MB`) trigger Vite's `>500 kB` chunk warning; lazy-loading `AdminDashboard` sub-tabs (`ReportsScreen`, `InventoryAdmin`) would further speed up Admin initial load.
2. **Legacy `print_jobs` Retention**: Production currently holds `84` historical `FAILED` and `236` `COMPLETED` print jobs; periodic archiving (>30 days) keeps `print_jobs` lean.
3. **Sync Worker Backoff**: Already adaptive (`5s–15s` connected keepalive, `60s–300s` offline/error backoff, `1–4s` bounded countdown during lease expiry).
