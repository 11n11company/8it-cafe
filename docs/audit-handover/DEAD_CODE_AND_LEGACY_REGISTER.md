# 3. Dead Code & Legacy Register

Classification key: **A** Safe to remove | **B** Duplicate logic to consolidate | **C** Legacy compatibility to retain temporarily | **D** Requires runtime verification | **E** Required offline/recovery | **F** Historical migration/audit artifact.

| ID | File Path | Lines | Purpose | Evidence Unused / Obsolete | Replacement | Risk | Class | Recommended Action |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| DC-01 | `android-print-agent/.../gateway/GatewayServerPrototype.kt` | 1–120 | Early Ktor prototype | Zero production references; only `GatewayFeasibilityPrototypeTest.kt` | `GatewayKtorServer.kt` | Low | **A** | Remove prototype + prototype test after approval |
| DC-02 | `frontend/src/components/admin/AuditLogAdmin.jsx` | 1–end | Standalone audit log screen | Zero imports in `App.jsx` or `AdminDashboard.jsx` | Inline audit view or mount if needed | Low | **A** | Confirm if needed in Admin; else remove |
| DC-03 | `frontend/src/components/admin/BackupRecoveryAdmin.jsx` | 1–end | Old backup UI | Zero imports in `App.jsx` or `AdminDashboard.jsx` | `GatewaySettingsActivity` + `/api/v1/backups` | Low | **A** | Remove after approval |
| DC-04 | `backend/src/gateway/local-gateway.server.js` | 1–270 | Superseded Node local gateway | Only imported by `hybrid-pos-phase3/4/5/6.integration.test.js` | `GatewayKtorServer.kt` | Med | **C** | Retain until phase 3–6 tests are migrated/retired |
| DC-05 | `backend/src/gateway/sync-worker.js` | 1–275 | Superseded Node sync worker | Only imported by `local-gateway.server.js` & phase 3/5/6 tests | `AndroidSyncWorker.kt` | Med | **C** | Retain with `local-gateway.server.js` |
| DC-06 | `backend/src/services/report-calculations.js` | 1–end | Extracted report math helper | Only imported by `report-calculations.unit.test.js`; `reports.service.js` has own SQL | `reports.service.js` | Low | **B** | Consolidate or remove after approval |
| DC-07 | `android-print-agent/.../service/BootReceiver.kt` | 1–40 | Auto-start gateway on tablet boot | Manifest-registered (`RECEIVE_BOOT_COMPLETED`), no Kotlin call sites | N/A | High | **E** | **Keep** (essential boot recovery) |
| DC-08 | `database/migrations/001..067` | All | Schema history | Historical applied migrations | N/A | High | **F** | **Preserve** all migrations |
