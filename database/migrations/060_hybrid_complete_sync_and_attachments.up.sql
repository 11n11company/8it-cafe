-- Migration 060: Hybrid Attachment Upload Queue & Reconciliation Tracking
-- Description:
--   1. Adds expense_attachment_sync_queue for durable local attachment storage & cloud upload tracking.
--   2. Adds attachment_sync_status on expenses so expenses can sync with explicit attachment-pending state.
--   3. Adds sync_reconciliation_runs for Admin Hybrid POS Dashboard diagnostics.

BEGIN;

CREATE TABLE IF NOT EXISTS expense_attachment_sync_queue (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    gateway_id UUID NOT NULL REFERENCES hybrid_gateways(id) ON DELETE CASCADE,
    expense_id UUID NOT NULL,
    local_file_path TEXT NOT NULL,
    mime_type VARCHAR(100) NOT NULL,
    file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
    file_sha256 VARCHAR(64) NOT NULL,
    cloud_object_key TEXT,
    upload_status VARCHAR(20) NOT NULL DEFAULT 'PENDING'
        CHECK (upload_status IN ('PENDING', 'UPLOADING', 'UPLOADED', 'FAILED')),
    attempt_count INT NOT NULL DEFAULT 0,
    last_error TEXT,
    uploaded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_expense_att_sync_pending
    ON expense_attachment_sync_queue (company_id, outlet_id, upload_status, created_at)
    WHERE upload_status IN ('PENDING', 'FAILED');

ALTER TABLE expenses
    ADD COLUMN IF NOT EXISTS attachment_sync_status VARCHAR(20) NOT NULL DEFAULT 'NONE'
        CHECK (attachment_sync_status IN ('NONE', 'PENDING_UPLOAD', 'UPLOADED', 'FAILED'));

CREATE TABLE IF NOT EXISTS sync_reconciliation_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    outlet_id UUID NOT NULL REFERENCES outlets(id) ON DELETE CASCADE,
    gateway_id UUID REFERENCES hybrid_gateways(id) ON DELETE SET NULL,
    status VARCHAR(20) NOT NULL CHECK (status IN ('MATCHED', 'MISMATCH', 'PARTIAL')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

COMMIT;
