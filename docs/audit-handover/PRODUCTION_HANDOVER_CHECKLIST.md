# 12. Production Handover Checklist

## Pre-Handover Technical Gate
- [x] Production PostgreSQL backup verified (`prod_pg_backup_pre_067.json`, `0` orphan invoices, `0` duplicate invoice numbers).
- [x] Migration `067_short_failover_lease_bounds` applied (`67` total migrations).
- [x] Tablet `last_replica_seq` caught up (`63 / 63`), `0` open conflicts, `0` pending commands.
- [x] GitHub Actions PG16 & PG18 CI passed (`53259035619`).
- [ ] Transition `failover_lease_seconds` from `420` -> `20` (Policy A).
- [ ] Complete physical WAN-outage (20–30s takeover), offline waiter/cashier/printing, and post-outage reconciliation tests.
- [ ] Complete approved Category A/B dead-code cleanup.

## Client & Infrastructure Transfer
- [ ] Transfer GitHub repository (`11n11company/8it-cafe`), Railway project, Vercel project, and Android keystore ownership via secure password manager (no secrets in git/docs).
- [ ] Verify automated off-device PostgreSQL & encrypted tablet SQLite backup schedule + restore drill.
- [ ] Train Admin, Cashier, and Waiter staff using `CLIENT_HANDOVER_GUIDE.md`.
