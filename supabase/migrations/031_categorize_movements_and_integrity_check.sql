-- Migration 031: reconciliation (phase 4).
--
--   1. categorize_bank_transaction: turns a bare deposit / withdrawal (imported
--      from a bank statement, or a plain account withdrawal) into an income /
--      expense, so it reaches the reports. The balance is not touched: the
--      movement already moved it.
--   2. check_ledger_integrity: read-only report of every place where the
--      ledger contradicts itself.

-- ---------------------------------------------------------------------------
-- 1. categorize_bank_transaction
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION categorize_bank_transaction(
  p_bank_transaction_id UUID,
  p_kind                TEXT,          -- 'income' | 'expense'
  p_branch_id           TEXT,
  p_type_id             UUID,          -- income_type / expense_type
  p_created_by          UUID DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tx             bank_transactions%ROWTYPE;
  v_account        bank_accounts%ROWTYPE;
  v_payment_method TEXT;
  v_movement_id    UUID := gen_random_uuid();
BEGIN
  IF p_kind NOT IN ('income', 'expense') THEN
    RAISE EXCEPTION 'Tipo de movimiento no valido: %', p_kind;
  END IF;

  SELECT * INTO v_tx FROM bank_transactions WHERE id = p_bank_transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El movimiento no existe';
  END IF;

  IF v_tx.linked_income_id IS NOT NULL OR v_tx.linked_expense_id IS NOT NULL THEN
    RAISE EXCEPTION 'El movimiento ya esta categorizado';
  END IF;
  IF p_kind = 'income' AND v_tx.type <> 'deposit' THEN
    RAISE EXCEPTION 'Solo un deposito puede registrarse como ingreso';
  END IF;
  IF p_kind = 'expense' AND v_tx.type <> 'withdrawal' THEN
    RAISE EXCEPTION 'Solo un retiro puede registrarse como gasto';
  END IF;

  IF EXISTS (SELECT 1 FROM receivables WHERE source_bank_transaction_id = v_tx.id) THEN
    RAISE EXCEPTION 'Este retiro genero una cuenta por cobrar y no es un gasto';
  END IF;
  IF EXISTS (SELECT 1 FROM receivable_payments WHERE bank_transaction_id = v_tx.id) THEN
    RAISE EXCEPTION 'Este deposito es la devolucion de una cuenta por cobrar y no es un ingreso';
  END IF;

  SELECT * INTO v_account FROM bank_accounts WHERE id = v_tx.bank_account_id;

  IF NOT EXISTS (SELECT 1 FROM branches WHERE id = p_branch_id) THEN
    RAISE EXCEPTION 'La sucursal seleccionada no existe';
  END IF;
  IF v_account.branch_id IS DISTINCT FROM p_branch_id AND NOT EXISTS (
    SELECT 1 FROM bank_account_branches
     WHERE bank_account_id = v_tx.bank_account_id AND branch_id = p_branch_id
  ) THEN
    RAISE EXCEPTION 'La cuenta no pertenece a la sucursal seleccionada';
  END IF;

  v_payment_method := CASE WHEN v_account.account_type = 'petty_cash' THEN 'cash' ELSE 'bank' END;

  IF p_kind = 'income' THEN
    INSERT INTO incomes (id, branch_id, income_type_id, amount, description, date, payment_method, bank_account_id, bank_transaction_id, created_by)
    VALUES (v_movement_id, p_branch_id, p_type_id, v_tx.amount, v_tx.description, v_tx.date, v_payment_method, v_tx.bank_account_id, v_tx.id, p_created_by);

    UPDATE bank_transactions SET linked_income_id = v_movement_id WHERE id = v_tx.id;
  ELSE
    INSERT INTO expenses (id, branch_id, expense_type_id, amount, description, date, payment_method, bank_account_id, bank_transaction_id, created_by)
    VALUES (v_movement_id, p_branch_id, p_type_id, v_tx.amount, v_tx.description, v_tx.date, v_payment_method, v_tx.bank_account_id, v_tx.id, p_created_by);

    UPDATE bank_transactions SET linked_expense_id = v_movement_id WHERE id = v_tx.id;
  END IF;

  RETURN v_movement_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. check_ledger_integrity: one row per inconsistency found. Read-only.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION check_ledger_integrity()
RETURNS TABLE (
  check_code TEXT,
  entity     TEXT,
  entity_id  TEXT,
  reference  TEXT,
  detail     TEXT
)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Account balance not explained by its movements.
  RETURN QUERY
  SELECT 'balance_mismatch'::TEXT, 'bank_account'::TEXT, a.id::TEXT, a.account_name,
         format('Balance %s, los movimientos suman %s', a.current_balance, COALESCE(s.total, 0))
    FROM bank_accounts a
    LEFT JOIN (
      SELECT bt.bank_account_id,
             SUM(CASE
                   WHEN bt.type IN ('deposit', 'transfer_in') THEN bt.amount
                   WHEN bt.type IN ('withdrawal', 'transfer_out', 'lbtr_fee', 'transfer_tax') THEN -bt.amount
                   WHEN bt.type = 'adjustment' THEN bt.amount
                   ELSE 0
                 END) AS total
        FROM bank_transactions bt
       GROUP BY bt.bank_account_id
    ) s ON s.bank_account_id = a.id
   WHERE ROUND(a.current_balance - COALESCE(s.total, 0), 2) <> 0;

  -- Negative balance.
  RETURN QUERY
  SELECT 'negative_balance'::TEXT, 'bank_account'::TEXT, a.id::TEXT, a.account_name,
         format('Balance %s', a.current_balance)
    FROM bank_accounts a
   WHERE a.current_balance < 0;

  -- Income / expense on an account without its bank movement.
  RETURN QUERY
  SELECT 'income_without_movement'::TEXT, 'income'::TEXT, i.id::TEXT, i.friendly_id,
         'Ingreso con cuenta financiera pero sin movimiento bancario'::TEXT
    FROM incomes i
    LEFT JOIN bank_transactions bt ON bt.id = i.bank_transaction_id
   WHERE i.bank_account_id IS NOT NULL AND bt.id IS NULL;

  RETURN QUERY
  SELECT 'expense_without_movement'::TEXT, 'expense'::TEXT, e.id::TEXT, e.friendly_id,
         'Gasto con cuenta financiera pero sin movimiento bancario'::TEXT
    FROM expenses e
    LEFT JOIN bank_transactions bt ON bt.id = e.bank_transaction_id
   WHERE e.bank_account_id IS NOT NULL AND bt.id IS NULL;

  -- Bank movement pointing at an income / expense that no longer exists.
  RETURN QUERY
  SELECT 'movement_link_broken'::TEXT, 'bank_transaction'::TEXT, bt.id::TEXT, bt.friendly_id,
         'Movimiento vinculado a un ingreso o gasto que ya no existe'::TEXT
    FROM bank_transactions bt
    LEFT JOIN incomes i ON i.id = bt.linked_income_id
    LEFT JOIN expenses e ON e.id = bt.linked_expense_id
   WHERE (bt.linked_income_id IS NOT NULL AND i.id IS NULL)
      OR (bt.linked_expense_id IS NOT NULL AND e.id IS NULL);

  -- Income / expense whose amount or account differs from its bank movement.
  RETURN QUERY
  SELECT 'movement_mismatch'::TEXT, 'income'::TEXT, i.id::TEXT, i.friendly_id,
         format('Ingreso %s en su registro, %s en el movimiento bancario', i.amount, bt.amount)
    FROM incomes i
    JOIN bank_transactions bt ON bt.id = i.bank_transaction_id
   WHERE bt.amount <> i.amount OR bt.bank_account_id IS DISTINCT FROM i.bank_account_id;

  RETURN QUERY
  SELECT 'movement_mismatch'::TEXT, 'expense'::TEXT, e.id::TEXT, e.friendly_id,
         format('Gasto %s en su registro, %s en el movimiento bancario', e.amount, bt.amount)
    FROM expenses e
    JOIN bank_transactions bt ON bt.id = e.bank_transaction_id
   WHERE bt.amount <> e.amount OR bt.bank_account_id IS DISTINCT FROM e.bank_account_id;

  -- Fee without the movement it was charged with, or without its expense.
  RETURN QUERY
  SELECT 'orphan_fee'::TEXT, 'bank_transaction'::TEXT, fee.id::TEXT, fee.friendly_id,
         CASE
           WHEN parent.id IS NULL THEN 'Comision sin el gasto o la transferencia que la origino'
           ELSE 'Comision sin gasto registrado'
         END
    FROM bank_transactions fee
    LEFT JOIN bank_transactions parent ON parent.id = fee.related_transfer_id
   WHERE fee.type IN ('lbtr_fee', 'transfer_tax')
     AND (parent.id IS NULL OR fee.linked_expense_id IS NULL);

  -- Transfer leg without its counterpart.
  RETURN QUERY
  SELECT 'transfer_unpaired'::TEXT, 'bank_transaction'::TEXT, leg.id::TEXT, leg.friendly_id,
         'Transferencia sin su movimiento contraparte'::TEXT
    FROM bank_transactions leg
    LEFT JOIN bank_transactions other
      ON other.id = leg.related_transfer_id
     AND other.type = CASE WHEN leg.type = 'transfer_out' THEN 'transfer_in' ELSE 'transfer_out' END
     AND other.amount = leg.amount
   WHERE leg.type IN ('transfer_in', 'transfer_out')
     AND other.id IS NULL;

  -- paid_amount different from the payments on record.
  RETURN QUERY
  SELECT 'receivable_paid_mismatch'::TEXT, 'receivable'::TEXT, r.id::TEXT, r.friendly_id,
         format('Abonado %s, los cobros suman %s', r.paid_amount, p.total)
    FROM receivables r
    JOIN (
      SELECT rp.receivable_id, SUM(rp.amount) AS total
        FROM receivable_payments rp
       GROUP BY rp.receivable_id
    ) p ON p.receivable_id = r.id
   WHERE r.paid_amount <> p.total;

  RETURN QUERY
  SELECT 'payable_paid_mismatch'::TEXT, 'payable'::TEXT, y.id::TEXT, y.friendly_id,
         format('Abonado %s, los pagos suman %s', y.paid_amount, p.total)
    FROM payables y
    JOIN (
      SELECT pp.payable_id, SUM(pp.amount) AS total
        FROM payable_payments pp
       GROUP BY pp.payable_id
    ) p ON p.payable_id = y.id
   WHERE y.paid_amount <> p.total;

  -- Deposits / withdrawals that reach no report (not income, expense, loan or refund).
  RETURN QUERY
  SELECT 'uncategorized_movements'::TEXT, 'bank_account'::TEXT, a.id::TEXT, a.account_name,
         format('%s movimientos sin categorizar por %s', COUNT(*), SUM(bt.amount))
    FROM bank_transactions bt
    JOIN bank_accounts a ON a.id = bt.bank_account_id
   WHERE bt.type IN ('deposit', 'withdrawal')
     AND bt.linked_income_id IS NULL
     AND bt.linked_expense_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM receivables r WHERE r.source_bank_transaction_id = bt.id)
     AND NOT EXISTS (SELECT 1 FROM receivable_payments rp WHERE rp.bank_transaction_id = bt.id)
   GROUP BY a.id, a.account_name;
END;
$$;

-- Server-only: run through the service role from the reconciliation action.
REVOKE EXECUTE ON FUNCTION public.check_ledger_integrity() FROM PUBLIC, anon, authenticated;
