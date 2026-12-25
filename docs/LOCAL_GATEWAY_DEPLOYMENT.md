# 8it Cafe Local POS Gateway — Deployment, Operations & Physical Acceptance Guide

## 1. Minimum Hardware & Network Requirements
- **CPU:** 2+ cores / 4 threads (Intel N100 / Core i3+)
- **RAM:** 8 GB (Windows 10/11 + PostgreSQL + Node.js)
- **Storage:** 128 GB SSD + UPS (15+ min runtime)
- **Router:** DHCP reservation for gateway (e.g. `192.168.1.50`), client-to-client LAN enabled (AP isolation disabled), split-DNS pointing `gw-pilot.8itcafe.in` to `192.168.1.50` with ACME DNS-01 TLS certificate.

## 2. Installation, Upgrade, Backup & Restore
- **Install (Windows):** `powershell -ExecutionPolicy Bypass -File scripts/gateway-install.ps1 -Mode install`
- **Upgrade (blocks while open sessions or pending outbox exist):** `powershell -ExecutionPolicy Bypass -File scripts/gateway-install.ps1 -Mode upgrade`
- **Linux Service:** Copy `scripts/8it-cafe-gateway.service` to `/etc/systemd/system/`, `systemctl enable --now 8it-cafe-gateway`.
- **Runtime `.env.gateway` Template:**
  - `NODE_ENV=production`, `RUNTIME_MODE=LOCAL_GATEWAY`, `DB_HOST=localhost`, `DB_PORT=5432`, `DB_NAME=cafe_local_gateway`, `DB_USER=cafe_admin`, `DB_PASSWORD=<secret>`, `CLOUD_BASE_URL=https://8it-cafe-production.up.railway.app`, `ENABLE_REALTIME_WS=true`, `ALLOW_PERMANENT_INVOICE_DELETE=false`.
- **Backup:** `powershell -ExecutionPolicy Bypass -File scripts/gateway-backup.ps1` (outputs `.dump`, `expense-attachments.zip`, and `backup.sha256` outside the repo).
- **Restore:** `powershell -ExecutionPolicy Bypass -File scripts/gateway-restore.ps1 -BackupDir <dir>` (verifies SHA-256; decommission old gateway host before starting sync worker).

## 3. Enrollment, Offline Login & Android Print Agent Setup
1. Admin generates an enrollment token in Cloud Admin -> Hybrid Sync (only when `ENABLE_HYBRID_ACTIVATION=true` on the pilot server).
2. Local gateway calls `POST /api/v1/sync/enroll`, downloads provisioning snapshot (`GET /api/v1/sync/provision`), and Admin activates `HYBRID_ACTIVE`.
3. Staff sign in offline via `POST /api/v1/auth/offline-login` using Admin-issued scoped PINs (`max_offline_hours <= 24`, non-renewable offline).
4. **Android Print Agent:** No APK update is required when using split-DNS + ACME DNS-01 TLS (`https://gw-pilot.8itcafe.in`), because Android's `network_security_config.xml` trusts `<certificates src="system" />` and disables cleartext HTTP. Set the gateway URL in the Print Agent app and verify `ONLINE` heartbeat + printer IP/port (`9100`).

## 4. Physical Acceptance Checklist (Before Activating Pilot)
1. Router WAN disconnected (LAN Wi-Fi up), Android Print Agent connected over HTTPS + WSS.
2. Print normal KOT, additional KOT, cancellation KOT, parcel KOT, transfer notice, merged-table KOT, normal receipt, consolidated receipt, and reprint.
3. Complete 18-step Waiter + Cashier offline workflow + gateway restart mid-outage.
4. Reconnect WAN and confirm automatic outbox + attachment sync with zero duplicate prints and exact cloud/local DB reconciliation.
