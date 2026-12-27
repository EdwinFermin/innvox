-- Migration 036: close the remaining ledger gaps.
--
--   1. A fee expense cannot be deleted on its own: it goes with the transfer
--      or expense it was charged with.
--   2. Deleting an income checks the account still holds the money.
--   3. Every withdrawal says where the money went: withdraw_funds records it
--      as an expense or as a receivable, never as a bare movement.
--   4. reverse_bank_movement undoes any deposit, withdrawal or adjustment
--      (transfers keep going through reverse_transfer).
--   5. A deferred constraint trigger rejects any transaction that leaves an
--      account balance different from the sum of its movements.

-- ---------------------------------------------------------------------------
-- 0. The guard of section 5 can only be installed on a consistent ledger.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_broken TEXT;
BEGIN
  SELECT string_agg(format('%s (balance %s, movimientos %s)', a.account_name, a.current_balance, COALESCE(s.total, 0)), '; ')
    INTO v_broken
    FROM bank_accounts a
    LEFT JOIN (
      SELECT bank_account_id,
             SUM(CASE
                   WHEN type IN ('deposit', 'transfer_in') THEN amount
                   WHEN type IN ('withdrawal', 'transfer_out', 'lbtr_fee', 'transfer_tax') THEN -amount
                   WHEN type = 'adjustment' THEN amount
                   ELSE 0
                 END) AS total
        FROM bank_transactions
       GROUP BY bank_account_id
    ) s ON s.bank_account_id = a.id
   WHERE a.current_balance <> COALESCE(s.total, 0);

  IF v_broken IS NOT NULL THEN
    RAISE EXCEPTION 'Cuentas descuadradas, corrigelas antes de aplicar la migracion: %', v_broken;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 1 + 2. delete_financial_movement (base: 034) + fee and funds checks
-- ---------------------------------------------------------------------------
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

    IF EXISTS (
      SELECT 1
        FROM bank_transactions fee
        JOIN bank_transactions parent ON parent.id = fee.related_transfer_id
       WHERE fee.id = v_bank_tx_id
         AND fee.type IN ('lbtr_fee', 'transfer_tax')
    ) THEN
      RAISE EXCEPTION 'Esta comision pertenece a otro movimiento: anula la transferencia o elimina el gasto que la genero';
    END IF;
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
      IF p_kind = 'income' AND v_account.current_balance < v_amount THEN
        RAISE EXCEPTION 'Fondos insuficientes en la cuenta para eliminar el ingreso';
      END IF;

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

-- ---------------------------------------------------------------------------
-- 3. withdraw_funds (base: 022): the withdrawal is an expense or a receivable
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS withdraw_funds(UUID, NUMERIC, TEXT, UUID, BOOLEAN, TEXT, TEXT, TIMESTAMPTZ);

CREATE OR REPLACE FUNCTION withdraw_funds(
  p_bank_account_id       UUID,
  p_amount                NUMERIC,
  p_description           TEXT DEFAULT NULL,
  p_created_by            UUID DEFAULT NULL,
  p_create_receivable     BOOLEAN DEFAULT FALSE,
  p_receivable_client_id  TEXT DEFAULT NULL,
  p_receivable_branch_id  TEXT DEFAULT NULL,
  p_receivable_due_date   TIMESTAMPTZ DEFAULT NULL,
  p_expense_branch_id     TEXT DEFAULT NULL,
  p_expense_type_id       UUID DEFAULT NULL
) RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account     bank_accounts%ROWTYPE;
  v_new_balance NUMERIC;
  v_tx_id       UUID := gen_random_uuid();
  v_client_name TEXT;
BEGIN
  IF p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'El monto del retiro debe ser mayor a 0'; END IF;

  SELECT * INTO v_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cuenta bancaria no encontrada'; END IF;

  IF NOT COALESCE(p_create_receivable, FALSE) THEN
    IF p_expense_branch_id IS NULL OR p_expense_type_id IS NULL THEN
      RAISE EXCEPTION 'El retiro debe registrarse como gasto (sucursal y tipo) o como cuenta por cobrar';
    END IF;
    IF v_account.branch_id IS DISTINCT FROM p_expense_branch_id AND NOT EXISTS (
      SELECT 1 FROM bank_account_branches
       WHERE bank_account_id = p_bank_account_id AND branch_id = p_expense_branch_id
    ) THEN
      RAISE EXCEPTION 'La cuenta no pertenece a la sucursal seleccionada';
    END IF;

    -- Checks the funds, moves the balance and records the withdrawal.
    PERFORM create_expense(p_expense_branch_id, p_expense_type_id, p_amount, p_description, NOW(),
                           p_bank_account_id, p_created_by, 0, 0);
    RETURN;
  END IF;

  IF v_account.current_balance < p_amount THEN RAISE EXCEPTION 'Fondos insuficientes en la cuenta'; END IF;
  IF p_receivable_client_id IS NULL THEN RAISE EXCEPTION 'Cliente requerido para la cuenta por cobrar'; END IF;

  v_new_balance := v_account.current_balance - p_amount;
  UPDATE bank_accounts SET current_balance = v_new_balance WHERE id = p_bank_account_id;

  INSERT INTO bank_transactions (id, bank_account_id, type, amount, description, date, balance_after, created_by)
  VALUES (v_tx_id, p_bank_account_id, 'withdrawal', p_amount, p_description, NOW(), v_new_balance, p_created_by);

  SELECT name INTO v_client_name FROM clients WHERE id = p_receivable_client_id;
  INSERT INTO receivables (id, branch_id, client_id, name, amount, due_date, description, status, paid_amount, source_bank_transaction_id, created_by)
  VALUES (gen_random_uuid(), p_receivable_branch_id, p_receivable_client_id, COALESCE(v_client_name, 'Cliente'),
          p_amount, COALESCE(p_receivable_due_date, NOW()), p_description, 'pendiente', 0, v_tx_id, p_created_by);

  PERFORM repair_bank_transaction_balances(p_bank_account_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. reverse_bank_movement: undo a deposit, withdrawal or adjustment.
-- A movement backed by an income, an expense or a collection is undone through
-- it, so whatever it settled is restored too.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION reverse_bank_movement(p_bank_transaction_id UUID)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tx         bank_transactions%ROWTYPE;
  v_account    bank_accounts%ROWTYPE;
  v_payment_id UUID;
  v_delta      NUMERIC;
BEGIN
  SELECT * INTO v_tx FROM bank_transactions WHERE id = p_bank_transaction_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El movimiento no existe o ya fue anulado';
  END IF;

  IF v_tx.type IN ('transfer_in', 'transfer_out') THEN
    PERFORM reverse_transfer(v_tx.id);
    RETURN;
  END IF;
  IF v_tx.type IN ('lbtr_fee', 'transfer_tax') THEN
    RAISE EXCEPTION 'Las comisiones se anulan junto con el movimiento que las genero';
  END IF;

  IF EXISTS (SELECT 1 FROM incomes WHERE id = v_tx.linked_income_id) THEN
    PERFORM delete_financial_movement('income', v_tx.linked_income_id);
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM expenses WHERE id = v_tx.linked_expense_id) THEN
    PERFORM delete_financial_movement('expense', v_tx.linked_expense_id);
    RETURN;
  END IF;

  -- Neutral collection of a withdrawal-born receivable.
  SELECT id INTO v_payment_id FROM receivable_payments WHERE bank_transaction_id = v_tx.id LIMIT 1;
  IF v_payment_id IS NOT NULL THEN
    PERFORM void_receivable_payment(v_payment_id);
    RETURN;
  END IF;

  SELECT * INTO v_account FROM bank_accounts WHERE id = v_tx.bank_account_id FOR UPDATE;

  -- Re-check under the account lock: a concurrent reversal may have won.
  SELECT * INTO v_tx FROM bank_transactions WHERE id = p_bank_transaction_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El movimiento no existe o ya fue anulado';
  END IF;

  -- The withdrawal lent the money out: the receivable goes with it.
  IF EXISTS (
    SELECT 1 FROM receivables r
     WHERE r.source_bank_transaction_id = v_tx.id
       AND (r.paid_amount > 0 OR EXISTS (SELECT 1 FROM receivable_payments p WHERE p.receivable_id = r.id))
  ) THEN
    RAISE EXCEPTION 'La cuenta por cobrar de este retiro ya tiene cobros: anulalos primero';
  END IF;
  DELETE FROM receivables WHERE source_bank_transaction_id = v_tx.id;

  v_delta := CASE WHEN v_tx.type = 'withdrawal' THEN v_tx.amount ELSE -v_tx.amount END;

  IF v_delta < 0 AND v_account.current_balance + v_delta < 0 THEN
    RAISE EXCEPTION 'Fondos insuficientes en la cuenta para anular el movimiento';
  END IF;

  UPDATE bank_accounts
     SET current_balance = current_balance + v_delta
   WHERE id = v_tx.bank_account_id;

  DELETE FROM bank_transactions WHERE id = v_tx.id;

  PERFORM repair_bank_transaction_balances(v_tx.bank_account_id);
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Balance guard. Checked at commit, so the functions above may update the
-- balance and the movements in any order inside their transaction.
-- balance_after is not watched: repair_bank_transaction_balances rewrites it.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_bank_account_balanced()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ids        UUID[];
  v_account_id UUID;
  v_name       TEXT;
  v_balance    NUMERIC;
  v_total      NUMERIC;
BEGIN
  IF TG_TABLE_NAME = 'bank_accounts' THEN
    v_ids := ARRAY[NEW.id];
  ELSIF TG_OP = 'INSERT' THEN
    v_ids := ARRAY[NEW.bank_account_id];
  ELSIF TG_OP = 'DELETE' THEN
    v_ids := ARRAY[OLD.bank_account_id];
  ELSE
    v_ids := ARRAY[OLD.bank_account_id, NEW.bank_account_id];
  END IF;

  FOREACH v_account_id IN ARRAY v_ids LOOP
    SELECT account_name, current_balance INTO v_name, v_balance
      FROM bank_accounts WHERE id = v_account_id;
    CONTINUE WHEN NOT FOUND;

    SELECT COALESCE(SUM(CASE
             WHEN type IN ('deposit', 'transfer_in') THEN amount
             WHEN type IN ('withdrawal', 'transfer_out', 'lbtr_fee', 'transfer_tax') THEN -amount
             WHEN type = 'adjustment' THEN amount
             ELSE 0
           END), 0)
      INTO v_total
      FROM bank_transactions
     WHERE bank_account_id = v_account_id;

    IF v_balance <> v_total THEN
      RAISE EXCEPTION 'Operacion cancelada: dejaria descuadrada la cuenta % (balance %, los movimientos suman %)',
        v_name, v_balance, v_total;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS bank_transactions_balanced ON bank_transactions;
CREATE CONSTRAINT TRIGGER bank_transactions_balanced
  AFTER INSERT OR DELETE OR UPDATE OF amount, type, bank_account_id ON bank_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_bank_account_balanced();

DROP TRIGGER IF EXISTS bank_accounts_balanced ON bank_accounts;
CREATE CONSTRAINT TRIGGER bank_accounts_balanced
  AFTER INSERT OR UPDATE OF current_balance ON bank_accounts
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_bank_account_balanced();

REVOKE EXECUTE ON FUNCTION public.withdraw_funds(UUID, NUMERIC, TEXT, UUID, BOOLEAN, TEXT, TEXT, TIMESTAMPTZ, TEXT, UUID),
                           public.reverse_bank_movement(UUID),
                           public.assert_bank_account_balanced()
  FROM PUBLIC, anon, authenticated;
