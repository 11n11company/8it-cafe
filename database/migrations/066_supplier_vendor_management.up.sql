-- Migration 066: Unified Supplier & Vendor Management
-- Extends suppliers with category, goods_supplied, and auditable opening_balance;
-- Links expenses.supplier_id and supplier_payments.expense_id for unified credit & settlement tracking.

ALTER TABLE suppliers
  ADD COLUMN IF NOT EXISTS supplier_category VARCHAR(80),
  ADD COLUMN IF NOT EXISTS goods_supplied TEXT,
  ADD COLUMN IF NOT EXISTS opening_balance NUMERIC(14,4) NOT NULL DEFAULT 0.0000 CHECK (opening_balance >= 0),
  ADD COLUMN IF NOT EXISTS opening_balance_date DATE;

ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS supplier_id UUID REFERENCES suppliers(id) ON DELETE SET NULL;

ALTER TABLE supplier_payments
  ADD COLUMN IF NOT EXISTS expense_id UUID REFERENCES expenses(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_expenses_company_supplier
  ON expenses (company_id, supplier_id) WHERE supplier_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_supplier_payments_expense
  ON supplier_payments (company_id, expense_id) WHERE expense_id IS NOT NULL;
