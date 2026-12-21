-- Rollback Migration: 047_qr_welcome_and_service_calls

DROP INDEX IF EXISTS idx_waiter_service_calls_table;
DROP INDEX IF EXISTS idx_waiter_service_calls_company_status;
DROP INDEX IF EXISTS uq_waiter_call_active_table_unauth;
DROP INDEX IF EXISTS uq_waiter_call_active_session;
DROP TABLE IF EXISTS waiter_service_calls;

ALTER TABLE digital_menu_settings
  DROP COLUMN IF EXISTS call_waiter_cooldown_seconds,
  DROP COLUMN IF EXISTS call_waiter_message,
  DROP COLUMN IF EXISTS call_waiter_enabled;

ALTER TABLE qr_guest_sessions
  DROP COLUMN IF EXISTS customer_name;
