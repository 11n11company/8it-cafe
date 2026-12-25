# 8it Cafe Local POS Gateway — Installation & Operations Guide

## 1. Windows Installation (Existing Billing PC / Mini PC)
1. Ensure **Node.js 20+** and **PostgreSQL 16/18** are installed locally (with `node`, `npm`, `psql`, `pg_dump` on `PATH`).
2. Run PowerShell as Administrator:
   ```powershell
   .\deployment\local-gateway\install-windows-gateway.ps1 -Action install -GatewayPort 5050 -DbName cafe_local_gateway
   ```
3. Configure `DB_PASSWORD` in `.env.gateway`.
4. Verify readiness at `http://<GATEWAY_LAN_IP>:5050/gateway/status` and `/api/v1/health`.

## 2. Lifecycle Management (Upgrade, Restart, Repair, Uninstall)
- **Upgrade:** `.\install-windows-gateway.ps1 -Action upgrade` (pulls migrations & rebuilds frontend, restarts service).
- **Restart:** `.\install-windows-gateway.ps1 -Action restart`
- **Repair:** `.\install-windows-gateway.ps1 -Action repair`
- **Uninstall:** `.\install-windows-gateway.ps1 -Action uninstall` (removes scheduled task & firewall rule; **never deletes PostgreSQL financial data**).

## 3. Linux / Mini PC Support
Use `deployment/local-gateway/8it-cafe-gateway.service` with `systemd` (`systemctl enable --now 8it-cafe-gateway`) and `.env.gateway` (`RUNTIME_MODE=LOCAL_GATEWAY`).

## 4. Network, Static DHCP & Trusted HTTPS/WSS
- Reserve a static DHCP IP for the Gateway PC and all ESC/POS printers on the café router.
- Keep PostgreSQL (`5432`) bound to `127.0.0.1` only; never expose port `5432` to guest or waiter Wi-Fi.
- For TLS (`https://` & `wss://`), place Caddy/Nginx in front of port `5050` with an outlet-scoped Private CA certificate installed on Cashier/Waiter devices (never bypass certificate validation).

## 5. Backup & Emergency Recovery
- Run `.\backup-local-gateway.ps1` daily (generates `.sql` + `.sha256`).
- Verify backups with `.\restore-local-gateway.ps1 -BackupFile <path>`.
- If gateway hardware fails permanently: enroll a replacement gateway via Admin (`replaceExisting: true`), which increments `authority_generation` and fences out the old hardware.
