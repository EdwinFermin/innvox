-- Migration 034: drop the database objects nothing uses anymore.
--
-- The statement reconciliation dialog and the integrity check were removed
-- from the app, so their tables and functions go too:
--   * bank_statement_imports, bank_statement_import_items (import history)
--   * bank_transactions.statement_import_id / statement_import_item_id
--   * apply_bank_statement_sync, check_ledger_integrity
--
-- Four live functions cleared bank_statement_import_items when they removed a
-- bank movement. They are re-created first, unchanged except for that
-- statement, so they keep working once the table is gone.

CREATE OR REPLACE FUNCTION public.delete_financial_movement(p_kind text, p_movement_id uuid)
 RETURNS uuid
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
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
    IF p_kind = 'expense' THEN
      -- Fee expenses go with the expense they were charged with.
      DELETE FROM expenses
      WHERE id IN (
        SELECT linked_expense_id FROM bank_transactions
        WHERE related_transfer_id = v_bank_tx_id
          AND bank_account_id = v_bank_account_id
          AND type IN ('lbtr_fee', 'transfer_tax')
          AND linked_expense_id IS NOT NULL
      );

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
$function$;

CREATE OR REPLACE FUNCTION public.reverse_transfer(p_bank_transaction_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tx     bank_transactions%ROWTYPE;
  v_out    bank_transactions%ROWTYPE;
  v_in     bank_transactions%ROWTYPE;
  v_source bank_accounts%ROWTYPE;
  v_dest   bank_accounts%ROWTYPE;
  v_fees   NUMERIC := 0;
BEGIN
  SELECT * INTO v_tx FROM bank_transactions WHERE id = p_bank_transaction_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La transferencia no existe o ya fue anulada';
  END IF;

  IF v_tx.type = 'transfer_out' THEN
    v_out := v_tx;
  ELSIF v_tx.type = 'transfer_in' THEN
    SELECT * INTO v_out FROM bank_transactions
     WHERE id = v_tx.related_transfer_id AND type = 'transfer_out';
  ELSE
    RAISE EXCEPTION 'El movimiento no es una transferencia';
  END IF;

  IF v_out.id IS NOT NULL THEN
    SELECT * INTO v_in FROM bank_transactions
     WHERE id = v_out.related_transfer_id AND type = 'transfer_in';
  END IF;

  IF v_out.id IS NULL OR v_in.id IS NULL THEN
    RAISE EXCEPTION 'La transferencia no tiene contraparte registrada y no se puede anular';
  END IF;

  -- Lock both accounts in consistent order to prevent deadlocks
  IF v_out.bank_account_id < v_in.bank_account_id THEN
    SELECT * INTO v_source FROM bank_accounts WHERE id = v_out.bank_account_id FOR UPDATE;
    SELECT * INTO v_dest   FROM bank_accounts WHERE id = v_in.bank_account_id  FOR UPDATE;
  ELSE
    SELECT * INTO v_dest   FROM bank_accounts WHERE id = v_in.bank_account_id  FOR UPDATE;
    SELECT * INTO v_source FROM bank_accounts WHERE id = v_out.bank_account_id FOR UPDATE;
  END IF;

  -- Re-check under the account locks: a concurrent reversal may have won.
  PERFORM 1 FROM bank_transactions WHERE id = v_out.id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'La transferencia no existe o ya fue anulada';
  END IF;

  IF v_dest.current_balance < v_in.amount THEN
    RAISE EXCEPTION 'Fondos insuficientes en la cuenta destino para anular la transferencia';
  END IF;

  SELECT COALESCE(SUM(amount), 0)
    INTO v_fees
    FROM bank_transactions
   WHERE related_transfer_id = v_out.id
     AND bank_account_id = v_out.bank_account_id
     AND type IN ('lbtr_fee', 'transfer_tax');

  UPDATE bank_accounts
     SET current_balance = current_balance + v_out.amount + v_fees
   WHERE id = v_out.bank_account_id;
  UPDATE bank_accounts
     SET current_balance = current_balance - v_in.amount
   WHERE id = v_in.bank_account_id;

  -- Fee expenses go with the transfer they were charged with.
  DELETE FROM expenses
   WHERE id IN (
     SELECT linked_expense_id FROM bank_transactions
      WHERE related_transfer_id = v_out.id
        AND bank_account_id = v_out.bank_account_id
        AND type IN ('lbtr_fee', 'transfer_tax')
        AND linked_expense_id IS NOT NULL
   );

  DELETE FROM bank_transactions
   WHERE related_transfer_id = v_out.id
     AND bank_account_id = v_out.bank_account_id
     AND type IN ('lbtr_fee', 'transfer_tax');
  DELETE FROM bank_transactions WHERE id IN (v_out.id, v_in.id);

  PERFORM repair_bank_transaction_balances(v_out.bank_account_id);
  PERFORM repair_bank_transaction_balances(v_in.bank_account_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.update_expense_account(p_expense_id uuid, p_bank_account_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
AS $function$
DECLARE
  v_expense expenses%ROWTYPE;
  v_old_account bank_accounts%ROWTYPE;
  v_new_account bank_accounts%ROWTYPE;
  v_new_balance NUMERIC;
  v_new_bank_tx_id UUID := gen_random_uuid();
  v_payment_method TEXT;
  v_fees NUMERIC := 0;
BEGIN
  SELECT *
  INTO v_expense
  FROM expenses
  WHERE id = p_expense_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'El gasto no existe';
  END IF;

  IF v_expense.bank_account_id = p_bank_account_id THEN
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM bank_transactions
    WHERE id = v_expense.bank_transaction_id
      AND type IN ('lbtr_fee', 'transfer_tax')
  ) THEN
    RAISE EXCEPTION 'Las comisiones se mueven junto con su gasto principal';
  END IF;

  IF p_bank_account_id IS NULL THEN
    RAISE EXCEPTION 'La nueva cuenta es obligatoria';
  END IF;

  IF v_expense.bank_account_id IS NOT NULL AND v_expense.bank_account_id < p_bank_account_id THEN
    SELECT * INTO v_old_account FROM bank_accounts WHERE id = v_expense.bank_account_id FOR UPDATE;
    SELECT * INTO v_new_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  ELSIF v_expense.bank_account_id IS NOT NULL THEN
    SELECT * INTO v_new_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
    SELECT * INTO v_old_account FROM bank_accounts WHERE id = v_expense.bank_account_id FOR UPDATE;
  ELSE
    SELECT * INTO v_new_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  END IF;

  IF NOT FOUND OR v_new_account.id IS NULL THEN
    RAISE EXCEPTION 'Cuenta bancaria no encontrada';
  END IF;

  IF v_new_account.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'La nueva cuenta no esta activa';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM bank_account_branches
    WHERE bank_account_id = p_bank_account_id
      AND branch_id = v_expense.branch_id
  ) THEN
    RAISE EXCEPTION 'La cuenta no esta disponible para la sucursal del gasto';
  END IF;

  -- Fees charged with the expense travel with it.
  IF v_expense.bank_account_id IS NOT NULL AND v_expense.bank_transaction_id IS NOT NULL THEN
    SELECT COALESCE(SUM(amount), 0)
    INTO v_fees
    FROM bank_transactions
    WHERE related_transfer_id = v_expense.bank_transaction_id
      AND bank_account_id = v_expense.bank_account_id
      AND type IN ('lbtr_fee', 'transfer_tax');
  END IF;

  IF v_expense.bank_account_id IS NOT NULL THEN
    UPDATE bank_accounts
    SET current_balance = current_balance + v_expense.amount + v_fees
    WHERE id = v_expense.bank_account_id;
  END IF;

  IF v_new_account.current_balance < v_expense.amount + v_fees THEN
    RAISE EXCEPTION 'Fondos insuficientes en la nueva cuenta';
  END IF;

  v_new_balance := v_new_account.current_balance - v_expense.amount - v_fees;
  v_payment_method := CASE WHEN v_new_account.account_type = 'petty_cash' THEN 'cash' ELSE 'bank' END;

  UPDATE bank_accounts
  SET current_balance = v_new_balance
  WHERE id = p_bank_account_id;

  INSERT INTO bank_transactions (
    id,
    bank_account_id,
    type,
    amount,
    description,
    date,
    balance_after,
    linked_expense_id,
    created_by
  ) VALUES (
    v_new_bank_tx_id,
    p_bank_account_id,
    'withdrawal',
    v_expense.amount,
    v_expense.description,
    v_expense.date,
    v_new_balance,
    v_expense.id,
    v_expense.created_by
  );

  UPDATE expenses
  SET bank_account_id = p_bank_account_id,
      bank_transaction_id = v_new_bank_tx_id,
      payment_method = v_payment_method
  WHERE id = p_expense_id;

  IF v_expense.bank_transaction_id IS NOT NULL THEN
    IF v_expense.bank_account_id IS NOT NULL THEN
      UPDATE bank_transactions
      SET bank_account_id = p_bank_account_id,
          related_transfer_id = v_new_bank_tx_id
      WHERE related_transfer_id = v_expense.bank_transaction_id
        AND bank_account_id = v_expense.bank_account_id
        AND type IN ('lbtr_fee', 'transfer_tax');

      UPDATE expenses
      SET bank_account_id = p_bank_account_id,
          payment_method = v_payment_method
      WHERE id IN (
        SELECT linked_expense_id FROM bank_transactions
        WHERE related_transfer_id = v_new_bank_tx_id
          AND type IN ('lbtr_fee', 'transfer_tax')
          AND linked_expense_id IS NOT NULL
      );
    END IF;

    DELETE FROM bank_transactions WHERE id = v_expense.bank_transaction_id;
  END IF;

  IF v_expense.bank_account_id IS NOT NULL THEN
    PERFORM repair_bank_transaction_balances(v_expense.bank_account_id);
  END IF;

  PERFORM repair_bank_transaction_balances(p_bank_account_id);
END;
$function$;

CREATE OR REPLACE FUNCTION public.void_receivable_payment(p_payment_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
    DELETE FROM bank_transactions WHERE id = v_payment.bank_transaction_id;
  END IF;

  PERFORM repair_bank_transaction_balances(v_payment.bank_account_id);
END;
$function$;

DROP FUNCTION IF EXISTS apply_bank_statement_sync(UUID, UUID[], UUID, BOOLEAN);
DROP FUNCTION IF EXISTS check_ledger_integrity();

ALTER TABLE bank_transactions
  DROP COLUMN IF EXISTS statement_import_id,
  DROP COLUMN IF EXISTS statement_import_item_id;

DROP TABLE IF EXISTS bank_statement_import_items;
DROP TABLE IF EXISTS bank_statement_imports;
