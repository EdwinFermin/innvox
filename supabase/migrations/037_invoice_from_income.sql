-- Migration 037: an invoice is issued from the income of its payment.
--
-- There is no invoicing module anymore: a client asks for a fiscal receipt and
-- it is issued on the income that recorded the payment.
--
--   1. invoices.income_id links the invoice to its income (one per income).
--   2. generate_ncf takes the receipt type: 'FISCAL' (credito fiscal, config
--      NCF) or 'CONSUMO' (consumidor final, config CF).
--   3. issue_income_invoice assigns the NCF and creates the invoice atomically.
--   4. An income with an issued invoice cannot be deleted.

-- ---------------------------------------------------------------------------
-- 1. Schema
-- ---------------------------------------------------------------------------
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS income_id UUID REFERENCES incomes(id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_income_id
  ON invoices(income_id) WHERE income_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. generate_ncf (base: 001) per receipt type
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS generate_ncf();

CREATE OR REPLACE FUNCTION generate_ncf(p_invoice_type TEXT DEFAULT 'FISCAL')
RETURNS TEXT
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_key         TEXT;
  v_config      JSONB;
  v_released    TEXT;
  v_last        TEXT;
  v_next        TEXT;
  v_range_start TEXT;
  v_range_end   TEXT;
BEGIN
  v_key := CASE p_invoice_type
             WHEN 'FISCAL'  THEN 'NCF'
             WHEN 'CONSUMO' THEN 'CF'
           END;
  IF v_key IS NULL THEN
    RAISE EXCEPTION 'Tipo de comprobante no valido: %', p_invoice_type;
  END IF;

  SELECT value INTO v_config FROM configs WHERE key = v_key FOR UPDATE;

  v_range_start := NULLIF(v_config->>'range_start', '');
  v_range_end   := NULLIF(v_config->>'range_end', '');
  IF v_range_start IS NULL OR v_range_end IS NULL THEN
    RAISE EXCEPTION 'Configura el rango de comprobantes de este tipo antes de emitir la factura';
  END IF;

  -- Released numbers of this sequence go first.
  SELECT ncf_number INTO v_released
    FROM ncf_released_numbers
   WHERE LEFT(ncf_number, 3) = LEFT(v_range_start, 3)
   ORDER BY created_at
   LIMIT 1
   FOR UPDATE;
  IF v_released IS NOT NULL THEN
    DELETE FROM ncf_released_numbers WHERE ncf_number = v_released;
    RETURN v_released;
  END IF;

  v_last := NULLIF(v_config->>'last_assigned', '');

  IF v_last IS NULL THEN
    v_next := v_range_start;
  ELSE
    v_next := increment_sequential_number(v_last);
  END IF;

  IF v_next > v_range_end THEN
    RAISE EXCEPTION 'El rango de comprobantes de este tipo ha sido consumido completamente';
  END IF;

  UPDATE configs
  SET value = jsonb_set(value, '{last_assigned}', to_jsonb(v_next)),
      updated_at = NOW()
  WHERE key = v_key;

  RETURN v_next;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. issue_income_invoice
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION issue_income_invoice(
  p_income_id     UUID,
  p_invoice_id    TEXT,
  p_invoice_type  TEXT,
  p_client_id     TEXT,
  p_description   TEXT,
  p_amount        NUMERIC,
  p_monto_exento  NUMERIC DEFAULT 0,
  p_monto_gravado NUMERIC DEFAULT 0,
  p_itbis         NUMERIC DEFAULT 0,
  p_created_by    UUID DEFAULT NULL
) RETURNS invoices
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_invoice invoices%ROWTYPE;
BEGIN
  PERFORM 1 FROM incomes WHERE id = p_income_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'El ingreso no existe';
  END IF;

  IF EXISTS (SELECT 1 FROM invoices WHERE income_id = p_income_id) THEN
    RAISE EXCEPTION 'Este ingreso ya tiene una factura emitida';
  END IF;
  IF p_client_id IS NULL THEN
    RAISE EXCEPTION 'El cliente es obligatorio';
  END IF;
  IF p_amount IS NULL OR p_amount < 0 THEN
    RAISE EXCEPTION 'El monto de la factura no es valido';
  END IF;

  INSERT INTO invoices (id, invoice_type, ncf, client_id, description, amount, monto_exento, monto_gravado, itbis, income_id, user_id, created_by)
  VALUES (p_invoice_id, p_invoice_type, generate_ncf(p_invoice_type), p_client_id, p_description, p_amount,
          COALESCE(p_monto_exento, 0), COALESCE(p_monto_gravado, 0), COALESCE(p_itbis, 0),
          p_income_id, p_created_by, p_created_by)
  RETURNING * INTO v_invoice;

  RETURN v_invoice;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. An invoiced income stays until its invoice is voided.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION prevent_invoiced_income_delete()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_ncf TEXT;
BEGIN
  SELECT ncf INTO v_ncf FROM invoices WHERE income_id = OLD.id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Este ingreso tiene una factura emitida (NCF %): anulala antes de eliminarlo', v_ncf;
  END IF;
  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS prevent_invoiced_income_delete ON incomes;
CREATE TRIGGER prevent_invoiced_income_delete
  BEFORE DELETE ON incomes
  FOR EACH ROW
  EXECUTE FUNCTION prevent_invoiced_income_delete();

REVOKE EXECUTE ON FUNCTION public.generate_ncf(TEXT),
                           public.issue_income_invoice(UUID, TEXT, TEXT, TEXT, TEXT, NUMERIC, NUMERIC, NUMERIC, NUMERIC, UUID),
                           public.prevent_invoiced_income_delete()
  FROM PUBLIC, anon, authenticated;
