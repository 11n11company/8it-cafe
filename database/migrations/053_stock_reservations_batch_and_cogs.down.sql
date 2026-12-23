-- Rollback Migration 053: Stock Reservations, Batch Production, Shortage Policies & COGS Snapshots

BEGIN;

ALTER TABLE stock_movement_ledger
  DROP CONSTRAINT IF EXISTS stock_movement_ledger_movement_type_check;

ALTER TABLE stock_movement_ledger
  ADD CONSTRAINT stock_movement_ledger_movement_type_check CHECK (
    movement_type IN (
      'OPENING_STOCK', 'PURCHASE_RECEIPT', 'SALE', 'WASTAGE',
      'ADJUSTMENT_IN', 'ADJUSTMENT_OUT', 'STOCK_COUNT',
      'TRANSFER_IN', 'TRANSFER_OUT', 'RETURN_RESTOCK'
    )
  );

DROP INDEX IF EXISTS idx_cogs_invoice;
DROP TABLE IF EXISTS invoice_item_cogs_snapshots;

DROP INDEX IF EXISTS idx_batch_prod_company;
DROP TABLE IF EXISTS batch_productions;

DROP INDEX IF EXISTS idx_stock_res_session;
DROP INDEX IF EXISTS idx_stock_res_company_status;
DROP TABLE IF EXISTS stock_reservations;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'parcel_order_items') THEN
    ALTER TABLE parcel_order_items
      DROP COLUMN IF EXISTS modifier_ids,
      DROP COLUMN IF EXISTS variant_name,
      DROP COLUMN IF EXISTS recipe_version,
      DROP COLUMN IF EXISTS recipe_id;
  END IF;
END;
$$;

ALTER TABLE table_order_items
  DROP COLUMN IF EXISTS modifier_ids,
  DROP COLUMN IF EXISTS variant_name,
  DROP COLUMN IF EXISTS recipe_version,
  DROP COLUMN IF EXISTS recipe_id;

ALTER TABLE stock_locations
  DROP COLUMN IF EXISTS stock_shortage_policy;

ALTER TABLE companies
  DROP COLUMN IF EXISTS stock_shortage_policy;

COMMIT;
