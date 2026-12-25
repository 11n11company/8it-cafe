-- Migration 058: Hybrid Gateway Registry, Single-Writer Authority, Outbox & Sync Foundation
-- Description:
--   1. Adds outlet_hybrid_configs (outlet-specific opt-in; defaults all existing outlets to CLOUD_ONLY).
--   2. Adds hybrid_gateways & hybrid_gateway_enrollments with single-active-authority partial unique index.
--   3. Adds sync_outbox, sync_applied_operations, sync_checkpoints, and sync_conflicts.
--   4. Adds scoped offline_staff_authorizations for locally verifiable staff auth without replicating cloud passwords.
--   5. Adds print_jobs ownership metadata (CLOUD vs LOCAL_GATEWAY) so cloud agents never claim local jobs.

BEGIN;

-- 1. Gateway Registration & Fencing
CREATE TABLE IF NOT EXISTS hybrid_gateways (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    device_identity VARCHAR(150) NOT NULL,
    gateway_name VARCHAR(120) NOT NULL,
    credential_hash VARCHAR(128) NOT NULL,
    credential_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE'
        CHECK (credential_status IN ('ACTIVE', 'ROTATED', 'REVOKED')),
    token_version INT NOT NULL DEFAULT 1,
    authority_generation BIGINT NOT NULL DEFAULT 1,
    protocol_version INT NOT NULL DEFAULT 1,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    registered_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_heartbeat_at TIMESTAMPTZ,
    last_sync_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    revoked_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- Enforce single active write authority per outlet at the database level
CREATE UNIQUE INDEX IF NOT EXISTS uq_hybrid_gateways_one_active_per_outlet
    ON hybrid_gateways (company_id, outlet_id)
    WHERE is_active = TRUE AND credential_status = 'ACTIVE';

CREATE INDEX IF NOT EXISTS idx_hybrid_gateways_company_outlet
    ON hybrid_gateways (company_id, outlet_id, credential_status);

-- 2. Outlet Hybrid Configuration (outlet-specific, defaults to CLOUD_ONLY)
CREATE TABLE IF NOT EXISTS outlet_hybrid_configs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    hybrid_mode_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    authority_mode VARCHAR(30) NOT NULL DEFAULT 'CLOUD_ONLY'
        CHECK (authority_mode IN ('CLOUD_ONLY', 'PROVISIONING', 'HYBRID_ACTIVE', 'SUSPENDED', 'RECOVERY_REQUIRED')),
    active_gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    active_authority_generation BIGINT NOT NULL DEFAULT 0,
    invoice_series_prefix VARCHAR(16),
    max_offline_auth_hours INT NOT NULL DEFAULT 24 CHECK (max_offline_auth_hours BETWEEN 1 AND 168),
    config_version BIGINT NOT NULL DEFAULT 1,
    last_provisioned_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_outlet_hybrid_configs_company_outlet UNIQUE (company_id, outlet_id)
);

-- 3. Short-Lived Admin-Issued Gateway Enrollment Tokens
CREATE TABLE IF NOT EXISTS hybrid_gateway_enrollments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    token_hash VARCHAR(128) NOT NULL UNIQUE,
    gateway_name VARCHAR(120) NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    consumed_by_gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_hybrid_enrollments_company_outlet
    ON hybrid_gateway_enrollments (company_id, outlet_id, expires_at);

-- 4. Durable Transactional Outbox
CREATE TABLE IF NOT EXISTS sync_outbox (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id UUID NOT NULL UNIQUE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
    gateway_id UUID NOT NULL REFERENCES hybrid_gateways(id) ON DELETE RESTRICT,
    authority_generation BIGINT NOT NULL,
    operation_seq BIGINT NOT NULL CHECK (operation_seq > 0),
    transaction_group_id UUID,
    aggregate_type VARCHAR(60) NOT NULL,
    aggregate_id UUID NOT NULL,
    operation_type VARCHAR(80) NOT NULL,
    payload_schema_version INT NOT NULL DEFAULT 1,
    payload JSONB NOT NULL,
    dependency_operation_ids UUID[] NOT NULL DEFAULT '{}',
    occurred_at TIMESTAMPTZ NOT NULL,
    attempt_count INT NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    last_error TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'PROCESSING', 'ACKNOWLEDGED', 'RETRY_REQUIRED', 'CONFLICT', 'MANUAL_REVIEW')),
    acknowledged_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_sync_outbox_gateway_seq UNIQUE (gateway_id, operation_seq)
);

CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending
    ON sync_outbox (gateway_id, status, operation_seq)
    WHERE status IN ('PENDING', 'RETRY_REQUIRED', 'PROCESSING');

CREATE INDEX IF NOT EXISTS idx_sync_outbox_group
    ON sync_outbox (transaction_group_id)
    WHERE transaction_group_id IS NOT NULL;

-- 5. Applied Synchronization Operations (Idempotency Ledger)
CREATE TABLE IF NOT EXISTS sync_applied_operations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    operation_id UUID NOT NULL UNIQUE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE RESTRICT,
    gateway_id UUID NOT NULL REFERENCES hybrid_gateways(id) ON DELETE RESTRICT,
    authority_generation BIGINT NOT NULL,
    operation_seq BIGINT NOT NULL,
    transaction_group_id UUID,
    aggregate_type VARCHAR(60) NOT NULL,
    aggregate_id UUID NOT NULL,
    operation_type VARCHAR(80) NOT NULL,
    payload_sha256 VARCHAR(64) NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sync_applied_gateway_seq
    ON sync_applied_operations (gateway_id, operation_seq);

-- 6. Synchronization Checkpoints
CREATE TABLE IF NOT EXISTS sync_checkpoints (
    gateway_id UUID PRIMARY KEY REFERENCES hybrid_gateways(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    last_contiguous_seq BIGINT NOT NULL DEFAULT 0,
    last_config_version BIGINT NOT NULL DEFAULT 0,
    last_sync_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

-- 7. Synchronization Conflicts & Reconciliation Records
CREATE TABLE IF NOT EXISTS sync_conflicts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    operation_id UUID,
    transaction_group_id UUID,
    conflict_type VARCHAR(50) NOT NULL,
    severity VARCHAR(20) NOT NULL DEFAULT 'HIGH'
        CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    status VARCHAR(20) NOT NULL DEFAULT 'OPEN'
        CHECK (status IN ('OPEN', 'RESOLVED', 'IGNORED')),
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_sync_conflicts_company_status
    ON sync_conflicts (company_id, outlet_id, status, created_at DESC);

-- 8. Scoped Offline Staff Authorization Metadata
CREATE TABLE IF NOT EXISTS offline_staff_authorizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES stock_locations(id) ON DELETE CASCADE,
    gateway_id UUID NOT NULL REFERENCES hybrid_gateways(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_code VARCHAR(50) NOT NULL,
    token_version INT NOT NULL DEFAULT 1,
    pin_hash_scoped VARCHAR(255),
    max_offline_until TIMESTAMPTZ NOT NULL,
    is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
    revoked_at TIMESTAMPTZ,
    last_online_verified_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_offline_staff_auth_gateway_user UNIQUE (gateway_id, user_id)
);

-- 9. Print Job Ownership Foundation (Cloud vs Local Gateway)
ALTER TABLE print_jobs
    ADD COLUMN IF NOT EXISTS origin_gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    ADD COLUMN IF NOT EXISTS local_print_job_id UUID,
    ADD COLUMN IF NOT EXISTS ownership_mode VARCHAR(20) NOT NULL DEFAULT 'CLOUD'
        CHECK (ownership_mode IN ('CLOUD', 'LOCAL_GATEWAY')),
    ADD COLUMN IF NOT EXISTS local_status VARCHAR(20)
        CHECK (local_status IS NULL OR local_status IN ('PENDING', 'DISPATCHED', 'COMPLETED', 'FAILED', 'UNCERTAIN')),
    ADD COLUMN IF NOT EXISTS manual_reprint_of_job_id UUID REFERENCES print_jobs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_print_jobs_ownership
    ON print_jobs (company_id, ownership_mode, status)
    WHERE status IN ('PENDING', 'CLAIMED');

COMMIT;
