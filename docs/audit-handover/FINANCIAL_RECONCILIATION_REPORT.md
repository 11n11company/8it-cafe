# 6. Financial Reconciliation Report

## Accounting Rules Verified
1. **Tax-Inclusive Pricing**: `products.is_tax_inclusive` is respected across `billing.service.js`, `AndroidBillingEngine.kt`, `tax-decimal.js`, and thermal receipts (no extra GST or rounding added on top of menu price).
2. **COGS & Stock Purchases**: Stock purchases increase `stock_balances` and weighted average cost (`average_cost`); COGS is recognized only on sale/consumption (`invoice_item_cogs_snapshots`), preventing double-counting of procurement + COGS.
3. **Supplier Settlements**: `supplier_payments` (FIFO allocation) reduce supplier outstanding payable (`Opening + Eligible Purchases + Supplier Credit Expenses - Allocated Payments`) without creating duplicate operating expenses.
4. **Invoice & KOT Integrity**: Production PostgreSQL verified `0` orphan invoices (`company_id IS NULL`) and `0` duplicate `(company_id, invoice_number)` pairs across `123` invoices, `204` invoice items, `111` payments, and `195` KOTs.
5. **Combined Billing**: `combined_bill_requests` (`JSONB session_ids`) uses `?` and `?|` operators to settle overlapping pending requests atomically without duplicating revenue or inventory deductions.

## Verification Status
- `backend/tests/gst-calculation.unit.test.js` & `tax-decimal.unit.test.js` & `financial-retention.unit.test.js`: **PASS** (`165/165` unit suite).
- GitHub Actions Run `53259035619` Step 15 (`Phase 14 Integrated Inventory, Expenses, Credit & P&L E2E` on PG16): **PASS**.
- Physical end-to-end offline-to-online financial reconciliation on hardware: **NOT TESTED** (pending Phase 4–5 physical acceptance).
