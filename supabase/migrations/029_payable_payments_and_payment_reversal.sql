-- Migration 029: complete the receivable / payable processes (phase 2).
--
--   1. Payables can be paid (fully or partially): pay_payable creates the
--      expense through create_expense and tracks it in payable_payments.
--   2. Collections and payments can be undone: deleting the income / expense
--      behind one restores the receivable / payable, and the new
--      void_receivable_payment / void_payable_payment RPCs do it by payment id.
--   3. Deleting the expense of a completed operating-cost alert reopens it.
--   4. A receivable created by a withdrawal (money lent out of an account) is
--      collected as a plain deposit, not as an income: the money coming back
--      is not revenue.
--   5. pay_receivable no longer fails for receivables without a branch.

-- ---------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------
ALTER TABLE payables ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(15,2) NOT NULL DEFAULT 0;

-- One row per payment (abono) against a payable.
CREATE TABLE IF NOT EXISTS payable_payments (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  payable_id      UUID NOT NULL REFERENCES payables(id),
  expense_id      UUID NOT NULL REFERENCES expenses(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  amount          NUMERIC(15,2) NOT NULL,
  date            TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by      UUID REFERENCES users(id)
);

ALTER TABLE payable_payments DISABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS idx_payable_payments_payable_id ON payable_payments(payable_id);
CREATE INDEX IF NOT EXISTS idx_payable_payments_expense_id ON payable_payments(expense_id);
CREATE INDEX IF NOT EXISTS idx_receivable_payments_income_id ON receivable_payments(income_id);

-- A collection is backed either by an income or, for withdrawal-born
-- receivables, by a plain deposit.
ALTER TABLE receivable_payments ALTER COLUMN income_id DROP NOT NULL;
ALTER TABLE receivable_payments ADD COLUMN IF NOT EXISTS bank_transaction_id UUID REFERENCES bank_transactions(id);

-- Records marked as paid by hand (no payment rows) get a matching paid_amount,
-- so "amount - paid_amount" is the outstanding balance everywhere.
UPDATE payables
   SET paid_amount = amount
 WHERE LOWER(status) = 'pagado' AND paid_amount = 0;

UPDATE receivables r
   SET paid_amount = amount
 WHERE LOWER(r.status) = 'pagado' AND r.paid_amount = 0
   AND NOT EXISTS (SELECT 1 FROM receivable_payments p WHERE p.receivable_id = r.id);

-- ---------------------------------------------------------------------------
-- 2. pay_receivable (base: 018) + branch fallback + neutral collection for
--    withdrawal-born receivables. Same signature; p_income_type_id may be NULL
--    for the neutral case. Returns the income id, or NULL when none is created.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pay_receivable(
  p_receivable_id   UUID,
  p_amount          NUMERIC,
  p_income_type_id  UUID,
  p_bank_account_id UUID,
  p_date            TIMESTAMPTZ,
  p_created_by      UUID DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_rec         receivables%ROWTYPE;
  v_account     bank_accounts%ROWTYPE;
  v_outstanding NUMERIC;
  v_income_id   UUID;
  v_bank_tx_id  UUID;
  v_branch_id   TEXT;
  v_new_balance NUMERIC;
  v_new_paid    NUMERIC;
  v_status      TEXT;
BEGIN
  SELECT * INTO v_rec FROM receivables WHERE id = p_receivable_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cuenta por cobrar no encontrada'; END IF;

  v_outstanding := v_rec.amount - v_rec.paid_amount;
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'El monto del cobro debe ser mayor a 0'; END IF;
  IF p_amount > v_outstanding THEN RAISE EXCEPTION 'El cobro excede el saldo pendiente'; END IF;
  IF p_bank_account_id IS NULL THEN RAISE EXCEPTION 'La cuenta financiera es obligatoria'; END IF;

  IF v_rec.source_bank_transaction_id IS NOT NULL THEN
    -- Money lent out of an account coming back: deposit only, no income.
    SELECT * INTO v_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Cuenta bancaria no encontrada'; END IF;

    v_new_balance := v_account.current_balance + p_amount;
    UPDATE bank_accounts SET current_balance = v_new_balance WHERE id = p_bank_account_id;

    v_bank_tx_id := gen_random_uuid();
    INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, created_by)
    VALUES (v_bank_tx_id, p_bank_account_id, 'deposit', p_amount,
            'Devolucion CxC ' || v_rec.friendly_id, p_date, v_new_balance, p_created_by);

    PERFORM repair_bank_transaction_balances(p_bank_account_id);
  ELSE
    IF p_income_type_id IS NULL THEN RAISE EXCEPTION 'El tipo de ingreso es obligatorio'; END IF;

    v_branch_id := v_rec.branch_id;
    IF v_branch_id IS NULL THEN
      SELECT branch_id INTO v_branch_id
        FROM bank_account_branches
       WHERE bank_account_id = p_bank_account_id
       ORDER BY branch_id
       LIMIT 1;
    END IF;
    IF v_branch_id IS NULL THEN
      SELECT branch_id INTO v_branch_id FROM bank_accounts WHERE id = p_bank_account_id;
    END IF;
    IF v_branch_id IS NULL THEN
      RAISE EXCEPTION 'No se pudo determinar la sucursal del cobro';
    END IF;

    v_income_id := create_income(
      v_branch_id, p_income_type_id, p_amount,
      'Cobro CxC ' || v_rec.friendly_id, p_date, p_bank_account_id, p_created_by);
  END IF;

  INSERT INTO receivable_payments (receivable_id, income_id, bank_transaction_id, bank_account_id, amount, date, created_by)
  VALUES (p_receivable_id, v_income_id, v_bank_tx_id, p_bank_account_id, p_amount, p_date, p_created_by);

  v_new_paid := v_rec.paid_amount + p_amount;
  v_status   := CASE WHEN v_new_paid >= v_rec.amount THEN 'pagado' ELSE 'parcial' END;
  UPDATE receivables SET paid_amount = v_new_paid, status = v_status WHERE id = p_receivable_id;

  RETURN v_income_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. pay_payable: mirror of pay_receivable on the expense side.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION pay_payable(
  p_payable_id      UUID,
  p_amount          NUMERIC,
  p_expense_type_id UUID,
  p_bank_account_id UUID,
  p_date            TIMESTAMPTZ,
  p_created_by      UUID DEFAULT NULL,
  p_lbtr_fee        NUMERIC DEFAULT 0,
  p_transfer_tax    NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pay         payables%ROWTYPE;
  v_outstanding NUMERIC;
  v_expense_id  UUID;
  v_branch_id   TEXT;
  v_new_paid    NUMERIC;
  v_status      TEXT;
BEGIN
  SELECT * INTO v_pay FROM payables WHERE id = p_payable_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cuenta por pagar no encontrada'; END IF;

  v_outstanding := v_pay.amount - v_pay.paid_amount;
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'El monto del pago debe ser mayor a 0'; END IF;
  IF p_amount > v_outstanding THEN RAISE EXCEPTION 'El pago excede el saldo pendiente'; END IF;
  IF p_bank_account_id IS NULL THEN RAISE EXCEPTION 'La cuenta financiera es obligatoria'; END IF;
  IF p_expense_type_id IS NULL THEN RAISE EXCEPTION 'El tipo de gasto es obligatorio'; END IF;

  v_branch_id := v_pay.branch_id;
  IF v_branch_id IS NULL THEN
    SELECT branch_id INTO v_branch_id
      FROM bank_account_branches
     WHERE bank_account_id = p_bank_account_id
     ORDER BY branch_id
     LIMIT 1;
  END IF;
  IF v_branch_id IS NULL THEN
    SELECT branch_id INTO v_branch_id FROM bank_accounts WHERE id = p_bank_account_id;
  END IF;
  IF v_branch_id IS NULL THEN
    RAISE EXCEPTION 'No se pudo determinar la sucursal del pago';
  END IF;

  v_expense_id := create_expense(
    v_branch_id, p_expense_type_id, p_amount,
    'Pago CxP ' || v_pay.friendly_id, p_date, p_bank_account_id, p_created_by,
    COALESCE(p_lbtr_fee, 0), COALESCE(p_transfer_tax, 0));

  INSERT INTO payable_payments (payable_id, expense_id, bank_account_id, amount, date, created_by)
  VALUES (p_payable_id, v_expense_id, p_bank_account_id, p_amount, p_date, p_created_by);

  v_new_paid := v_pay.paid_amount + p_amount;
  v_status   := CASE WHEN v_new_paid >= v_pay.amount THEN 'pagado' ELSE 'parcial' END;
  UPDATE payables SET paid_amount = v_new_paid, status = v_status WHERE id = p_payable_id;

  RETURN v_expense_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. delete_financial_movement (base: 028) + undo what the movement settled:
--    receivable collections, payable payments and operating-cost alerts.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_financial_movement(
  p_kind        TEXT,
  p_movement_id UUID
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_amount          NUMERIC;
  v_bank_account_id UUID;
  v_bank_tx_id      UUID;
  v_balance_delta   NUMERIC;
  v_fees            NUMERIC := 0;
  v_account         bank_accounts%ROWTYPE;
BEGIN
  IF p_kind = 'income' THEN
    SELECT amount, bank_account_id, bank_transaction_id
    INTO v_amount, v_bank_account_id, v_bank_tx_id
    FROM incomes
    WHERE id = p_movement_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El ingreso ya no existe o fue eliminado';
    END IF;

    v_balance_delta := -v_amount;
  ELSIF p_kind = 'expense' THEN
    SELECT amount, bank_account_id, bank_transaction_id
    INTO v_amount, v_bank_account_id, v_bank_tx_id
    FROM expenses
    WHERE id = p_movement_id
    FOR UPDATE;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'El gasto ya no existe o fue eliminado';
    END IF;

    v_balance_delta := v_amount;
  ELSE
    RAISE EXCEPTION 'Tipo de movimiento no valido: %', p_kind;
  END IF;

  IF v_bank_account_id IS NOT NULL THEN
    SELECT *
    INTO v_account
    FROM bank_accounts
    WHERE id = v_bank_account_id
    FOR UPDATE;

    IF FOUND THEN
      -- Fees charged with an expense are given back with it.
      IF p_kind = 'expense' AND v_bank_tx_id IS NOT NULL THEN
        SELECT COALESCE(SUM(amount), 0)
        INTO v_fees
        FROM bank_transactions
        WHERE related_transfer_id = v_bank_tx_id
          AND bank_account_id = v_bank_account_id
          AND type IN ('lbtr_fee', 'transfer_tax');
      END IF;

      UPDATE bank_accounts
      SET current_balance = v_account.current_balance + v_balance_delta + v_fees
      WHERE id = v_bank_account_id;
    END IF;
  END IF;

  IF p_kind = 'income' THEN
    -- The income was a collection: the receivable owes that amount again.
    UPDATE receivables r
    SET paid_amount = GREATEST(r.paid_amount - p.total, 0),
        status = CASE WHEN r.paid_amount - p.total <= 0 THEN 'pendiente' ELSE 'parcial' END
    FROM (
      SELECT receivable_id, SUM(amount) AS total
      FROM receivable_payments
      WHERE income_id = p_movement_id
      GROUP BY receivable_id
    ) p
    WHERE r.id = p.receivable_id;

    DELETE FROM receivable_payments WHERE income_id = p_movement_id;

    DELETE FROM incomes WHERE id = p_movement_id;
  ELSE
    -- The expense was a payment: the payable owes that amount again.
    UPDATE payables y
    SET paid_amount = GREATEST(y.paid_amount - p.total, 0),
        status = CASE WHEN y.paid_amount - p.total <= 0 THEN 'pendiente' ELSE 'parcial' END
    FROM (
      SELECT payable_id, SUM(amount) AS total
      FROM payable_payments
      WHERE expense_id = p_movement_id
      GROUP BY payable_id
    ) p
    WHERE y.id = p.payable_id;

    DELETE FROM payable_payments WHERE expense_id = p_movement_id;

    -- The expense completed an operating-cost alert: it is pending again.
    UPDATE operating_cost_alerts
    SET status = 'pending',
        actual_amount = NULL,
        bank_account_id = NULL,
        linked_expense_id = NULL,
        completed_at = NULL,
        completed_by = NULL
    WHERE linked_expense_id = p_movement_id;

    DELETE FROM expenses WHERE id = p_movement_id;
  END IF;

  IF v_bank_tx_id IS NOT NULL THEN
    UPDATE bank_statement_import_items
    SET matched_bank_transaction_id = NULL
    WHERE matched_bank_transaction_id = v_bank_tx_id
       OR matched_bank_transaction_id IN (
         SELECT id FROM bank_transactions
         WHERE related_transfer_id = v_bank_tx_id
           AND bank_account_id = v_bank_account_id
           AND type IN ('lbtr_fee', 'transfer_tax')
       );

    IF p_kind = 'expense' THEN
      DELETE FROM bank_transactions
      WHERE related_transfer_id = v_bank_tx_id
        AND bank_account_id = v_bank_account_id
        AND type IN ('lbtr_fee', 'transfer_tax');
    END IF;

    DELETE FROM bank_transactions WHERE id = v_bank_tx_id;
  END IF;

  IF v_bank_account_id IS NOT NULL THEN
    PERFORM repair_bank_transaction_balances(v_bank_account_id);
  END IF;

  RETURN v_bank_account_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. void_receivable_payment / void_payable_payment: undo one payment by id.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION void_receivable_payment(p_payment_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payment receivable_payments%ROWTYPE;
BEGIN
  SELECT * INTO v_payment FROM receivable_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El cobro no existe o ya fue anulado';
  END IF;

  IF v_payment.income_id IS NOT NULL THEN
    -- Removes the income, its bank movement, this row, and restores the receivable.
    PERFORM delete_financial_movement('income', v_payment.income_id);
    RETURN;
  END IF;

  -- Neutral collection (deposit without income).
  PERFORM 1 FROM bank_accounts WHERE id = v_payment.bank_account_id FOR UPDATE;

  UPDATE bank_accounts
     SET current_balance = current_balance - v_payment.amount
   WHERE id = v_payment.bank_account_id;

  UPDATE receivables
     SET paid_amount = GREATEST(paid_amount - v_payment.amount, 0),
         status = CASE WHEN paid_amount - v_payment.amount <= 0 THEN 'pendiente' ELSE 'parcial' END
   WHERE id = v_payment.receivable_id;

  DELETE FROM receivable_payments WHERE id = p_payment_id;

  IF v_payment.bank_transaction_id IS NOT NULL THEN
    UPDATE bank_statement_import_items
       SET matched_bank_transaction_id = NULL
     WHERE matched_bank_transaction_id = v_payment.bank_transaction_id;

    DELETE FROM bank_transactions WHERE id = v_payment.bank_transaction_id;
  END IF;

  PERFORM repair_bank_transaction_balances(v_payment.bank_account_id);
END;
$$;

CREATE OR REPLACE FUNCTION void_payable_payment(p_payment_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense_id UUID;
BEGIN
  SELECT expense_id INTO v_expense_id FROM payable_payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El pago no existe o ya fue anulado';
  END IF;

  -- Removes the expense, its bank movements, this row, and restores the payable.
  PERFORM delete_financial_movement('expense', v_expense_id);
END;
$$;
