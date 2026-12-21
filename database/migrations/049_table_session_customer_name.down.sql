-- Rollback Migration: 049_table_session_customer_name

ALTER TABLE table_sessions
  DROP COLUMN IF EXISTS customer_name;
