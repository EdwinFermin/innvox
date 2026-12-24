-- Migration 030: bank fees are expenses (phase 3).
--
-- LBTR fees and transfer taxes lowered the bank balance but never reached the
-- expenses table, so reports explained less money than the accounts lost.
-- From now on every fee is an expense of type "Comisiones bancarias" whose bank
-- movement keeps its fee type and its link to the parent movement
-- (related_transfer_id). Existing fee rows are backfilled.
--
-- create_expense, transfer_funds, delete_financial_movement,
-- update_expense_account and reverse_transfer are re-created from their latest
-- definitions (028 / 029) with only the fee handling changed.

-- ---------------------------------------------------------------------------
-- 1. Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION bank_fee_expense_type_id()
RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id UUID;
BEGIN
  SELECT id INTO v_id FROM expense_types WHERE name = 'Comisiones bancarias' LIMIT 1;
  IF v_id IS NULL THEN
    INSERT INTO expense_types (name) VALUES ('Comisiones bancarias') RETURNING id INTO v_id;
  END IF;
  RETURN v_id;
END;
$$;

-- Records one fee against an account. With a branch it is a real expense
-- (through create_expense) whose bank movement is re-tagged as the fee type;
-- without one (account not assigned to any branch) it stays a bare movement.
CREATE OR REPLACE FUNCTION record_bank_fee(
  p_branch_id       TEXT,
  p_bank_account_id UUID,
  p_fee_type        TEXT,
  p_amount          NUMERIC,
  p_description     TEXT,
  p_date            TIMESTAMPTZ,
  p_parent_tx_id    UUID,
  p_created_by      UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_expense_id  UUID;
  v_new_balance NUMERIC;
BEGIN
  IF p_fee_type NOT IN ('lbtr_fee', 'transfer_tax') THEN
    RAISE EXCEPTION 'Tipo de comision invalido: %', p_fee_type;
  END IF;

  IF p_branch_id IS NULL THEN
    UPDATE bank_accounts
       SET current_balance = current_balance - p_amount
     WHERE id = p_bank_account_id
    RETURNING current_balance INTO v_new_balance;

    INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, created_by)
    VALUES (gen_random_uuid(), p_bank_account_id, p_fee_type, p_amount, p_description, p_date, v_new_balance, p_parent_tx_id, p_created_by);
    RETURN;
  END IF;

  v_expense_id := create_expense(
    p_branch_id, bank_fee_expense_type_id(), p_amount, p_description, p_date,
    p_bank_account_id, p_created_by, 0, 0);

  UPDATE bank_transactions
     SET type = p_fee_type,
         related_transfer_id = p_parent_tx_id
   WHERE id = (SELECT bank_transaction_id FROM expenses WHERE id = v_expense_id);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_bank_fee(TEXT, UUID, TEXT, NUMERIC, TEXT, TIMESTAMPTZ, UUID, UUID)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. create_expense (base: 028): fees go through record_bank_fee
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION create_expense(
  p_branch_id        TEXT,
  p_expense_type_id  UUID,
  p_amount           NUMERIC,
  p_description      TEXT,
  p_date             TIMESTAMPTZ,
  p_bank_account_id  UUID DEFAULT NULL,
  p_created_by       UUID DEFAULT NULL,
  p_lbtr_fee         NUMERIC DEFAULT 0,
  p_transfer_tax     NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_expense_id     UUID := gen_random_uuid();
  v_bank_tx_id     UUID;
  v_account        bank_accounts%ROWTYPE;
  v_payment_method TEXT;
  v_new_balance    NUMERIC;
  v_total_deduction NUMERIC;
BEGIN
  -- Coalesce NULLs to 0
  p_lbtr_fee     := COALESCE(p_lbtr_fee, 0);
  p_transfer_tax := COALESCE(p_transfer_tax, 0);

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'El monto del gasto debe ser mayor a 0';
  END IF;
  IF p_lbtr_fee < 0 OR p_transfer_tax < 0 THEN
    RAISE EXCEPTION 'Las comisiones no pueden ser negativas';
  END IF;

  IF p_bank_account_id IS NOT NULL THEN
    SELECT * INTO v_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Cuenta bancaria no encontrada'; END IF;

    v_total_deduction := p_amount + p_lbtr_fee + p_transfer_tax;
    IF v_account.current_balance < v_total_deduction THEN
      RAISE EXCEPTION 'Fondos insuficientes en la cuenta';
    END IF;

    v_new_balance    := v_account.current_balance - p_amount;
    v_payment_method := CASE WHEN v_account.account_type = 'petty_cash' THEN 'cash' ELSE 'bank' END;

    UPDATE bank_accounts SET current_balance = v_new_balance WHERE id = p_bank_account_id;

    v_bank_tx_id := gen_random_uuid();
    INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, created_by)
    VALUES (v_bank_tx_id, p_bank_account_id, 'withdrawal', p_amount, p_description, p_date, v_new_balance, p_created_by);
  ELSE
    v_payment_method := 'cash';
  END IF;

  INSERT INTO expenses (id, branch_id, expense_type_id, amount, description, date, payment_method, bank_account_id, bank_transaction_id, created_by)
  VALUES (v_expense_id, p_branch_id, p_expense_type_id, p_amount, p_description, p_date, v_payment_method, p_bank_account_id, v_bank_tx_id, p_created_by);

  IF v_bank_tx_id IS NOT NULL THEN
    UPDATE bank_transactions SET linked_expense_id = v_expense_id WHERE id = v_bank_tx_id;

    -- Fees are expenses of their own, linked to this expense's withdrawal.
    IF p_lbtr_fee > 0 THEN
      PERFORM record_bank_fee(p_branch_id, p_bank_account_id, 'lbtr_fee', p_lbtr_fee,
                              'Comision LBTR - Gasto', p_date, v_bank_tx_id, p_created_by);
    END IF;
    IF p_transfer_tax > 0 THEN
      PERFORM record_bank_fee(p_branch_id, p_bank_account_id, 'transfer_tax', p_transfer_tax,
                              'Impuesto de transferencia - Gasto', p_date, v_bank_tx_id, p_created_by);
    END IF;

    PERFORM repair_bank_transaction_balances(p_bank_account_id);
  END IF;

  RETURN v_expense_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. transfer_funds (base: 028): fees go through record_bank_fee
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION transfer_funds(
  p_source_account_id UUID,
  p_dest_account_id   UUID,
  p_amount            NUMERIC,
  p_description       TEXT DEFAULT NULL,
  p_created_by        UUID DEFAULT NULL,
  p_lbtr_fee          NUMERIC DEFAULT 0,
  p_transfer_tax      NUMERIC DEFAULT 0,
  p_date              TIMESTAMPTZ DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER AS $$
DECLARE
  v_source             bank_accounts%ROWTYPE;
  v_dest               bank_accounts%ROWTYPE;
  v_total_deduction    NUMERIC;
  v_source_new_balance NUMERIC;
  v_dest_new_balance   NUMERIC;
  v_transfer_out_id    UUID := gen_random_uuid();
  v_transfer_in_id     UUID := gen_random_uuid();
  v_now                TIMESTAMPTZ := COALESCE(p_date, NOW());
  v_fee_branch         TEXT;
BEGIN
  -- Coalesce NULLs to 0
  p_lbtr_fee     := COALESCE(p_lbtr_fee, 0);
  p_transfer_tax := COALESCE(p_transfer_tax, 0);

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'El monto de la transferencia debe ser mayor a 0';
  END IF;
  IF p_lbtr_fee < 0 OR p_transfer_tax < 0 THEN
    RAISE EXCEPTION 'Las comisiones no pueden ser negativas';
  END IF;
  IF p_source_account_id = p_dest_account_id THEN
    RAISE EXCEPTION 'La cuenta origen y la cuenta destino deben ser distintas';
  END IF;
  IF v_now > NOW() + INTERVAL '1 day' THEN
    RAISE EXCEPTION 'La fecha de la transferencia no puede estar en el futuro';
  END IF;

  -- Lock both accounts in consistent order to prevent deadlocks
  IF p_source_account_id < p_dest_account_id THEN
    SELECT * INTO v_source FROM bank_accounts WHERE id = p_source_account_id FOR UPDATE;
    SELECT * INTO v_dest   FROM bank_accounts WHERE id = p_dest_account_id   FOR UPDATE;
  ELSE
    SELECT * INTO v_dest   FROM bank_accounts WHERE id = p_dest_account_id   FOR UPDATE;
    SELECT * INTO v_source FROM bank_accounts WHERE id = p_source_account_id FOR UPDATE;
  END IF;

  IF v_source.id IS NULL OR v_dest.id IS NULL THEN
    RAISE EXCEPTION 'Una o ambas cuentas no fueron encontradas';
  END IF;

  IF v_source.currency <> v_dest.currency THEN
    RAISE EXCEPTION 'Las cuentas deben tener la misma moneda (% y %)', v_source.currency, v_dest.currency;
  END IF;

  v_total_deduction := p_amount + p_lbtr_fee + p_transfer_tax;

  IF v_source.current_balance < v_total_deduction THEN
    RAISE EXCEPTION 'Fondos insuficientes en la cuenta origen';
  END IF;

  v_source_new_balance := v_source.current_balance - p_amount;
  v_dest_new_balance   := v_dest.current_balance   + p_amount;

  UPDATE bank_accounts SET current_balance = v_source_new_balance WHERE id = p_source_account_id;
  UPDATE bank_accounts SET current_balance = v_dest_new_balance   WHERE id = p_dest_account_id;

  INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, related_account_id, created_by)
  VALUES
    (v_transfer_out_id, p_source_account_id, 'transfer_out', p_amount, p_description, v_now, v_source_new_balance, v_transfer_in_id,  p_dest_account_id,   p_created_by),
    (v_transfer_in_id,  p_dest_account_id,   'transfer_in',  p_amount, p_description, v_now, v_dest_new_balance,   v_transfer_out_id, p_source_account_id, p_created_by);

  -- Fees are expenses of the source account, linked to the transfer.
  SELECT branch_id INTO v_fee_branch
    FROM bank_account_branches
   WHERE bank_account_id = p_source_account_id
   ORDER BY branch_id
   LIMIT 1;
  v_fee_branch := COALESCE(v_fee_branch, v_source.branch_id);

  IF p_lbtr_fee > 0 THEN
    PERFORM record_bank_fee(v_fee_branch, p_source_account_id, 'lbtr_fee', p_lbtr_fee,
                            'Comision LBTR - Transferencia', v_now, v_transfer_out_id, p_created_by);
  END IF;
  IF p_transfer_tax > 0 THEN
    PERFORM record_bank_fee(v_fee_branch, p_source_account_id, 'transfer_tax', p_transfer_tax,
                            'Impuesto de transferencia - Transferencia', v_now, v_transfer_out_id, p_created_by);
  END IF;

  PERFORM repair_bank_transaction_balances(p_source_account_id);
  PERFORM repair_bank_transaction_balances(p_dest_account_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. delete_financial_movement (base: 029): removes the fee expenses too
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
$$;

-- ---------------------------------------------------------------------------
-- 5. update_expense_account (base: 028): fee expenses follow their parent
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_expense_account(
  p_expense_id UUID,
  p_bank_account_id UUID
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER AS $$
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

    UPDATE bank_statement_import_items
    SET matched_bank_transaction_id = NULL
    WHERE matched_bank_transaction_id = v_expense.bank_transaction_id;

    DELETE FROM bank_transactions WHERE id = v_expense.bank_transaction_id;
  END IF;

  IF v_expense.bank_account_id IS NOT NULL THEN
    PERFORM repair_bank_transaction_balances(v_expense.bank_account_id);
  END IF;

  PERFORM repair_bank_transaction_balances(p_bank_account_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. reverse_transfer (base: 028): removes the fee expenses too
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION reverse_transfer(p_bank_transaction_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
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

  UPDATE bank_statement_import_items
     SET matched_bank_transaction_id = NULL
   WHERE matched_bank_transaction_id IN (
     SELECT id FROM bank_transactions
      WHERE id IN (v_out.id, v_in.id)
         OR (related_transfer_id = v_out.id
             AND bank_account_id = v_out.bank_account_id
             AND type IN ('lbtr_fee', 'transfer_tax'))
   );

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
$$;

-- ---------------------------------------------------------------------------
-- 7. Backfill: give every existing fee movement its expense. Balances are not
-- touched (the fee already lowered the account). The branch comes from the
-- parent expense, else from the account; fees with no branch are left as-is.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_fee        RECORD;
  v_branch_id  TEXT;
  v_expense_id UUID;
  v_type_id    UUID := bank_fee_expense_type_id();
BEGIN
  FOR v_fee IN
    SELECT bt.id, bt.bank_account_id, bt.amount, bt.description, bt.date,
           bt.related_transfer_id, bt.created_by, a.account_type,
           a.branch_id AS account_branch_id
      FROM bank_transactions bt
      JOIN bank_accounts a ON a.id = bt.bank_account_id
     WHERE bt.type IN ('lbtr_fee', 'transfer_tax')
       AND bt.linked_expense_id IS NULL
  LOOP
    v_branch_id := NULL;

    SELECT e.branch_id INTO v_branch_id
      FROM bank_transactions main
      JOIN expenses e ON e.id = main.linked_expense_id
     WHERE main.id = v_fee.related_transfer_id;

    IF v_branch_id IS NULL THEN
      SELECT branch_id INTO v_branch_id
        FROM bank_account_branches
       WHERE bank_account_id = v_fee.bank_account_id
       ORDER BY branch_id
       LIMIT 1;
    END IF;

    v_branch_id := COALESCE(v_branch_id, v_fee.account_branch_id);
    CONTINUE WHEN v_branch_id IS NULL;

    v_expense_id := gen_random_uuid();
    INSERT INTO expenses (id, branch_id, expense_type_id, amount, description, date, payment_method, bank_account_id, bank_transaction_id, created_by)
    VALUES (v_expense_id, v_branch_id, v_type_id, v_fee.amount, v_fee.description, v_fee.date,
            CASE WHEN v_fee.account_type = 'petty_cash' THEN 'cash' ELSE 'bank' END,
            v_fee.bank_account_id, v_fee.id, v_fee.created_by);

    UPDATE bank_transactions SET linked_expense_id = v_expense_id WHERE id = v_fee.id;
  END LOOP;
END;
$$;
