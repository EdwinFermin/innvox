import { deriveBranchId, getWaTypeIds } from "./accounts";
import { getWaEnv } from "./env";
import { buildDupeWarning, buildErrorNotice, buildSummary, formatMoney, sideLabel, KIND_LABEL } from "./messages";
import { sendWhatsAppSafe } from "./twilio";

import type { Classification, Extraction, OwnAccount } from "./types";
import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;
export type WaReceiptRow = Database["public"]["Tables"]["wa_receipts"]["Row"];

export interface RegisterResult {
  outcome: "registered" | "duplicate_image" | "stale_status" | "registration_failed";
  movementFriendlyId?: string | null;
}

/** Business date anchored at noon in Santo Domingo to avoid day shifts. */
export function businessDate(isoDate: string): string {
  return new Date(`${isoDate}T12:00:00-04:00`).toISOString();
}

function buildDescription(receipt: WaReceiptRow, extraction: Extraction, kind: "income" | "expense" | "transfer"): string {
  const parts = [
    `[WA:${receipt.twilio_message_sid}]`,
    extraction.concept ?? KIND_LABEL[kind],
    extraction.reference_number ? `REF ${extraction.reference_number}` : null,
    // Fees/taxes are informational only: they are NEVER passed to the RPCs
    // (unlinked fee transactions would corrupt balances on correction).
    extraction.tax && extraction.tax > 0 ? `(impuesto ${formatMoney(extraction.tax, extraction.currency)} en comprobante)` : null,
  ];
  return parts.filter(Boolean).join(" ");
}

function originDestLabels(
  extraction: Extraction,
  kind: "income" | "expense" | "transfer",
  account: OwnAccount,
  destAccount: OwnAccount | null,
): { originLabel: string; destLabel: string } {
  const extractedOrigin = sideLabel(extraction.origin_bank ?? extraction.issuing_bank, extraction.origin_last_digits);
  const extractedDest = sideLabel(
    extraction.destination_bank,
    extraction.destination_last_digits,
    extraction.destination_name_or_phone,
  );
  const own = (a: OwnAccount) => sideLabel(a.bankName, a.accountDigits.slice(-4));

  if (kind === "transfer" && destAccount) {
    return { originLabel: own(account), destLabel: own(destAccount) };
  }
  if (kind === "expense") {
    return { originLabel: own(account), destLabel: extractedDest };
  }
  return { originLabel: extractedOrigin, destLabel: own(account) };
}

/** Sends the registered-summary to BOTH partners (freeform → template fallback). */
export async function sendSummaryToPartners(
  db: Db,
  receiptId: string,
  summary: { body: string; templateVariables: Record<string, string> },
): Promise<number> {
  const env = getWaEnv();
  let delivered = 0;
  for (const partner of env.allowedNumbers) {
    const sent = await sendWhatsAppSafe(db, {
      to: partner,
      body: summary.body,
      kind: "summary",
      receiptId,
      templateSid: env.templateSummarySid,
      templateVariables: summary.templateVariables,
    });
    if (sent) delivered++;
  }
  return delivered;
}

/**
 * Registers a classified receipt through wa_register_movement (atomic:
 * advisory lock + dedupe re-check + RPC + relink, all in one transaction)
 * and notifies. Safe to re-run: a stale status is a no-op.
 */
export async function registerClassified(
  db: Db,
  receipt: WaReceiptRow,
  extraction: Extraction,
  classification: Exclude<Classification, { kind: "unclassified" }>,
  accountsById: Map<string, OwnAccount>,
): Promise<RegisterResult> {
  const env = getWaEnv();
  const account = accountsById.get(classification.accountId);
  if (!account) throw new Error(`[wa] matched account ${classification.accountId} not loaded`);
  const destAccount = classification.kind === "transfer" ? accountsById.get(classification.destAccountId) ?? null : null;

  const { incomeTypeId, expenseTypeId } = await getWaTypeIds(db);
  const description = buildDescription(receipt, extraction, classification.kind);

  const { data, error } = await db.rpc("wa_register_movement", {
    p_receipt_id: receipt.id,
    p_kind: classification.kind,
    p_branch_id: classification.kind === "transfer" ? null : deriveBranchId(account, env.defaultBranchId),
    p_type_id: classification.kind === "income" ? incomeTypeId : classification.kind === "expense" ? expenseTypeId : null,
    p_amount: extraction.amount,
    p_description: description,
    p_date: businessDate(extraction.date!),
    p_bank_account_id: account.id,
    p_dest_account_id: destAccount?.id ?? null,
    p_created_by: env.partnerUsers[receipt.sender_phone] ?? null,
    p_phash_threshold: env.phashThreshold,
  });

  if (error) {
    await db
      .from("wa_receipts")
      .update({ status: "registration_failed", error_detail: error.message, updated_at: new Date().toISOString() })
      .eq("id", receipt.id)
      .in("status", ["extracted", "unclassified", "correcting"]);

    // Business RAISE messages from the RPCs are partner-legible Spanish
    // ("Fondos insuficientes…"); anything else stays in error_detail only,
    // so Postgres internals never travel through WhatsApp.
    const isBusinessError = /fondos insuficientes|cuenta|sucursal|monto/i.test(error.message);
    const publicDetail = isBusinessError ? error.message : "error interno del sistema";
    const notice = buildErrorNotice(
      `Extraído pero NO registrado: ${publicDetail}. Cuando esté resuelto, responde "reintenta" a este mensaje.`,
    );
    for (const partner of env.allowedNumbers) {
      await sendWhatsAppSafe(db, {
        to: partner,
        body: notice.body,
        kind: "error_notice",
        receiptId: receipt.id,
        templateSid: env.templateErrorSid,
        templateVariables: notice.templateVariables,
      });
    }
    return { outcome: "registration_failed" };
  }

  const row = data?.[0];
  if (!row) throw new Error("[wa] wa_register_movement returned no rows");

  if (row.result === "duplicate_image") {
    await sendWhatsAppSafe(db, {
      to: receipt.sender_phone,
      body: "♻️ Esa foto ya fue procesada antes; no la registré de nuevo.",
      kind: "dupe_notice",
      receiptId: receipt.id,
      templateSid: env.templateErrorSid,
      templateVariables: buildErrorNotice("Foto duplicada, no registrada").templateVariables,
    });
    return { outcome: "duplicate_image" };
  }

  if (row.result === "stale_status") {
    console.warn(`[wa] register skipped: receipt ${receipt.id} in stale status`);
    return { outcome: "stale_status" };
  }

  // registered
  let dupeWarning: string | null = null;
  if (row.dupe_of_receipt_id) {
    const { data: dupe } = await db
      .from("wa_receipts")
      .select("created_at")
      .eq("id", row.dupe_of_receipt_id)
      .maybeSingle();
    dupeWarning = buildDupeWarning(dupe?.created_at ?? null);
  }

  const labels = originDestLabels(extraction, classification.kind, account, destAccount);
  const summary = buildSummary({
    kind: classification.kind,
    amount: extraction.amount!,
    currency: extraction.currency,
    originLabel: labels.originLabel,
    destLabel: labels.destLabel,
    date: extraction.date!,
    concept: extraction.concept,
    reference: extraction.reference_number,
    movementFriendlyId: row.movement_friendly_id,
    dupeWarning,
  });
  await sendSummaryToPartners(db, receipt.id, summary);

  return { outcome: "registered", movementFriendlyId: row.movement_friendly_id };
}
