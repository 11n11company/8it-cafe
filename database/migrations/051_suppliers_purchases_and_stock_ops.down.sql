-- Rollback Migration 051: Suppliers, Stock Purchases & Receipts, Outlet Tracking, Approval Workflows

BEGIN;

ALTER TABLE stock_movement_ledger
  DROP COLUMN IF EXISTS cost_missing,
  DROP COLUMN IF EXISTS batch_number,
  DROP COLUMN IF EXISTS expiry_date,
  DROP COLUMN IF EXISTS effective_date;

ALTER TABLE stock_adjustments
  DROP COLUMN IF EXISTS responsible_user_id,
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approval_status;

ALTER TABLE stock_count_lines
  DROP COLUMN IF EXISTS input_counted_quantity,
  DROP COLUMN IF EXISTS input_uom_id,
  DROP COLUMN IF EXISTS reason;

ALTER TABLE stock_count_sessions
  DROP COLUMN IF EXISTS approved_at,
  DROP COLUMN IF EXISTS approved_by,
  DROP COLUMN IF EXISTS approval_status,
  DROP COLUMN IF EXISTS count_type;

DROP INDEX IF EXISTS idx_supplier_payments_company;
DROP TABLE IF EXISTS supplier_payments;

DROP INDEX IF EXISTS idx_stock_purchase_items_item;
DROP INDEX IF EXISTS idx_stock_purchase_items_purchase;
DROP TABLE IF EXISTS stock_purchase_items;

DROP INDEX IF EXISTS idx_stock_purchases_supplier;
DROP INDEX IF EXISTS idx_stock_purchases_company;
DROP INDEX IF EXISTS uq_stock_purchase_supplier_invoice;
DROP TABLE IF EXISTS stock_purchases;

DROP INDEX IF EXISTS idx_supplier_ingredients_item;
DROP TABLE IF EXISTS supplier_ingredients;

DROP INDEX IF EXISTS idx_suppliers_company;
DROP TABLE IF EXISTS suppliers;

ALTER TABLE stock_locations
  DROP COLUMN IF EXISTS inventory_tracking_enabled;

COMMIT;
