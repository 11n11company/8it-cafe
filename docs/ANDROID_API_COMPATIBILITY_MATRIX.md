# Android Hybrid Gateway — Frontend API Compatibility Matrix

| Node.js Cloud Endpoint | Android Ktor Endpoint | Methods | Permission | SQLite Tx Scope | Sync Outbox Op | Status |
|---|---|---|---|---|---|---|
| `/api/v1/health`, `/ready` | `/api/v1/health`, `/api/v1/ready` | `GET` | Public | Read-only | — | Implemented & Tested |
| `/gateway-runtime.js`, `/sw.js` | `/gateway-runtime.js`, `/sw.js` | `GET` | Public | Injects same-origin runtime; self-unregisters stale SW | — | Implemented & Tested |
| `/api/v1/auth/login`, `/offline-login` | `/api/v1/auth/login`, `/offline-login` | `POST` | Staff PIN | Read `staff_offline_auth` | — | Implemented & Tested |
| `/api/v1/auth/me`, `/logout`, `/switch-cashier` | `/api/v1/auth/me`, `/logout`, `/switch-cashier` | `GET`, `POST` | Staff JWT | Read `staff_offline_auth` | — | Implemented |
| `/api/v1/realtime/ticket`, `/events` | `/api/v1/realtime/ticket`, `/events` | `POST`, `GET` | Staff JWT | In-memory monotonic `seq` replay + WS `/ws` | — | Implemented & Tested |
| `/api/v1/gateway/diagnostics` | `/api/v1/gateway/diagnostics` | `GET` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | Read `sync_outbox`, `invoices`, `print_jobs` | — | Implemented & Tested |
| `/api/v1/company`, `/brands`, `/categories`, `/products`, `/tax-rates` | Same | `GET` | Staff JWT | Read catalog master tables | — | Implemented |
| `/api/v1/billing/calculate` | `/api/v1/billing/calculate` | `POST` | Staff JWT | Read `products`, `tax_rates` | — | Implemented |
| `/api/v1/billing/invoices` | `/api/v1/billing/invoices` | `GET`, `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `invoices`, `invoice_items`, `payments`, `print_jobs`, `stock_balances`, `cogs` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/billing/invoices/:id` | `/api/v1/billing/invoices/:id` | `GET` | Staff JWT | Read `invoices`, `invoice_items`, `payments`, `refund_vouchers` | — | Implemented |
| `/api/v1/billing/invoices/:id/payments` | `/api/v1/billing/invoices/:id/payments` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `payments`, `invoices` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/billing/invoices/:id/refund` | `/api/v1/billing/invoices/:id/refund` | `POST` | `ADMIN`, `STORE_MANAGER` | `refund_vouchers`, `refund_allocations`, `gst_credit_notes` | `REFUND_SYNC` | Implemented & Tested |
| `/api/v1/billing/invoices/:id/print-receipt` | `/api/v1/billing/invoices/:id/print-receipt` | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `print_jobs`, `audit_logs` | — | Implemented |
| `/api/v1/billing/cashier/summary`, `/reconciliations` | Same | `GET` | Staff JWT | Read `cashier_shifts`, `invoices` | — | Implemented |
| `/api/v1/billing/cashier/shift/open`, `/close` (and `/billing/shifts/*`) | Same | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `cashier_shifts`, `cash_drawer_movements` | `CASHIER_SHIFT_SYNC` | Implemented & Tested |
| `/api/v1/tables`, `/tables/:id` | `/api/v1/tables`, `/tables/:id` | `GET` | Staff JWT | Read `restaurant_tables`, `table_sessions` | — | Implemented & Tested |
| `/api/v1/tables/:id/open` | `/api/v1/tables/:id/open` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_sessions` | `TABLE_SESSION_SYNC` | Implemented & Tested |
| `/api/v1/tables/sessions/:id/customer-name`, `/items`, `/request-bill`, `/release` | Same | `PATCH`, `POST`, `DELETE` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_sessions`, `table_session_items`, `print_jobs` | `TABLE_SESSION_SYNC` | Implemented |
| `/api/v1/tables/sessions/:id/send-kot` (and `/kot`) | Same | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_session_items`, `kots`, `kot_items`, `print_jobs`, `stock_reservations` | `KOT_SYNC` | Implemented & Tested |
| `/api/v1/tables/merge`, `/unmerge` | `/api/v1/tables/merge`, `/unmerge` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_dining_groups`, `table_dining_group_members`, `table_operation_history` | `TABLE_OP_SYNC` | Implemented & Tested |
| `/api/v1/tables/sessions/:id/transfer` | `/api/v1/tables/sessions/:id/transfer` | `POST` | `WAITER`, `CASHIER`, `ADMIN`, `STORE_MANAGER` | `table_sessions`, `table_operation_history`, `print_jobs` (`TABLE TRANSFER - NO PREP`) | `TABLE_OP_SYNC` | Implemented & Tested |
| `/api/v1/tables/combined-checkout` | `/api/v1/tables/combined-checkout` | `POST` | `CASHIER`, `ADMIN`, `STORE_MANAGER` | `invoices`, `consolidated_invoice_sessions`, `table_sessions`, `print_jobs` | `INVOICE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/kot`, `/parcel-orders` | `/api/v1/kot`, `/parcel-orders` | `GET` | Staff JWT | Read `kots`, `invoices` | — | Implemented |
| `/api/v1/inventory/items`, `/alerts/low-stock`, `/suppliers` | Same | `GET` | Staff JWT | Read `inventory_items`, `stock_balances`, `suppliers` | — | Implemented & Tested |
| `/api/v1/inventory/movements`, `/purchases` | Same | `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `stock_balances`, `stock_movement_ledger`, `stock_purchases` | `STOCK_MOVEMENT_SYNC`, `SUPPLIER_PURCHASE_SYNC` | Implemented & Tested |
| `/api/v1/expenses/categories`, `/expenses` | Same | `GET`, `POST` | `ADMIN`, `STORE_MANAGER`, `CASHIER` | `expenses`, `expense_payments`, `cash_drawer_movements` | `EXPENSE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/expenses/:id/review` | `/api/v1/expenses/:id/review` | `POST` | `ADMIN`, `STORE_MANAGER` | `expenses` | `EXPENSE_BUNDLE_SYNC` | Implemented & Tested |
| `/api/v1/reports/profitability` | `/api/v1/reports/profitability` | `GET` | `ADMIN`, `STORE_MANAGER` | Read `invoices`, `refund_vouchers`, `invoice_item_cogs_snapshots`, `expenses` | — | Implemented & Tested |
| `/api/v1/printers`, `/print-jobs`, `/print-jobs/:id/reprint` | Same | `GET`, `POST` | Staff JWT | `print_jobs`, `audit_logs` | — | Implemented & Tested |
| `/api/v1/public/menu/*` | `/api/v1/public/menu/*` | `GET`, `POST` | Public | — | — | Explicit `501 NOT_SUPPORTED_OFFLINE` |
