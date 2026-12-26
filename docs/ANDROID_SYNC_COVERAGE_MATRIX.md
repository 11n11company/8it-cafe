# Android Hybrid Gateway — Cloud Synchronization Operation Coverage Matrix

| Local Android Operation | Kotlin Engine | Outbox `operation_type` | Cloud Receiver (`hybrid-sync.service.js`) | Preserved Fields & Guarantees |
|---|---|---|---|---|
| Counter / Dine-in / Parcel / Consolidated Checkout | `AndroidBillingEngine` | `INVOICE_BUNDLE_SYNC` | `SYNC_OPERATION_HANDLERS.INVOICE_BUNDLE_SYNC` | Exact invoice UUID, `INV-<SERIES>-<YYYYMMDD>-<SEQ>`, GST, payments, `cogsSnapshots`, `stockMovements`, `consolidated_invoice_sessions` |
| Partial Payment | `AndroidBillingEngine` | `INVOICE_BUNDLE_SYNC` | `SYNC_OPERATION_HANDLERS.INVOICE_BUNDLE_SYNC` | Payment UUID, `PARTIAL`→`PAID` status |
| Invoice Refund & Credit Note | `AndroidBillingEngine` | `REFUND_SYNC` | `SYNC_OPERATION_HANDLERS.REFUND_SYNC` | `refund_vouchers`, `refund_allocations`, `gst_credit_notes` |
| Cashier Shift Open / Close | `AndroidBillingEngine` | `CASHIER_SHIFT_SYNC` | `SYNC_OPERATION_HANDLERS.CASHIER_SHIFT_SYNC` | `opening_float`, `expected_cash`, `actual_cash`, `variance` |
| Open Table Session | `AndroidTableAndKotEngine` | `TABLE_SESSION_SYNC` | `SYNC_OPERATION_HANDLERS.TABLE_SESSION_SYNC` | Session UUID, `billingGroup` lookup, `customer_name` |
| Send Initial / Incremental KOT | `AndroidTableAndKotEngine` | `KOT_SYNC` | `SYNC_OPERATION_HANDLERS.KOT_SYNC` | `kots`, `kot_items` (never duplicated on sync) |
| Merge Tables / Transfer Table | `AndroidTableAndKotEngine` | `TABLE_OP_SYNC` | `SYNC_OPERATION_HANDLERS.TABLE_OP_SYNC` | `table_operation_history`, `table_dining_groups`, `table_dining_group_members` (`TRANSFER_TABLE` = `noPrep`, no duplicate prep KOT) |
| Opening Stock / Wastage / Adjustments | `AndroidInventoryEngine` | `STOCK_MOVEMENT_SYNC` | `SYNC_OPERATION_HANDLERS.STOCK_MOVEMENT_SYNC` | Idempotent `ON CONFLICT (id) DO NOTHING`, zero double-deduction |
| Supplier Purchase & Payment | `AndroidSupplierAndExpenseEngine` | `SUPPLIER_PURCHASE_SYNC` | `SYNC_OPERATION_HANDLERS.SUPPLIER_PURCHASE_SYNC` | `stock_purchases`, `stock_purchase_items`, `supplier_payments`, `cash_drawer_movements` |
| Expense Create / Approve / Pay | `AndroidSupplierAndExpenseEngine` | `EXPENSE_BUNDLE_SYNC` | `SYNC_OPERATION_HANDLERS.EXPENSE_BUNDLE_SYNC` | `expenses`, `expense_payments`, `cash_drawer_movements` |
| Private Receipt Attachment | `AndroidSupplierAndExpenseEngine` | `expense_attachment_sync_queue` | `POST /api/v1/sync/attachments` | SHA-256 checksum verified |
