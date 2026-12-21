-- Migration: 046_persistent_qr_sessions_and_occupancy
-- Description: Atomic billing-group reservation index and waiter-verified join-session support for persistent QR dining sessions

ALTER TABLE qr_order_requests
  ADD COLUMN IF NOT EXISTS is_initial_reservation BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS request_type VARCHAR(20) NOT NULL DEFAULT 'ORDER'
    CHECK (request_type IN ('ORDER', 'JOIN_SESSION'));

-- At most ONE active initial reservation may claim an available billing group at any time.
-- Automatically released when status transitions to APPROVED, REJECTED, CANCELLED, or EXPIRED.
CREATE UNIQUE INDEX IF NOT EXISTS uq_qr_initial_reservation_per_group
  ON qr_order_requests (requested_billing_group_id)
  WHERE is_initial_reservation = TRUE
    AND requested_billing_group_id IS NOT NULL
    AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER');

CREATE INDEX IF NOT EXISTS idx_qr_order_requests_group_active
  ON qr_order_requests (requested_billing_group_id, status)
  WHERE requested_billing_group_id IS NOT NULL
    AND status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER');
