-- Migration: 049_table_session_customer_name
-- Description: Persist optional customer_name on table_sessions (from QR menu or manual waiter/cashier entry)

ALTER TABLE table_sessions
  ADD COLUMN IF NOT EXISTS customer_name VARCHAR(80);

-- Backfill any currently open sessions bound to a named QR guest session
UPDATE table_sessions ts
SET customer_name = gs.customer_name
FROM qr_guest_sessions gs
WHERE gs.authorized_table_session_id = ts.id
  AND ts.customer_name IS NULL
  AND gs.customer_name IS NOT NULL
  AND ts.closed_at IS NULL;
