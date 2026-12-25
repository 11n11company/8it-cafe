-- Migration 057: Advanced Table Management & Consolidated Billing
-- Description:
--   1. Adds table_dining_groups and table_dining_group_members for multi-table merged dining groups.
--   2. Links table_sessions.dining_group_id to active or historical merged dining groups.
--   3. Adds combined_bill_requests for waiter-requested combined billing.
--   4. Adds consolidated_invoice_sessions & invoice consolidation flags for multi-session checkout.
--   5. Adds table_operation_history for immutable seating/billing operation audit trail.
--   6. Grants table operation permissions to ADMIN, STORE_MANAGER, CASHIER, and WAITER roles.

BEGIN;

-- 1. Merged Dining Groups
CREATE TABLE IF NOT EXISTS table_dining_groups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    primary_table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
    primary_billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE RESTRICT,
    table_session_id UUID REFERENCES table_sessions(id) ON DELETE RESTRICT,
    display_label VARCHAR(200) NOT NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE', 'CLOSED')),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    closed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_table_dining_groups_company_status
    ON table_dining_groups (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_table_dining_groups_session
    ON table_dining_groups (table_session_id)
    WHERE table_session_id IS NOT NULL;

-- 2. Physical Table / Billing Group Memberships in a Dining Group
CREATE TABLE IF NOT EXISTS table_dining_group_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    dining_group_id UUID NOT NULL REFERENCES table_dining_groups(id) ON DELETE CASCADE,
    table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
    billing_group_id UUID NOT NULL REFERENCES table_billing_groups(id) ON DELETE RESTRICT,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    added_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    released_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_tdg_members_group_active
    ON table_dining_group_members (dining_group_id)
    WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_tdg_members_table_active
    ON table_dining_group_members (table_id)
    WHERE released_at IS NULL;

-- Prevent a billing group from belonging to two active merged groups simultaneously
CREATE UNIQUE INDEX IF NOT EXISTS uq_active_dining_group_member_bg
    ON table_dining_group_members (billing_group_id)
    WHERE released_at IS NULL;

-- 3. Link table_sessions to dining_group_id and allow MERGED status
ALTER TABLE table_sessions
    DROP CONSTRAINT IF EXISTS table_sessions_status_check;

ALTER TABLE table_sessions
    ADD CONSTRAINT table_sessions_status_check
    CHECK (status IN ('AVAILABLE', 'OCCUPIED', 'ORDER_PENDING', 'BILL_REQUESTED', 'PAYMENT_PENDING', 'COMPLETED', 'CANCELLED', 'MERGED'));

ALTER TABLE table_sessions
    ADD COLUMN IF NOT EXISTS dining_group_id UUID REFERENCES table_dining_groups(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_table_sessions_dining_group
    ON table_sessions (dining_group_id)
    WHERE dining_group_id IS NOT NULL;

-- 4. Waiter Combined-Bill Requests
CREATE TABLE IF NOT EXISTS combined_bill_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING', 'SETTLED', 'CANCELLED')),
    session_ids JSONB NOT NULL,
    summary_snapshot JSONB NOT NULL,
    requested_total NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    settled_by UUID REFERENCES users(id) ON DELETE SET NULL,
    settled_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_combined_bill_req_company_status
    ON combined_bill_requests (company_id, status, created_at DESC);

-- 5. Consolidated Invoice Sessions & Invoice Metadata
ALTER TABLE invoices
    ADD COLUMN IF NOT EXISTS is_consolidated BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS consolidated_label VARCHAR(250);

CREATE TABLE IF NOT EXISTS consolidated_invoice_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    invoice_id UUID NOT NULL REFERENCES invoices(id) ON DELETE RESTRICT,
    table_session_id UUID NOT NULL REFERENCES table_sessions(id) ON DELETE RESTRICT,
    table_id UUID REFERENCES restaurant_tables(id) ON DELETE SET NULL,
    billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    group_label_snapshot VARCHAR(100),
    customer_name_snapshot VARCHAR(150),
    session_subtotal NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_consolidated_inv_session UNIQUE (invoice_id, table_session_id)
);

CREATE INDEX IF NOT EXISTS idx_consolidated_inv_sessions_inv
    ON consolidated_invoice_sessions (invoice_id);

CREATE INDEX IF NOT EXISTS idx_consolidated_inv_sessions_sess
    ON consolidated_invoice_sessions (table_session_id);

-- 6. Table Operation History (Seating & Consolidation Audit Trail)
CREATE TABLE IF NOT EXISTS table_operation_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    operation_type VARCHAR(50) NOT NULL
        CHECK (operation_type IN (
            'MERGE_TABLES',
            'EXTEND_GROUP',
            'MERGE_SESSIONS',
            'TRANSFER_TABLE',
            'RELEASE_TABLE',
            'RECONFIGURE_GROUP',
            'COMBINE_BILL_REQUEST',
            'CONSOLIDATED_CHECKOUT'
        )),
    source_table_ids JSONB,
    destination_table_ids JSONB,
    affected_session_ids JSONB,
    dining_group_id UUID REFERENCES table_dining_groups(id) ON DELETE SET NULL,
    invoice_id UUID REFERENCES invoices(id) ON DELETE SET NULL,
    performed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reason TEXT,
    details JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE INDEX IF NOT EXISTS idx_table_op_history_company_date
    ON table_operation_history (company_id, created_at DESC);

-- 7. RBAC Permissions for Advanced Table Operations
INSERT INTO permissions (id, code, module, description)
VALUES
    ('a1000001-0000-4000-8000-000000000057'::uuid, 'table:merge', 'tables', 'Merge, extend, release, and reconfigure physical table dining groups'),
    ('a1000002-0000-4000-8000-000000000057'::uuid, 'table:transfer', 'tables', 'Transfer active customer sessions between tables or billing groups'),
    ('a1000003-0000-4000-8000-000000000057'::uuid, 'table:combine_bill_request', 'tables', 'Request combined billing across multiple active sessions'),
    ('a1000004-0000-4000-8000-000000000057'::uuid, 'table:combine_checkout', 'billing', 'Consolidate and settle multiple unpaid dining sessions into one invoice')
ON CONFLICT (code) DO UPDATE
SET module = EXCLUDED.module,
    description = EXCLUDED.description;

-- Grant seating ops + combined bill request to ADMIN, STORE_MANAGER, CASHIER, WAITER
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER', 'WAITER')
  AND p.code IN ('table:merge', 'table:transfer', 'table:combine_bill_request')
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- Grant consolidated checkout ONLY to ADMIN, STORE_MANAGER, CASHIER (never WAITER)
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
FROM roles r
CROSS JOIN permissions p
WHERE r.code IN ('ADMIN', 'STORE_MANAGER', 'CASHIER')
  AND p.code = 'table:combine_checkout'
ON CONFLICT (role_id, permission_id) DO NOTHING;

COMMIT;
