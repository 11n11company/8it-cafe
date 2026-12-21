-- Rollback Migration 054: Expense Categories, Expenses, Partial Payments, Cash Drawer Movements & Recurring Schedules

BEGIN;

DROP INDEX IF EXISTS idx_cash_drawer_shift;
DROP TABLE IF EXISTS cash_drawer_movements;

DROP INDEX IF EXISTS idx_expense_payments_expense;
DROP INDEX IF EXISTS uq_expense_payment_idempotency;
DROP TABLE IF EXISTS expense_payments;

DROP INDEX IF EXISTS idx_expenses_approval;
DROP INDEX IF EXISTS idx_expenses_company_date;
DROP INDEX IF EXISTS uq_expense_recurrence_period;
DROP TABLE IF EXISTS expenses;

DROP INDEX IF EXISTS idx_recurring_exp_company;
DROP TABLE IF EXISTS recurring_expense_schedules;

DROP INDEX IF EXISTS idx_expense_cat_company;
DROP INDEX IF EXISTS uq_expense_cat_company_code;
DROP TABLE IF EXISTS expense_categories;

COMMIT;
