# PostgreSQL (Migrations 001–060) to Android SQLite (WAL) Schema Mapping

| PostgreSQL Construct | Android SQLite Equivalent | Notes |
|---|---|---|
| `UUID` (`gen_random_uuid()`) | `TEXT PRIMARY KEY` (RFC-4122 v4 UUID) | Generated in Kotlin via `UUID.randomUUID().toString()` |
| `NUMERIC(14,2)` / `NUMERIC(14,4)` | `INTEGER` (paise / 10^-4 micro-units) + `TEXT` decimal snapshot | Authoritative arithmetic uses `BigDecimal` / `Long` minor units; never `REAL`/`Double` |
| `TIMESTAMPTZ` (`clock_timestamp()`) | `TEXT` (ISO-8601 UTC) or `INTEGER` (epoch ms) | Generated deterministically at transaction start |
| `JSONB` | `TEXT` (validated JSON) | Parsed via `org.json.JSONObject` / `JSONArray` |
| `BOOLEAN` | `INTEGER` (`0` / `1`) | Explicit `!= 0` mapping |
| `pg_advisory_xact_lock` + `FOR UPDATE` | Kotlin `Mutex` + SQLite `BEGIN IMMEDIATE` | Single-writer serialized write transactions in `WAL` mode (`synchronous=FULL`, `foreign_keys=ON`) |
| `SKIP LOCKED` print queue | `Mutex` + `UPDATE ... WHERE status='PENDING'` inside `BEGIN IMMEDIATE` | Atomic 1:1 job claiming across local print dispatcher |
| `sync_outbox` (`BIGSERIAL`) | `INTEGER PRIMARY KEY AUTOINCREMENT` (`operation_seq`) | Strictly monotonic gap-free sequence per gateway |
| `fn_audit_logs_immutable` / finalized invoice protection | SQLite `BEFORE UPDATE` / `BEFORE DELETE` triggers + service guards | Prevents mutation of committed financial records |

## Domain Tables Mapped
1. **Gateway & Auth:** `gateway_state`, `staff_offline_auth`
2. **Catalog & Tax:** `brands`, `categories`, `tax_rates`, `products`
3. **Tables & Dining:** `restaurant_tables`, `table_billing_groups`, `table_sessions`, `table_session_items`, `table_dining_groups`, `table_dining_group_members`, `combined_bill_requests`, `table_operation_history`
4. **KOT & Printing:** `kots`, `kot_items`, `printers`, `print_jobs`
5. **Billing & Shifts:** `gateway_invoice_sequences`, `invoices`, `invoice_items`, `payments`, `refund_vouchers`, `refund_allocations`, `gst_credit_notes`, `cashier_shifts`, `cash_drawer_movements`
6. **Inventory & COGS:** `inventory_items`, `stock_locations`, `stock_balances`, `stock_reservations`, `product_recipes`, `recipe_components`, `stock_movement_ledger`, `invoice_item_cogs_snapshots`, `suppliers`, `stock_purchases`, `stock_purchase_items`, `supplier_payments`
7. **Expenses & Sync:** `expense_categories`, `expenses`, `expense_payments`, `expense_attachment_sync_queue`, `sync_outbox`, `sync_checkpoints`, `idempotency_keys`
