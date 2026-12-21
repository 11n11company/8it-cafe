-- Migration: 047_qr_welcome_and_service_calls
-- Description: Customer display name on QR guest sessions, Call Waiter settings, and durable Waiter Service Calls

ALTER TABLE qr_guest_sessions
  ADD COLUMN IF NOT EXISTS customer_name VARCHAR(80);

ALTER TABLE digital_menu_settings
  ADD COLUMN IF NOT EXISTS call_waiter_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS call_waiter_message TEXT,
  ADD COLUMN IF NOT EXISTS call_waiter_cooldown_seconds INT NOT NULL DEFAULT 60
    CHECK (call_waiter_cooldown_seconds >= 15 AND call_waiter_cooldown_seconds <= 600);

CREATE TABLE IF NOT EXISTS waiter_service_calls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
    qr_guest_session_id UUID REFERENCES qr_guest_sessions(id) ON DELETE SET NULL,
    table_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
    billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    customer_name VARCHAR(80),
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
      CHECK (status IN ('PENDING', 'ACKNOWLEDGED', 'RESOLVED', 'EXPIRED')),
    idempotency_key VARCHAR(120),
    acknowledged_by UUID REFERENCES users(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- One active call per authorized table session
CREATE UNIQUE INDEX IF NOT EXISTS uq_waiter_call_active_session
  ON waiter_service_calls (table_session_id)
  WHERE table_session_id IS NOT NULL AND status IN ('PENDING', 'ACKNOWLEDGED');

-- One active call per physical table when no table session is bound yet
CREATE UNIQUE INDEX IF NOT EXISTS uq_waiter_call_active_table_unauth
  ON waiter_service_calls (table_id)
  WHERE table_session_id IS NULL AND status IN ('PENDING', 'ACKNOWLEDGED');

CREATE INDEX IF NOT EXISTS idx_waiter_service_calls_company_status
  ON waiter_service_calls (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_waiter_service_calls_table
  ON waiter_service_calls (table_id, created_at DESC);
