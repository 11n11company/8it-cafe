-- Rollback Migration: 045_qr_digital_menu_and_orders

DROP TABLE IF EXISTS qr_order_request_items;
DROP TABLE IF EXISTS qr_order_requests;
DROP TABLE IF EXISTS qr_guest_sessions;
DROP TABLE IF EXISTS digital_menu_settings;

DROP TRIGGER IF EXISTS trg_restaurant_tables_default_qr_token ON restaurant_tables;
DROP FUNCTION IF EXISTS fn_restaurant_tables_default_qr_token();

DROP INDEX IF EXISTS uq_restaurant_tables_qr_token;
ALTER TABLE restaurant_tables
  DROP COLUMN IF EXISTS qr_updated_at,
  DROP COLUMN IF EXISTS qr_enabled,
  DROP COLUMN IF EXISTS qr_token;

ALTER TABLE categories
  DROP COLUMN IF EXISTS show_on_digital_menu;

ALTER TABLE products
  DROP COLUMN IF EXISTS dietary_type,
  DROP COLUMN IF EXISTS digital_menu_display_order,
  DROP COLUMN IF EXISTS digital_menu_available,
  DROP COLUMN IF EXISTS show_on_digital_menu;
