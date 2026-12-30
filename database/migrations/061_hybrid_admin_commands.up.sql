-- Migration 061: Hybrid Admin Command Relay Queue for Remote Cloud Admin Operations under HYBRID_ACTIVE
CREATE TABLE IF NOT EXISTS hybrid_admin_commands (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
  target_gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
  command_type VARCHAR(64) NOT NULL,
  aggregate_type VARCHAR(64) NOT NULL,
  aggregate_id UUID NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key VARCHAR(128),
  status VARCHAR(32) NOT NULL DEFAULT 'PENDING_GATEWAY',
  result_json JSONB,
  error_message TEXT,
  requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  executed_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_hybrid_admin_cmds_pending
  ON hybrid_admin_commands (outlet_id, status, created_at ASC);

CREATE UNIQUE INDEX IF NOT EXISTS uq_hybrid_admin_cmds_idempotency
  ON hybrid_admin_commands (company_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
