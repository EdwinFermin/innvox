-- ============================================================================
-- Migration 027: WhatsApp accounting bot (wa_*)
--
-- State for the Twilio WhatsApp bot that registers movements from bank
-- receipt screenshots. Pending/unclassified receipts live in wa_receipts,
-- OUTSIDE the ledger; real movements are created via the existing RPCs
-- (create_income / create_expense / transfer_funds).
--
-- Includes two RPCs:
--   * wa_register_movement  — dedupe re-check + movement creation in ONE
--     transaction, serialized with pg_advisory_xact_lock (concurrent same-
--     photo sends race otherwise).
--   * wa_replace_movement   — atomic correction (delete + repair + recreate);
--     a crash between delete and create would otherwise silently lose the
--     movement from the ledger.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tables
-- ----------------------------------------------------------------------------

-- Every inbound Twilio message (photos and correction texts).
-- twilio_message_sid UNIQUE is the idempotency key: insert atomically and
-- catch the 23505 (never check-then-insert; webhook retries race).
CREATE TABLE IF NOT EXISTS wa_inbound_messages (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  twilio_message_sid TEXT NOT NULL UNIQUE,
  from_phone         TEXT NOT NULL,
  message_type       TEXT NOT NULL CHECK (message_type IN ('image', 'text', 'other')),
  body               TEXT,
  replied_to_sid     TEXT,
  received_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Lifecycle of each receipt photo. Unclassified/pending rows live here,
-- outside the accounting ledger. updated_at is app-managed on every
-- transition (optimistic guard: UPDATE ... WHERE status = expected).
CREATE TABLE IF NOT EXISTS wa_receipts (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  inbound_message_id      UUID NOT NULL REFERENCES wa_inbound_messages(id),
  twilio_message_sid      TEXT NOT NULL UNIQUE,
  sender_phone            TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'received' CHECK (status IN (
                            'received', 'stored', 'extracted', 'unclassified',
                            'registered',
                            'rejected_duplicate_image', 'rejected_not_receipt', 'rejected_illegible',
                            'extraction_failed_transient', 'extraction_failed',
                            'registration_failed', 'correcting', 'deleted', 'superseded')),
  image_storage_path      TEXT,
  image_phash             TEXT CHECK (image_phash IS NULL OR image_phash ~ '^[0-9a-f]{16}$'),
  extraction              JSONB,
  classification          TEXT CHECK (classification IN ('income', 'expense', 'transfer')),
  matched_account_id      UUID REFERENCES bank_accounts(id),
  matched_dest_account_id UUID REFERENCES bank_accounts(id),
  income_id               UUID REFERENCES incomes(id) ON DELETE SET NULL,
  expense_id              UUID REFERENCES expenses(id) ON DELETE SET NULL,
  transfer_out_tx_id      UUID REFERENCES bank_transactions(id) ON DELETE SET NULL,
  business_dupe_of        UUID REFERENCES wa_receipts(id),
  error_detail            TEXT,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS wa_receipts_phash_idx
  ON wa_receipts (image_phash) WHERE image_phash IS NOT NULL;
CREATE INDEX IF NOT EXISTS wa_receipts_account_created_idx
  ON wa_receipts (matched_account_id, created_at) WHERE status = 'registered';
CREATE INDEX IF NOT EXISTS wa_receipts_status_idx
  ON wa_receipts (status, created_at);

-- Every outbound bot message. Needed to resolve OriginalRepliedMessageSid
-- back to a receipt (each re-sent summary gets a new SID; all map back).
CREATE TABLE IF NOT EXISTS wa_outbound_messages (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id         UUID REFERENCES wa_receipts(id),
  twilio_message_sid TEXT NOT NULL UNIQUE,
  to_phone           TEXT NOT NULL,
  kind               TEXT NOT NULL CHECK (kind IN (
                       'summary', 'unclassified_notice', 'dupe_notice',
                       'error_notice', 'correction_ack', 'clarification_request', 'help')),
  used_template      BOOLEAN NOT NULL DEFAULT FALSE,
  body               TEXT,
  sent_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS wa_outbound_messages_receipt_idx
  ON wa_outbound_messages (receipt_id, kind);

-- Correction audit trail. status='awaiting_confirmation' persists a proposed
-- patch until the partner confirms (low-confidence clarification flow).
CREATE TABLE IF NOT EXISTS wa_corrections (
  id                        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id                UUID NOT NULL REFERENCES wa_receipts(id),
  inbound_message_id        UUID NOT NULL REFERENCES wa_inbound_messages(id),
  patch                     JSONB NOT NULL,
  status                    TEXT NOT NULL DEFAULT 'applied' CHECK (status IN (
                              'applied', 'rejected', 'awaiting_confirmation', 'expired')),
  clarification_outbound_id UUID REFERENCES wa_outbound_messages(id),
  detail                    TEXT,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS wa_corrections_receipt_idx
  ON wa_corrections (receipt_id, status);

-- Service-role-only access (same pattern as apple_wallet_devices in 026):
-- RLS enabled with no policies blocks PostgREST access via the anon key;
-- the bot uses the service role, which bypasses RLS.
ALTER TABLE wa_inbound_messages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_receipts          ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_outbound_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE wa_corrections       ENABLE ROW LEVEL SECURITY;

-- Catch-all movement types for bot-created records (correctable later).
-- friendly_id is filled by the assign_friendly_id trigger from migration 004.
INSERT INTO income_types (name)
  SELECT 'WhatsApp' WHERE NOT EXISTS (SELECT 1 FROM income_types WHERE name = 'WhatsApp');
INSERT INTO expense_types (name)
  SELECT 'WhatsApp' WHERE NOT EXISTS (SELECT 1 FROM expense_types WHERE name = 'WhatsApp');

-- ----------------------------------------------------------------------------
-- 2. wa_register_movement
--
-- Atomic critical section for registration. Serialized with a global advisory
-- lock (volume is a few photos/day): re-runs both dedupe checks right before
-- creating the movement, so the same photo sent concurrently by both partners
-- (distinct MessageSids) cannot register twice.
--
-- result values: 'registered' | 'duplicate_image' | 'stale_status'
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa_register_movement(
  p_receipt_id      UUID,
  p_kind            TEXT,                    -- 'income' | 'expense' | 'transfer'
  p_branch_id       TEXT DEFAULT NULL,       -- required for income/expense
  p_type_id         UUID DEFAULT NULL,       -- income_type/expense_type; NULL for transfer
  p_amount          NUMERIC DEFAULT NULL,
  p_description     TEXT DEFAULT NULL,
  p_date            TIMESTAMPTZ DEFAULT NULL,
  p_bank_account_id UUID DEFAULT NULL,       -- income: own dest; expense/transfer: own source
  p_dest_account_id UUID DEFAULT NULL,       -- transfer only: own dest
  p_created_by      UUID DEFAULT NULL,
  p_phash_threshold INT DEFAULT 6
) RETURNS TABLE (
  result              TEXT,
  movement_id         UUID,
  movement_friendly_id TEXT,
  dupe_of_receipt_id  UUID
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_receipt     wa_receipts%ROWTYPE;
  v_dupe_img_id UUID;
  v_dupe_of     UUID;
  v_reference   TEXT;
  v_movement    UUID;
  v_friendly    TEXT;
  v_tx_id       UUID;
BEGIN
  IF p_kind NOT IN ('income', 'expense', 'transfer') THEN
    RAISE EXCEPTION 'Tipo de movimiento invalido: %', p_kind;
  END IF;

  -- Global serialization of dedupe -> register (released on commit/rollback).
  PERFORM pg_advisory_xact_lock(hashtext('wa_register_movement'));

  SELECT * INTO v_receipt FROM wa_receipts WHERE id = p_receipt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Comprobante no encontrado: %', p_receipt_id;
  END IF;

  IF v_receipt.status NOT IN ('extracted', 'unclassified', 'correcting') THEN
    RETURN QUERY SELECT 'stale_status'::TEXT, NULL::UUID, NULL::TEXT, NULL::UUID;
    RETURN;
  END IF;

  -- D8a re-check under the lock: strong perceptual-hash match against
  -- successful or in-flight receipts only (failed states are retries,
  -- handled by the app before reaching this function).
  IF v_receipt.image_phash IS NOT NULL THEN
    SELECT r.id INTO v_dupe_img_id
      FROM wa_receipts r
     WHERE r.id <> p_receipt_id
       AND r.image_phash IS NOT NULL
       AND r.status IN ('extracted', 'unclassified', 'registered', 'correcting')
       AND r.created_at >= NOW() - INTERVAL '90 days'
       AND bit_count((('x' || r.image_phash)::bit(64)) # (('x' || v_receipt.image_phash)::bit(64))) <= p_phash_threshold
     ORDER BY r.created_at ASC
     LIMIT 1;

    IF v_dupe_img_id IS NOT NULL THEN
      UPDATE wa_receipts
         SET status = 'rejected_duplicate_image',
             business_dupe_of = v_dupe_img_id,
             error_detail = 'phash match with receipt ' || v_dupe_img_id,
             updated_at = NOW()
       WHERE id = p_receipt_id;
      RETURN QUERY SELECT 'duplicate_image'::TEXT, NULL::UUID, NULL::TEXT, v_dupe_img_id;
      RETURN;
    END IF;
  END IF;

  -- D8b: business duplicate (same amount + receipt date + account, matching
  -- reference when both have one) within 48h. WARNING only, never a discard.
  v_reference := v_receipt.extraction ->> 'reference_number';
  SELECT r.id INTO v_dupe_of
    FROM wa_receipts r
   WHERE r.id <> p_receipt_id
     AND r.status = 'registered'
     AND r.matched_account_id = p_bank_account_id
     AND (r.extraction ->> 'amount')::NUMERIC = p_amount
     AND (r.extraction ->> 'date') = (v_receipt.extraction ->> 'date')
     AND r.created_at >= NOW() - INTERVAL '48 hours'
     AND (v_reference IS NULL
          OR (r.extraction ->> 'reference_number') IS NULL
          OR (r.extraction ->> 'reference_number') = v_reference)
   ORDER BY r.created_at DESC
   LIMIT 1;

  IF p_kind = 'income' THEN
    v_movement := create_income(p_branch_id, p_type_id, p_amount, p_description, p_date, p_bank_account_id, p_created_by);
    -- Ledger-level idempotency: UNIQUE (external_source, external_ref) from 014.
    UPDATE incomes
       SET external_source = 'whatsapp', external_ref = v_receipt.twilio_message_sid
     WHERE id = v_movement;
    SELECT friendly_id INTO v_friendly FROM incomes WHERE id = v_movement;
    UPDATE wa_receipts
       SET income_id = v_movement, expense_id = NULL, transfer_out_tx_id = NULL
     WHERE id = p_receipt_id;

  ELSIF p_kind = 'expense' THEN
    -- Fees/taxes are NEVER passed from the bot: fee bank_transactions are
    -- unlinked and irreversible by delete_financial_movement, which would
    -- corrupt balances on correction. Extracted tax stays in extraction/description.
    v_movement := create_expense(p_branch_id, p_type_id, p_amount, p_description, p_date, p_bank_account_id, p_created_by, 0, 0);
    SELECT friendly_id INTO v_friendly FROM expenses WHERE id = v_movement;
    UPDATE wa_receipts
       SET expense_id = v_movement, income_id = NULL, transfer_out_tx_id = NULL
     WHERE id = p_receipt_id;

  ELSE -- transfer
    IF p_dest_account_id IS NULL THEN
      RAISE EXCEPTION 'Cuenta destino requerida para transferencias';
    END IF;
    PERFORM transfer_funds(p_bank_account_id, p_dest_account_id, p_amount, p_description, p_created_by, 0, 0);
    -- transfer_funds RETURNS VOID: recover the transfer_out row created in
    -- THIS transaction (created_at = NOW() is stable within the transaction).
    SELECT bt.id, bt.friendly_id INTO v_tx_id, v_friendly
      FROM bank_transactions bt
     WHERE bt.bank_account_id = p_bank_account_id
       AND bt.type = 'transfer_out'
       AND bt.created_at = NOW()
       AND bt.description IS NOT DISTINCT FROM p_description
     ORDER BY bt.id
     LIMIT 1;
    IF v_tx_id IS NULL THEN
      RAISE EXCEPTION 'No se pudo enlazar la transferencia creada';
    END IF;
    v_movement := v_tx_id;
    UPDATE wa_receipts
       SET transfer_out_tx_id = v_tx_id, income_id = NULL, expense_id = NULL
     WHERE id = p_receipt_id;
  END IF;

  UPDATE wa_receipts
     SET status = 'registered',
         classification = p_kind,
         matched_account_id = p_bank_account_id,
         matched_dest_account_id = p_dest_account_id,
         business_dupe_of = v_dupe_of,
         error_detail = NULL,
         updated_at = NOW()
   WHERE id = p_receipt_id;

  RETURN QUERY SELECT 'registered'::TEXT, v_movement, v_friendly, v_dupe_of;
END;
$$;

-- ----------------------------------------------------------------------------
-- 3. wa_replace_movement
--
-- Atomic correction for income/expense: delete + repair + recreate + relink
-- in ONE transaction. Reuses the existing RPCs so no balance logic is
-- duplicated. Transfers are corrected app-side via a compensating transfer
-- (there is no delete for transfers).
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION wa_replace_movement(
  p_receipt_id      UUID,
  p_kind            TEXT,                    -- 'income' | 'expense'
  p_movement_id     UUID,
  p_branch_id       TEXT,
  p_type_id         UUID,
  p_amount          NUMERIC,
  p_description     TEXT,
  p_date            TIMESTAMPTZ,
  p_bank_account_id UUID,
  p_created_by      UUID DEFAULT NULL
) RETURNS TABLE (
  movement_id          UUID,
  movement_friendly_id TEXT
)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_receipt     wa_receipts%ROWTYPE;
  v_old_account UUID;
  v_movement    UUID;
  v_friendly    TEXT;
BEGIN
  IF p_kind NOT IN ('income', 'expense') THEN
    RAISE EXCEPTION 'Tipo de movimiento invalido para reemplazo: %', p_kind;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('wa_register_movement'));

  SELECT * INTO v_receipt FROM wa_receipts WHERE id = p_receipt_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Comprobante no encontrado: %', p_receipt_id;
  END IF;
  IF v_receipt.status <> 'correcting' THEN
    RAISE EXCEPTION 'El comprobante no esta en correccion (estado: %)', v_receipt.status;
  END IF;

  v_old_account := delete_financial_movement(p_kind, p_movement_id);
  IF v_old_account IS NOT NULL THEN
    PERFORM repair_bank_transaction_balances(v_old_account);
  END IF;

  IF p_kind = 'income' THEN
    v_movement := create_income(p_branch_id, p_type_id, p_amount, p_description, p_date, p_bank_account_id, p_created_by);
    UPDATE incomes
       SET external_source = 'whatsapp', external_ref = v_receipt.twilio_message_sid
     WHERE id = v_movement;
    SELECT friendly_id INTO v_friendly FROM incomes WHERE id = v_movement;
    UPDATE wa_receipts
       SET income_id = v_movement, expense_id = NULL
     WHERE id = p_receipt_id;
  ELSE
    v_movement := create_expense(p_branch_id, p_type_id, p_amount, p_description, p_date, p_bank_account_id, p_created_by, 0, 0);
    SELECT friendly_id INTO v_friendly FROM expenses WHERE id = v_movement;
    UPDATE wa_receipts
       SET expense_id = v_movement, income_id = NULL
     WHERE id = p_receipt_id;
  END IF;

  UPDATE wa_receipts
     SET status = 'registered',
         classification = p_kind,
         matched_account_id = p_bank_account_id,
         matched_dest_account_id = NULL,
         error_detail = NULL,
         updated_at = NOW()
   WHERE id = p_receipt_id;

  RETURN QUERY SELECT v_movement, v_friendly;
END;
$$;

-- Hardening, same as migration 020: these run only via the service role.
REVOKE EXECUTE ON FUNCTION public.wa_register_movement(UUID, TEXT, TEXT, UUID, NUMERIC, TEXT, TIMESTAMPTZ, UUID, UUID, UUID, INT)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.wa_replace_movement(UUID, TEXT, UUID, TEXT, UUID, NUMERIC, TEXT, TIMESTAMPTZ, UUID, UUID)
  FROM PUBLIC, anon, authenticated;
