-- Rollback Migration 050: Restaurant Inventory Foundation, Measurement Dimensions, Ingredient Conversions & Setup Tracking

BEGIN;

ALTER TABLE companies
  DROP COLUMN IF EXISTS inventory_activated_by,
  DROP COLUMN IF EXISTS inventory_activated_at,
  DROP COLUMN IF EXISTS inventory_tracking_enabled;

ALTER TABLE stock_movement_ledger
  DROP COLUMN IF EXISTS conversion_label_snapshot,
  DROP COLUMN IF EXISTS conversion_factor_snapshot,
  DROP COLUMN IF EXISTS input_uom_id,
  DROP COLUMN IF EXISTS input_quantity;

DROP INDEX IF EXISTS idx_ing_conv_company_item;
DROP INDEX IF EXISTS uq_ing_conv_item_uom_label;
DROP TABLE IF EXISTS ingredient_unit_conversions;

ALTER TABLE inventory_items
  DROP COLUMN IF EXISTS track_expiry,
  DROP COLUMN IF EXISTS default_location_id,
  DROP COLUMN IF EXISTS reorder_quantity,
  DROP COLUMN IF EXISTS recipe_uom_id,
  DROP COLUMN IF EXISTS purchase_uom_id;

ALTER TABLE units_of_measurement
  DROP COLUMN IF EXISTS symbol,
  DROP COLUMN IF EXISTS dimension;

COMMIT;
