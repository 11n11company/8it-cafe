-- Migration 042: Durable Real-Time Event Log & Single-Use WebSocket Tickets
-- Supports transactional event publication, cursor-based replay (event_seq),
-- and short-lived single-use browser WebSocket authentication tickets.

BEGIN;

CREATE TABLE IF NOT EXISTS realtime_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_seq BIGSERIAL NOT NULL UNIQUE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    event_type VARCHAR(64) NOT NULL,
    event_version INT NOT NULL DEFAULT 1,
    aggregate_type VARCHAR(40) NOT NULL,
    aggregate_id UUID,
    min_role VARCHAR(30) NOT NULL DEFAULT 'STAFF',
    table_session_id UUID,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_realtime_events_company_seq
    ON realtime_events (company_id, event_seq ASC);

CREATE INDEX IF NOT EXISTS idx_realtime_events_created_at
    ON realtime_events (created_at);

CREATE TABLE IF NOT EXISTS ws_connection_tickets (
    ticket_hash VARCHAR(64) PRIMARY KEY,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    agent_id UUID,
    principal_type VARCHAR(20) NOT NULL CHECK (principal_type IN ('STAFF', 'AGENT', 'CUSTOMER')),
    role_code VARCHAR(30) NOT NULL,
    token_version INT NOT NULL DEFAULT 1,
    table_session_id UUID,
    origin VARCHAR(255),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_ws_connection_tickets_expires
    ON ws_connection_tickets (expires_at);

COMMIT;
