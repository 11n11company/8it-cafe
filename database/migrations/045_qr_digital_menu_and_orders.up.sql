-- Migration: 045_qr_digital_menu_and_orders
-- Description: Digital Menu visibility, Table QR tokens, Guest sessions, and Waiter-Approved QR Order Requests

-- 1. Extend products and categories for Digital Menu (reusing existing catalog)
ALTER TABLE products
  ADD COLUMN IF NOT EXISTS show_on_digital_menu BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS digital_menu_available BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS digital_menu_display_order INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS dietary_type VARCHAR(20) NOT NULL DEFAULT 'NONE'
    CHECK (dietary_type IN ('NONE', 'VEG', 'NON_VEG', 'EGG', 'VEGAN'));

ALTER TABLE categories
  ADD COLUMN IF NOT EXISTS show_on_digital_menu BOOLEAN NOT NULL DEFAULT TRUE;

-- 2. Extend restaurant_tables with revocable QR tokens
ALTER TABLE restaurant_tables
  ADD COLUMN IF NOT EXISTS qr_token VARCHAR(64),
  ADD COLUMN IF NOT EXISTS qr_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS qr_updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- Backfill unique QR tokens for existing tables
UPDATE restaurant_tables
SET qr_token = replace(gen_random_uuid()::text, '-', ''),
    qr_updated_at = CURRENT_TIMESTAMP
WHERE qr_token IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_restaurant_tables_qr_token
  ON restaurant_tables (qr_token)
  WHERE qr_token IS NOT NULL;

-- Ensure newly inserted tables automatically receive a QR token if omitted
CREATE OR REPLACE FUNCTION fn_restaurant_tables_default_qr_token()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.qr_token IS NULL OR btrim(NEW.qr_token) = '' THEN
        NEW.qr_token := replace(gen_random_uuid()::text, '-', '');
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_restaurant_tables_default_qr_token ON restaurant_tables;
CREATE TRIGGER trg_restaurant_tables_default_qr_token
    BEFORE INSERT ON restaurant_tables
    FOR EACH ROW
    EXECUTE FUNCTION fn_restaurant_tables_default_qr_token();

-- 3. Digital Menu Settings per company
CREATE TABLE IF NOT EXISTS digital_menu_settings (
    company_id UUID PRIMARY KEY REFERENCES companies(id) ON DELETE RESTRICT,
    digital_ordering_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    browse_only_mode BOOLEAN NOT NULL DEFAULT FALSE,
    brand_name VARCHAR(120),
    logo_url VARCHAR(500),
    ordering_instructions TEXT,
    pending_request_expiry_minutes INT NOT NULL DEFAULT 30
      CHECK (pending_request_expiry_minutes >= 5 AND pending_request_expiry_minutes <= 240),
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 4. Customer Guest Sessions scoped to physical table and (post-approval) authorized table session
CREATE TABLE IF NOT EXISTS qr_guest_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
    guest_token_hash VARCHAR(64) NOT NULL UNIQUE,
    confirmed_table_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    requested_billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    authorized_table_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
    authorized_billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (CURRENT_TIMESTAMP + INTERVAL '12 hours'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_qr_guest_sessions_company_table
  ON qr_guest_sessions (company_id, table_id, is_active);

CREATE INDEX IF NOT EXISTS idx_qr_guest_sessions_auth_session
  ON qr_guest_sessions (authorized_table_session_id)
  WHERE authorized_table_session_id IS NOT NULL;

-- 5. Durable Pending Digital Order Requests (require Waiter Approval before KOT/Billing)
CREATE TABLE IF NOT EXISTS qr_order_requests (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    table_id UUID NOT NULL REFERENCES restaurant_tables(id) ON DELETE RESTRICT,
    qr_guest_session_id UUID NOT NULL REFERENCES qr_guest_sessions(id) ON DELETE RESTRICT,
    requested_billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    approved_billing_group_id UUID REFERENCES table_billing_groups(id) ON DELETE SET NULL,
    approved_table_session_id UUID REFERENCES table_sessions(id) ON DELETE SET NULL,
    kot_id UUID REFERENCES kots(id) ON DELETE SET NULL,
    idempotency_key VARCHAR(120),
    status VARCHAR(30) NOT NULL DEFAULT 'PENDING_APPROVAL'
      CHECK (status IN ('PENDING_APPROVAL', 'REVISION_PENDING_CUSTOMER', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED')),
    special_instructions TEXT,
    subtotal_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    estimated_tax_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    total_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
    waiter_id UUID REFERENCES users(id) ON DELETE SET NULL,
    waiter_notes TEXT,
    rejection_reason TEXT,
    revision_count INT NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_qr_order_requests_idempotency
  ON qr_order_requests (company_id, qr_guest_session_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_qr_order_requests_company_status
  ON qr_order_requests (company_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_qr_order_requests_guest
  ON qr_order_requests (qr_guest_session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qr_order_request_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id UUID NOT NULL REFERENCES qr_order_requests(id) ON DELETE CASCADE,
    company_id UUID NOT NULL REFERENCES companies(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    product_name_snapshot VARCHAR(150) NOT NULL,
    unit_price_snapshot NUMERIC(12, 2) NOT NULL CHECK (unit_price_snapshot >= 0),
    quantity INT NOT NULL CHECK (quantity > 0),
    line_total NUMERIC(12, 2) NOT NULL CHECK (line_total >= 0),
    notes TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_qr_order_request_items_request
  ON qr_order_request_items (request_id);
