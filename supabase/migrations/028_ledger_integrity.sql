-- Migration 028: ledger integrity (phase 1).
--
-- Closes the gaps that let bank_accounts.current_balance drift away from the
-- movements that explain it:
--
--   1. create_expense: validates amounts and available funds, and links its
--      lbtr_fee / transfer_tax rows to the expense withdrawal through
--      related_transfer_id (same convention transfer_funds already uses).
--   2. delete_financial_movement: reverses the linked fee rows too, and repairs
--      balance_after in the same transaction.
--   3. update_expense_account: moves the linked fee rows with the expense.
--   4. transfer_funds: validates amount, distinct accounts and matching
--      currency; accepts an optional business date.
--   5. reverse_transfer: undoes a transfer (both legs + fees).
--   6. Opening balances become a real movement, so SUM(movements) always
--      equals current_balance. Existing accounts are backfilled.
--   7. Account currency is locked once the account has real movements.
--   8. delete_bank_account: atomic, refuses accounts with history.

-- ---------------------------------------------------------------------------
-- 1. create_expense (base: 022) + validations + linked fee rows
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

    -- LBTR fee: separate transaction from same bank account, linked to the expense withdrawal
    IF p_lbtr_fee > 0 THEN
      v_new_balance := v_new_balance - p_lbtr_fee;
      UPDATE bank_accounts SET current_balance = v_new_balance WHERE id = p_bank_account_id;
      INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, created_by)
      VALUES (gen_random_uuid(), p_bank_account_id, 'lbtr_fee', p_lbtr_fee,
              'Comision LBTR - Gasto', p_date, v_new_balance, v_bank_tx_id, p_created_by);
    END IF;

    -- Transfer tax: separate transaction from same bank account, linked to the expense withdrawal
    IF p_transfer_tax > 0 THEN
      v_new_balance := v_new_balance - p_transfer_tax;
      UPDATE bank_accounts SET current_balance = v_new_balance WHERE id = p_bank_account_id;
      INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, created_by)
      VALUES (gen_random_uuid(), p_bank_account_id, 'transfer_tax', p_transfer_tax,
              'Impuesto de transferencia - Gasto', p_date, v_new_balance, v_bank_tx_id, p_created_by);
    END IF;
  ELSE
    v_payment_method := 'cash';
  END IF;

  INSERT INTO expenses (id, branch_id, expense_type_id, amount, description, date, payment_method, bank_account_id, bank_transaction_id, created_by)
  VALUES (v_expense_id, p_branch_id, p_expense_type_id, p_amount, p_description, p_date, v_payment_method, p_bank_account_id, v_bank_tx_id, p_created_by);

  IF v_bank_tx_id IS NOT NULL THEN
    UPDATE bank_transactions SET linked_expense_id = v_expense_id WHERE id = v_bank_tx_id;
    PERFORM repair_bank_transaction_balances(p_bank_account_id);
  END IF;

  RETURN v_expense_id;
END;
$$;

-- Link pre-existing expense fee rows to their withdrawal. Rows written by the
-- same create_expense call share created_at (transaction start time). Only
-- unambiguous matches are linked; anything else stays as it was.
UPDATE bank_transactions fee
   SET related_transfer_id = main.id
  FROM bank_transactions main
 WHERE fee.type IN ('lbtr_fee', 'transfer_tax')
   AND fee.related_transfer_id IS NULL
   AND main.bank_account_id = fee.bank_account_id
   AND main.created_at = fee.created_at
   AND main.type = 'withdrawal'
   AND main.linked_expense_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1
       FROM bank_transactions other
      WHERE other.bank_account_id = fee.bank_account_id
        AND other.created_at = fee.created_at
        AND other.type = 'withdrawal'
        AND other.linked_expense_id IS NOT NULL
        AND other.id <> main.id
   );

-- ---------------------------------------------------------------------------
-- 2. delete_financial_movement (base: 002) + fee reversal + in-transaction repair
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
    DELETE FROM incomes WHERE id = p_movement_id;
  ELSE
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
-- 3. update_expense_account (base: 003) + move linked fee rows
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
-- 4. transfer_funds (base: 022) + validations + optional business date.
-- The signature changes, so the previous overload is dropped first (PostgREST
-- cannot disambiguate overloads that differ only by a defaulted argument).
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS transfer_funds(UUID, UUID, NUMERIC, TEXT, UUID, NUMERIC, NUMERIC);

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

  -- LBTR fee: separate withdrawal from source account
  IF p_lbtr_fee > 0 THEN
    v_source_new_balance := v_source_new_balance - p_lbtr_fee;
    UPDATE bank_accounts SET current_balance = v_source_new_balance WHERE id = p_source_account_id;
    INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, created_by)
    VALUES (gen_random_uuid(), p_source_account_id, 'lbtr_fee', p_lbtr_fee,
            'Comision LBTR - Transferencia', v_now, v_source_new_balance, v_transfer_out_id, p_created_by);
  END IF;

  -- Transfer tax: separate withdrawal from source account
  IF p_transfer_tax > 0 THEN
    v_source_new_balance := v_source_new_balance - p_transfer_tax;
    UPDATE bank_accounts SET current_balance = v_source_new_balance WHERE id = p_source_account_id;
    INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, related_transfer_id, created_by)
    VALUES (gen_random_uuid(), p_source_account_id, 'transfer_tax', p_transfer_tax,
            'Impuesto de transferencia - Transferencia', v_now, v_source_new_balance, v_transfer_out_id, p_created_by);
  END IF;

  PERFORM repair_bank_transaction_balances(p_source_account_id);
  PERFORM repair_bank_transaction_balances(p_dest_account_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. reverse_transfer: undo a transfer created by transfer_funds.
-- Accepts either leg. Removes both legs and the fee rows, and restores both
-- balances, mirroring how delete_financial_movement undoes income/expense.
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
-- 6. Opening balance as a movement.
-- An account created with a balance gets an 'adjustment' row for it, so the
-- balance is always explained by the account's own movements.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION record_bank_account_opening_balance()
RETURNS TRIGGER
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.current_balance <> 0 THEN
    INSERT INTO bank_transactions (bank_account_id, type, amount, description, date, balance_after, created_by)
    VALUES (NEW.id, 'adjustment', NEW.current_balance, 'Balance inicial', NEW.created_at, NEW.current_balance, NEW.created_by);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS record_bank_account_opening_balance ON bank_accounts;
CREATE TRIGGER record_bank_account_opening_balance
  AFTER INSERT ON bank_accounts
  FOR EACH ROW
  EXECUTE FUNCTION record_bank_account_opening_balance();

-- Backfill: for every existing account whose movements do not add up to its
-- balance, record the difference as an opening row dated just before its first
-- movement. current_balance is NOT changed. Idempotent (the difference is 0 on
-- a second run).
INSERT INTO bank_transactions (bank_account_id, type, amount, description, date, balance_after, created_by)
SELECT a.id,
       'adjustment',
       a.current_balance - COALESCE(s.total, 0),
       'Balance de apertura (regularizacion)',
       LEAST(a.created_at, COALESCE(s.first_date, a.created_at)) - INTERVAL '1 second',
       a.current_balance - COALESCE(s.total, 0),
       a.created_by
  FROM bank_accounts a
  LEFT JOIN (
    SELECT bank_account_id,
           MIN(date) AS first_date,
           SUM(CASE
                 WHEN type IN ('deposit', 'transfer_in') THEN amount
                 WHEN type IN ('withdrawal', 'transfer_out', 'lbtr_fee', 'transfer_tax') THEN -amount
                 WHEN type = 'adjustment' THEN amount
                 ELSE 0
               END) AS total
      FROM bank_transactions
     GROUP BY bank_account_id
  ) s ON s.bank_account_id = a.id
 WHERE ROUND(a.current_balance - COALESCE(s.total, 0), 2) <> 0;

SELECT repair_bank_transaction_balances(id) FROM bank_accounts;

-- ---------------------------------------------------------------------------
-- 7. Lock the currency of an account that already has real movements.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION prevent_bank_account_currency_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW.currency IS DISTINCT FROM OLD.currency AND EXISTS (
    SELECT 1 FROM bank_transactions
     WHERE bank_account_id = OLD.id AND type <> 'adjustment'
  ) THEN
    RAISE EXCEPTION 'No se puede cambiar la moneda de una cuenta con movimientos';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS prevent_bank_account_currency_change ON bank_accounts;
CREATE TRIGGER prevent_bank_account_currency_change
  BEFORE UPDATE OF currency ON bank_accounts
  FOR EACH ROW
  EXECUTE FUNCTION prevent_bank_account_currency_change();

-- ---------------------------------------------------------------------------
-- 8. delete_bank_account: atomic delete that refuses accounts with history.
-- An account with only opening/adjustment rows can still be removed.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION delete_bank_account(p_bank_account_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  PERFORM 1 FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Cuenta bancaria no encontrada';
  END IF;

  IF EXISTS (
    SELECT 1 FROM bank_transactions
     WHERE bank_account_id = p_bank_account_id AND type <> 'adjustment'
  ) THEN
    RAISE EXCEPTION 'La cuenta tiene movimientos registrados. Desactivala en lugar de eliminarla';
  END IF;

  BEGIN
    DELETE FROM bank_transactions WHERE bank_account_id = p_bank_account_id;
    DELETE FROM bank_accounts WHERE id = p_bank_account_id;
  EXCEPTION WHEN foreign_key_violation THEN
    RAISE EXCEPTION 'La cuenta tiene registros asociados. Desactivala en lugar de eliminarla';
  END;
END;
$$;
