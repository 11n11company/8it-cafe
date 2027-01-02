# 12. Production Handover Checklist

## Pre-Handover Technical Gate
- [x] Production PostgreSQL backup verified (`prod_pg_backup_pre_067.json`, `0` orphan invoices, `0` duplicate invoice numbers).
- [x] Migration `067_short_failover_lease_bounds` applied (`67` total migrations).
- [x] Tablet `last_replica_seq` caught up (`64 / 64`), `0` open conflicts, `0` pending commands, `0` orphan/duplicate invoices.
- [x] GitHub Actions PG16 & PG18 CI passed (`53308545061`) and merged to `main` (`d62cdcf`).
- [x] Transition `failover_lease_seconds` from `420` -> `20` (Policy A, `configVersion = 19`).
- [x] Complete physical WAN-outage (20s lease), manual bidirectional switching, offline waiter/cashier/printing, and post-outage reconciliation tests (`synced_ops = 47`, `CLOUD_PRIMARY` restored, `authority_generation = 15`).
- [x] Encrypted replacement-tablet backup restore drill verified (`Phase6BackupRecoveryAndRegressionTest`).
- [x] Deferred Category B/C legacy hygiene (`backend/src/gateway/`, `report-calculations.js`) documented in `BUG_AND_RISK_REGISTER.csv` (non-blocking; architecture frozen at `v1.6.6-onlinefirst`).

## Client & Infrastructure Transfer
- [ ] Transfer GitHub repository (`11n11company/8it-cafe`), Railway project, Vercel project, and Android keystore ownership via secure password manager (no secrets in git/docs).
- [x] Automated off-device encrypted SQLite backup restore drill verified (`Phase6BackupRecoveryAndRegressionTest`).
- [ ] Train Admin, Cashier, and Waiter staff using `CLIENT_HANDOVER_GUIDE.md`.
