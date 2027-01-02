# 8it Cafe Cloud POS — Client & Technical Handover Guide

## 1. Admin Operations
- **Login**: Open `https://8it-cafe-frontend.vercel.app/login` and sign in with Admin credentials.
- **Products & Categories**: Admin -> *Products & Categories* (configure item codes, GST-inclusive/exclusive pricing, kitchen eligibility).
- **Inventory & SOPs**: Admin -> *Inventory* (set ingredients, units/conversions, recipes/SOPs, purchases, and daily physical stock counts).
- **Suppliers & Expenses**: Admin -> *Suppliers & Payables* and *Expenses* (record paid/credit expenses and FIFO supplier settlements).
- **Reports & P&L**: Admin -> *Reports* (Sales, Cashier-wise, GST, COGS, Operating Expenses, and P&L).
- **Staff**: Admin -> *Users & Roles* (manage Admin, Store Manager, Cashier, Waiter accounts and 4-digit offline PINs).

## 2. Cashier Operations
- **POS Billing**: Select products -> Send Kitchen KOT (for parcel kitchen items) -> Proceed to Payment (Cash/UPI/Card/Split) -> Receipt auto-prints.
- **Tables & Combined Bills**: Open occupied tables or merge/combine multiple billing groups -> settle consolidated bill -> receipt auto-prints.
- **Stock, Expenses & Supplier Dues**: Use *Stock Management* and *Expenses* tabs; tap profile menu -> *Logout* (never clears local gateway data).
- **Reprints & Failed Prints**: Use *Invoice History* to reprint receipts or the top failed-print banner to retry.

## 3. Waiter Operations
- **Tables & Billing Groups**: Tap a table -> choose group (e.g., `Table 1A`) -> add items -> *Send KOT* -> *Request Bill* when ready.
- **Customer QR & Service Calls**: Respond to incoming QR order requests (Approve/Revise/Reject) and *Call Waiter* alerts.

## 4. Internet Outage & Recovery Procedure
1. **Recognize Mode**: Check the top status pill (`Online`, `Internet Disconnected`, `Switching to Local`, `Local Mode`, `Synchronizing`, `Recovery Required`).
2. **Automatic / Manual Local Mode**: During an outage under Policy A, the tablet switches to `Local Mode` automatically after the safety lease countdown (or tap **Switch to Local Mode** in Gateway Settings / status pill).
3. **Waiter LAN Access**: Connect waiter phones to the restaurant Wi-Fi and open the tablet's local gateway URL (`https://<tablet-lan-ip>:8444` or scan the QR in Gateway Settings).
4. **Recovery**: When internet returns, the tablet automatically syncs pending transactions and returns to `Online` (`CLOUD_PRIMARY`). If `Recovery Required` appears, contact support before clearing any data.

## 5. Hardware & Technical Handover
- **Tablet & Printers**: Keep the Android cashier tablet plugged in with `GatewayForegroundService` & `PrintQueueForegroundService` running; Kitchen (`192.168.1.8:9100`) and Cashier (`192.168.1.11:9100`) printers use static LAN IPs.
- **Upgrades**: Always install new APKs **in-place** (never uninstall/clear data) to preserve SQLite & gateway credentials.
- **Credential Transfer**: Transfer Railway, Vercel, GitHub, and Android signing keystore via an encrypted password vault (never commit secrets to git).
