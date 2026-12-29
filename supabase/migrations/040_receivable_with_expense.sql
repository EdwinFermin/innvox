-- Migration 040: a receivable can be created together with an expense.
--
-- Covers money paid on behalf of a client: it leaves an account as an expense
-- and the client owes it. The collection is still an income (unlike a
-- withdrawal-born receivable), so both sides offset each other.
--
--   1. receivables.source_expense_id links the receivable to its expense.
--   2. create_receivable_with_expense records both atomically.

-- ---------------------------------------------------------------------------
-- 1. Schema. Deleting the expense keeps the receivable.
-- ---------------------------------------------------------------------------
ALTER TABLE receivables
  ADD COLUMN IF NOT EXISTS source_expense_id UUID REFERENCES expenses(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_receivables_source_expense
  ON receivables(source_expense_id) WHERE source_expense_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. create_receivable_with_expense
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION create_receivable_with_expense(
  p_branch_id       TEXT,
  p_client_id       TEXT,
  p_name            TEXT,
  p_amount          NUMERIC,
  p_due_date        TIMESTAMPTZ,
  p_description     TEXT,
  p_status          TEXT,
  p_expense_type_id UUID,
  p_bank_account_id UUID,
  p_expense_date    TIMESTAMPTZ,
  p_created_by      UUID DEFAULT NULL,
  p_lbtr_fee        NUMERIC DEFAULT 0,
  p_transfer_tax    NUMERIC DEFAULT 0
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_account       bank_accounts%ROWTYPE;
  v_receivable_id UUID := gen_random_uuid();
  v_friendly_id   TEXT;
  v_expense_id    UUID;
BEGIN
  IF p_branch_id IS NULL THEN RAISE EXCEPTION 'La sucursal es obligatoria'; END IF;
  IF p_client_id IS NULL THEN RAISE EXCEPTION 'El cliente es obligatorio'; END IF;
  IF p_expense_type_id IS NULL THEN RAISE EXCEPTION 'El tipo de gasto es obligatorio'; END IF;
  IF LOWER(p_status) = 'pagado' THEN
    RAISE EXCEPTION 'Una cuenta por cobrar con gasto no puede crearse pagada: registra el cobro';
  END IF;

  SELECT * INTO v_account FROM bank_accounts WHERE id = p_bank_account_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Selecciona la cuenta de la que sale el gasto'; END IF;
  IF NOT v_account.is_active THEN RAISE EXCEPTION 'La cuenta financiera no esta activa'; END IF;
  -- Receivables have no currency of their own: they are in DOP.
  IF v_account.currency IS DISTINCT FROM 'DOP' THEN
    RAISE EXCEPTION 'La cuenta debe estar en pesos (DOP)';
  END IF;
  IF v_account.branch_id IS DISTINCT FROM p_branch_id AND NOT EXISTS (
    SELECT 1 FROM bank_account_branches
     WHERE bank_account_id = p_bank_account_id AND branch_id = p_branch_id
  ) THEN
    RAISE EXCEPTION 'La cuenta no pertenece a la sucursal seleccionada';
  END IF;

  INSERT INTO receivables (id, branch_id, client_id, name, amount, paid_amount, due_date, description, status, created_by)
  VALUES (v_receivable_id, p_branch_id, p_client_id, p_name, p_amount, 0, p_due_date, p_description, p_status, p_created_by)
  RETURNING friendly_id INTO v_friendly_id;

  -- Checks the funds, moves the balance and records the withdrawal and fees.
  v_expense_id := create_expense(p_branch_id, p_expense_type_id, p_amount,
                                 CONCAT_WS(' - ', 'Gasto CxC ' || v_friendly_id, NULLIF(BTRIM(p_description), '')),
                                 p_expense_date, p_bank_account_id, p_created_by, p_lbtr_fee, p_transfer_tax);

  UPDATE receivables SET source_expense_id = v_expense_id WHERE id = v_receivable_id;

  RETURN v_receivable_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.create_receivable_with_expense(TEXT, TEXT, TEXT, NUMERIC, TIMESTAMPTZ, TEXT, TEXT, UUID, UUID, TIMESTAMPTZ, UUID, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
