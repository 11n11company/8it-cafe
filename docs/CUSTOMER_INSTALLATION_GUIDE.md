# 8it Cafe — Android-Only Hybrid Offline POS Installation & Operations Guide

No PC, Mini PC, Docker, or external local database server is required.

---

## 1. New Restaurant Installation (Android Tablet + Wi-Fi Router + LAN Printers)

1. **Install APK:** Install `8it-print-agent` (`com.eightitcafe.printagent`) on the Android cashier tablet.
2. **Router Setup (One-Time):**
   - Connect the cashier tablet and thermal printers to the same restaurant Wi-Fi / LAN router.
   - Reserve a static DHCP IP for the Android cashier tablet (e.g., `192.168.1.50`) and each LAN printer (e.g., Kitchen `192.168.1.150:9100`, Cashier `192.168.1.151:9100`).
3. **Provision Gateway:**
   - Open the app → **Hybrid Gateway** → **Provisioning Wizard**.
   - Enter the Cloud Backend URL, Admin username, and Admin password.
   - Tap **Enroll & Download Initial Snapshot**. Wait for SHA-256 verification and SQLite initialization to complete.
4. **Configure Printers:**
   - Return to main screen → enter Kitchen & Cashier Printer IPs/Ports → **Save Settings** → run **Test Kitchen Print** and **Test Cashier Print**.
5. **Start Local Server & Open POS:**
   - In **Hybrid Gateway**, tap **Start Local Server** → **Open POS Terminal** and sign in with your staff PIN.
6. **Connect Waiter Smartphones:**
   - Ensure waiter phones are on the same restaurant Wi-Fi.
   - Scan the **Waiter Connection QR Code** on the cashier tablet's Hybrid Gateway screen and sign in with each waiter's staff PIN.
   - *Optional HTTPS/WSS:* Download the gateway's per-device certificate once if using browser secure-context features over LAN (`https://<tablet-ip>:8444`).

---

## 2. Existing Cloud Print Agent Customers (Safe Upgrade)

- Installing the updated APK preserves all existing server URLs, agent credentials, and printer IPs.
- **Default mode remains `CLOUD_PRINT_AGENT`**. No restaurant is switched to Hybrid Gateway Mode automatically.
- Mode switching is blocked if there are unresolved print jobs or pending outbox records.

---

## 3. Operational Recovery Procedures

- **Internet / Railway Outage:** Continue billing, KOTs, table merges/transfers, expenses, and receipts normally. Status displays `Offline — billing available`. Synchronization resumes automatically with exponential backoff when internet returns.
- **Printer IP Change:** Update the IP in the main screen, save, and run a diagnostic test print. Failed jobs remain safely queued; `UNCERTAIN` jobs require manual verification and **Manual Reprint** (never auto-reprinted).
- **Router Replacement:** Connect the tablet and printers to the new router, reserve static DHCP IPs, and scan the updated Waiter QR code on the Hybrid Gateway dashboard.
- **Backup & Tablet Replacement:**
  1. Periodically tap **Create Encrypted SQLite Backup** (uses AES-256-GCM; use the admin recovery passphrase for cross-device portability) and store the `.enc` + `.manifest.json` externally.
  2. On a replacement tablet, install the APK, restore the backup (or re-provision from cloud), and register a new gateway authority generation so two tablets can never operate concurrently as the same active gateway.
  3. *Data-Loss Notice:* Any offline transaction committed **after** the last cloud sync AND **after** the last external backup cannot be recovered if the original tablet is permanently destroyed.
