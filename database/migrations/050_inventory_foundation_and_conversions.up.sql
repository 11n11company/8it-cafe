-- Migration 050: Restaurant Inventory Foundation, Measurement Dimensions, Ingredient Conversions & Setup Tracking
-- Description: Extends units_of_measurement with dimensions/symbols, extends inventory_items with purchase/recipe UOMs,
--              adds ingredient_unit_conversions for ingredient-specific & nested packaging/kitchen conversions,
--              adds historical conversion snapshot columns to stock_movement_ledger, and adds company inventory tracking flag.

BEGIN;

-- 1. Extend units_of_measurement with dimension and symbol
ALTER TABLE units_of_measurement
  ADD COLUMN IF NOT EXISTS dimension VARCHAR(30) NOT NULL DEFAULT 'CUSTOM'
    CHECK (dimension IN ('WEIGHT', 'VOLUME', 'QUANTITY', 'PACKAGING', 'KITCHEN', 'CUSTOM')),
  ADD COLUMN IF NOT EXISTS symbol VARCHAR(20);

UPDATE units_of_measurement
SET
  dimension = CASE
    WHEN LOWER(code) IN ('g', 'kg', 'mg') THEN 'WEIGHT'
    WHEN LOWER(code) IN ('ml', 'l') THEN 'VOLUME'
    WHEN LOWER(code) IN ('pcs', 'dozen', 'slice', 'portion') THEN 'QUANTITY'
    ELSE dimension
  END,
  symbol = COALESCE(symbol, code)
WHERE symbol IS NULL OR dimension = 'CUSTOM';

-- 2. Extend inventory_items with purchase/recipe UOMs, reorder_quantity, default_location_id, track_expiry
ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS purchase_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS recipe_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reorder_quantity NUMERIC(14,4) NOT NULL DEFAULT 0.0000,
  ADD COLUMN IF NOT EXISTS default_location_id UUID REFERENCES stock_locations(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS track_expiry BOOLEAN NOT NULL DEFAULT FALSE;

-- 3. Ingredient-specific packaging & kitchen conversions (supports nested conversions & multiple package sizes)
CREATE TABLE IF NOT EXISTS ingredient_unit_conversions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  inventory_item_id UUID NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  from_uom_id UUID NOT NULL REFERENCES units_of_measurement(id) ON DELETE RESTRICT,
  to_uom_id UUID NOT NULL REFERENCES units_of_measurement(id) ON DELETE RESTRICT,
  to_conversion_id UUID REFERENCES ingredient_unit_conversions(id) ON DELETE RESTRICT,
  conversion_factor NUMERIC(18,6) NOT NULL CHECK (conversion_factor > 0),
  label VARCHAR(100),
  is_purchase_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_recipe_default BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT chk_ing_conv_not_self CHECK (from_uom_id <> to_uom_id OR to_conversion_id IS NOT NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_ing_conv_item_uom_label
  ON ingredient_unit_conversions(company_id, inventory_item_id, from_uom_id, COALESCE(label, ''));

CREATE INDEX IF NOT EXISTS idx_ing_conv_company_item
  ON ingredient_unit_conversions(company_id, inventory_item_id, is_active);

-- 4. Preserve historical conversion snapshots on stock_movement_ledger
ALTER TABLE stock_movement_ledger
  ADD COLUMN IF NOT EXISTS input_quantity NUMERIC(14,4),
  ADD COLUMN IF NOT EXISTS input_uom_id UUID REFERENCES units_of_measurement(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS conversion_factor_snapshot NUMERIC(18,6),
  ADD COLUMN IF NOT EXISTS conversion_label_snapshot VARCHAR(100);

-- 5. Company-level explicit inventory tracking activation (for Initial Inventory Setup Wizard)
ALTER TABLE companies
  ADD COLUMN IF NOT EXISTS inventory_tracking_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS inventory_activated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS inventory_activated_by UUID REFERENCES users(id) ON DELETE SET NULL;

COMMIT;
