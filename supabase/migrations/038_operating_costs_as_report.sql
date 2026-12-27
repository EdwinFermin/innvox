-- Migration 038: operating costs become a report.
--
-- Nobody acted on the scheduled alerts, so they are gone. An operating cost is
-- now a catalog entry: an expense is recorded from it on demand and stays
-- linked to it, which is what the report reads.
--
--   1. expenses.operating_cost_id links an expense to its operating cost.
--   2. create_operating_cost_expense records that expense.
--   3. delete_financial_movement (base: 036) no longer reopens an alert.
--   4. The alert functions, table and counter are dropped.

-- ---------------------------------------------------------------------------
-- 1. Schema. Expenses already created from an alert keep their cost.
-- ---------------------------------------------------------------------------
ALTER TABLE expenses
  ADD COLUMN IF NOT EXISTS operating_cost_id UUID REFERENCES operating_costs(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_expenses_operating_cost
  ON expenses(operating_cost_id) WHERE operating_cost_id IS NOT NULL;

DO $$
BEGIN
  IF to_regclass('public.operating_cost_alerts') IS NOT NULL THEN
    UPDATE expenses e
       SET operating_cost_id = a.operating_cost_id
      FROM operating_cost_alerts a
     WHERE a.linked_expense_id = e.id
       AND e.operating_cost_id IS NULL;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. create_operating_cost_expense
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION create_operating_cost_expense(
  p_operating_cost_id UUID,
  p_amount            NUMERIC,
  p_date              TIMESTAMPTZ,
  p_bank_account_id   UUID,
  p_description       TEXT DEFAULT NULL,
  p_created_by        UUID DEFAULT NULL,
  p_lbtr_fee          NUMERIC DEFAULT 0,
  p_transfer_tax      NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cost       operating_costs%ROWTYPE;
  v_currency   TEXT;
  v_expense_id UUID;
BEGIN
  SELECT * INTO v_cost FROM operating_costs WHERE id = p_operating_cost_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El costo operativo no existe';
  END IF;
  IF p_bank_account_id IS NULL THEN
    RAISE EXCEPTION 'Selecciona la cuenta de la que sale el gasto';
  END IF;
  IF NOT v_cost.allows_custom_amount AND p_amount IS DISTINCT FROM v_cost.default_amount THEN
    RAISE EXCEPTION 'Este costo tiene un monto fijo de %', v_cost.default_amount;
  END IF;

  SELECT currency INTO v_currency FROM bank_accounts WHERE id = p_bank_account_id;
  IF v_currency IS DISTINCT FROM v_cost.currency THEN
    RAISE EXCEPTION 'La cuenta debe estar en la misma moneda del costo (%)', v_cost.currency;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bank_accounts a
     WHERE a.id = p_bank_account_id
       AND (a.branch_id = v_cost.branch_id OR EXISTS (
             SELECT 1 FROM bank_account_branches b
              WHERE b.bank_account_id = a.id AND b.branch_id = v_cost.branch_id))
  ) THEN
    RAISE EXCEPTION 'La cuenta no pertenece a la sucursal del costo';
  END IF;

  -- Checks the funds, moves the balance and records the withdrawal and fees.
  v_expense_id := create_expense(v_cost.branch_id, v_cost.expense_type_id, p_amount,
                                 COALESCE(NULLIF(BTRIM(p_description), ''), v_cost.name), p_date,
                                 p_bank_account_id, p_created_by, p_lbtr_fee, p_transfer_tax);

  UPDATE expenses SET operating_cost_id = v_cost.id WHERE id = v_expense_id;

  RETURN v_expense_id;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. delete_financial_movement (base: 036) without the alert bookkeeping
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
-- 4. The alerts go away, whatever signature their functions have.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  v_fn regprocedure;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure
      FROM pg_proc p
     WHERE p.pronamespace = 'public'::regnamespace
       AND p.proname IN ('generate_operating_cost_alerts', 'complete_operating_cost_alert')
  LOOP
    EXECUTE format('DROP FUNCTION %s', v_fn);
  END LOOP;
END;
$$;

DROP TABLE IF EXISTS operating_cost_alerts;

DELETE FROM friendly_id_counters WHERE entity = 'operating_cost_alerts';

REVOKE EXECUTE ON FUNCTION public.create_operating_cost_expense(UUID, NUMERIC, TIMESTAMPTZ, UUID, TEXT, UUID, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
