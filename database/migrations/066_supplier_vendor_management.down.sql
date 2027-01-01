DROP INDEX IF EXISTS idx_supplier_payments_expense;
DROP INDEX IF EXISTS idx_expenses_company_supplier;

ALTER TABLE supplier_payments
  DROP COLUMN IF EXISTS expense_id;

ALTER TABLE expenses
  DROP COLUMN IF EXISTS supplier_id;

ALTER TABLE suppliers
  DROP COLUMN IF EXISTS opening_balance_date,
  DROP COLUMN IF EXISTS opening_balance,
  DROP COLUMN IF EXISTS goods_supplied,
  DROP COLUMN IF EXISTS supplier_category;
