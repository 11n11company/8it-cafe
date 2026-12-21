-- Rollback Migration: 046_persistent_qr_sessions_and_occupancy

DROP INDEX IF EXISTS idx_qr_order_requests_group_active;
DROP INDEX IF EXISTS uq_qr_initial_reservation_per_group;

ALTER TABLE qr_order_requests
  DROP COLUMN IF EXISTS request_type,
  DROP COLUMN IF EXISTS is_initial_reservation;
