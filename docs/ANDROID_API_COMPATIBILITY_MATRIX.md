# Android Hybrid Gateway — Frontend API Compatibility Matrix

| Node.js Cloud Endpoint | Android Ktor Endpoint | Methods | Permission | SQLite Tx Scope | Sync Outbox Op | Status |
|---|---|---|---|---|---|---|
| `/api/v1/health` | `/api/v1/health` | `GET` | Public | Read-only | — | Implemented & Tested |
| `/api/v1/auth/offline-login` | `/api/v1/auth/offline-login` | `POST` | Staff PIN | Read `staff_offline_auth` | — | Implemented & Tested |
| `/api/v1/gateway/diagnostics` | `/api/v1/gateway/diagnostics` | `GET` | `ADMIN`, `STORE_MANAGER` | Read `sync_outbox`, `invoices` | — | Implemented & Tested |
| `/api/v1/billing/invoices` | `/api/v1/billing/invoices` | `GET`, `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `invoices`, `invoice_items`, `payments`, `stock_balances`, `cogs` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/billing/invoices/:id/payments` | `/api/v1/billing/invoices/:id/payments` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `payments`, `invoices` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/billing/invoices/:id/refund` | `/api/v1/billing/invoices/:id/refund` | `POST` | `ADMIN`, `STORE_MANAGER` | `refund_vouchers`, `refund_allocations`, `gst_credit_notes` | `REFUND_SYNC` | Implemented & Tested |
| `/api/v1/billing/shifts/open` | `/api/v1/billing/shifts/open` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `cashier_shifts` | `CASHIER_SHIFT_SYNC` | Implemented & Tested |
| `/api/v1/billing/shifts/close` | `/api/v1/billing/shifts/close` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `cashier_shifts`, `cash_drawer_movements` | `CASHIER_SHIFT_SYNC` | Implemented & Tested |
| `/api/v1/tables` | `/api/v1/tables` | `GET` | Staff | Read `restaurant_tables`, `table_sessions` | — | Implemented & Tested |
| `/api/v1/tables/:id/open` | `/api/v1/tables/:id/open` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_sessions` | `TABLE_SESSION_SYNC` | Implemented & Tested |
| `/api/v1/tables/sessions/:id/kot` | `/api/v1/tables/sessions/:id/kot` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_session_items`, `kots`, `kot_items`, `print_jobs`, `stock_reservations` | `KOT_SYNC` | Implemented & Tested |
| `/api/v1/tables/merge` | `/api/v1/tables/merge` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_dining_groups`, `table_dining_group_members`, `table_operation_history` | `TABLE_OP_SYNC` | Implemented & Tested |
| `/api/v1/tables/sessions/:id/transfer` | `/api/v1/tables/sessions/:id/transfer` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_sessions`, `table_operation_history`, `print_jobs` | `TABLE_OP_SYNC` | Implemented & Tested |
| `/api/v1/tables/combined-checkout` | `/api/v1/tables/combined-checkout` | `POST` | `CASHIER`, `ADMIN`, `STORE_MANAGER` | `invoices`, `consolidated_invoice_sessions`, `table_sessions` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/inventory/movements` | `/api/v1/inventory/movements` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `stock_balances`, `stock_movement_ledger` | `STOCK_MOVEMENT_SYNC` | Implemented & Tested |
| `/api/v1/inventory/alerts/low-stock` | `/api/v1/inventory/alerts/low-stock` | `GET` | Staff | Read `inventory_items`, `stock_balances` | — | Implemented & Tested |
| `/api/v1/inventory/purchases` | `/api/v1/inventory/purchases` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `stock_purchases`, `stock_purchase_items`, `stock_balances` | `SUPPLIER_PURCHASE_SYNC` | Implemented & Tested |
| `/api/v1/inventory/suppliers/:id/payments` | `/api/v1/inventory/suppliers/:id/payments` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `supplier_payments`, `cash_drawer_movements`, `stock_purchases` | `SUPPLIER_PURCHASE_SYNC` | Implemented & Tested |
| `/api/v1/expenses` | `/api/v1/expenses` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `expenses`, `expense_payments`, `cash_drawer_movements` | `EXPENSE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/expenses/:id/review` | `/api/v1/expenses/:id/review` | `POST` | `ADMIN`, `STORE_MANAGER` | `expenses` | `EXPENSE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/reports/profitability` | `/api/v1/reports/profitability` | `GET` | `ADMIN`, `STORE_MANAGER` | Read `invoices`, `refund_vouchers`, `invoice_item_cogs_snapshots`, `expenses` | — | Implemented & Tested |
| `/api/v1/public/menu/*` | `/api/v1/public/menu/*` | `GET`, `POST` | Public | — | — | Explicit `501 NOT_SUPPORTED_OFFLINE` (Waiter assistance directed) |
