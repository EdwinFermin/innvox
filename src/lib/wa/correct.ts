import { loadOwnAccounts } from "./accounts";
import { classifyReceipt } from "./classify";
import { getWaEnv } from "./env";
import { interpretCorrection, TransientExtractionError } from "./extract";
import { buildErrorNotice, formatDate, formatMoney, isAffirmative, KIND_LABEL } from "./messages";
import { registerClassified, type WaReceiptRow } from "./register";
import { transition } from "./state";
import { sendWhatsApp, sendWhatsAppSafe } from "./twilio";
import { extractionSchema, patchSchema, type Classification, type Extraction, type InboundPayload, type OwnAccount, type PatchOperation } from "./types";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database, WaReceiptStatus } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

const CLAIMABLE: WaReceiptStatus[] = ["registered", "unclassified", "registration_failed"];
const STALE_CLAIM_MS = 5 * 60 * 1000;
const CONFIRMATION_TTL_MS = 24 * 60 * 60 * 1000;

const KIND_FROM_TEXT: Record<string, "income" | "expense" | "transfer"> = {
  income: "income",
  ingreso: "income",
  expense: "expense",
  gasto: "expense",
  transfer: "transfer",
  transferencia: "transfer",
};

interface ResolvedPatch {
  kind: "income" | "expense" | "transfer";
  amount: number;
  date: string; // ISO
  concept: string | null;
  account: OwnAccount;
  destAccount: OwnAccount | null;
  typeName: string | null; // income_or_expense_type override
  deleteMovement: boolean;
  retryOnly: boolean;
}

/** Errors that mean "ask the partner instead of applying". */
class NeedsClarification extends Error {}

async function replyToSender(db: Db, receiptId: string | null, to: string, message: string): Promise<void> {
  const env = getWaEnv();
  const notice = buildErrorNotice(message);
  await sendWhatsAppSafe(db, {
    to,
    body: notice.body,
    kind: "error_notice",
    receiptId,
    templateSid: env.templateErrorSid,
    templateVariables: notice.templateVariables,
  });
}

/**
 * Correction entry point (D6/R3): the partner replied to a bot message.
 * Resolves the quoted SID → receipt, claims it atomically, interprets the
 * free text with a strict patch tool, and applies only high-confidence,
 * validated operations. Anything doubtful becomes a persisted clarification.
 */
export async function handleCorrection(db: Db, inboundMessageId: string, payload: InboundPayload): Promise<string> {
  const body = (payload.Body ?? "").trim();
  const sender = payload.From;

  const { data: outbound } = await db
    .from("wa_outbound_messages")
    .select("*")
    .eq("twilio_message_sid", payload.OriginalRepliedMessageSid!)
    .maybeSingle();

  if (!outbound?.receipt_id) {
    await replyToSender(
      db,
      null,
      sender,
      "No identifico a qué registro respondes; responde directamente al mensaje de resumen del registro.",
    );
    return "unknown_reference";
  }

  const { data: receipt } = await db.from("wa_receipts").select("*").eq("id", outbound.receipt_id).single();
  if (!receipt) return "receipt_missing";

  // Confirmation of a previously proposed patch ("¿Aplico X? Responde sí").
  let storedOps: PatchOperation[] | null = null;
  if (outbound.kind === "clarification_request") {
    const { data: pending } = await db
      .from("wa_corrections")
      .select("*")
      .eq("clarification_outbound_id", outbound.id)
      .eq("status", "awaiting_confirmation")
      .maybeSingle();

    if (pending) {
      const expired = Date.now() - new Date(pending.created_at).getTime() > CONFIRMATION_TTL_MS;
      if (expired) {
        await db.from("wa_corrections").update({ status: "expired" }).eq("id", pending.id);
        await replyToSender(db, receipt.id, sender, "Esa confirmación expiró; envía la corrección de nuevo.");
        return "confirmation_expired";
      }
      if (isAffirmative(body)) {
        const parsed = patchSchema.safeParse(pending.patch);
        if (parsed.success) {
          storedOps = parsed.data.operations.map((op) => ({ ...op, confidence: "high" as const }));
          await db.from("wa_corrections").update({ status: "applied", detail: "confirmed by partner" }).eq("id", pending.id);
        }
      } else {
        await db.from("wa_corrections").update({ status: "rejected", detail: "partner sent a different message" }).eq("id", pending.id);
        // Fall through: the new text is treated as a fresh correction.
      }
    }
  }

  // Atomic claim with stale-claim recovery (a crash mid-correction must not
  // lock the receipt forever behind "otra corrección en curso"). Two separate
  // guarded UPDATEs instead of a raw .or() filter: PostgREST's and()/or()
  // grammar requires quoting values like ISO timestamps, and supabase-js does
  // not escape them — the builder filters below are encoded safely.
  const prevStatus = receipt.status;
  const staleIso = new Date(Date.now() - STALE_CLAIM_MS).toISOString();
  let { data: claimed, error: claimError } = await db
    .from("wa_receipts")
    .update({ status: "correcting", updated_at: new Date().toISOString() })
    .eq("id", receipt.id)
    .in("status", CLAIMABLE)
    .select("*");
  if (claimError) throw new Error(`[wa] claim failed: ${claimError.message}`);

  if (!claimed || claimed.length === 0) {
    // Stale-claim recovery: reclaim a 'correcting' row abandoned by a crash.
    // A concurrent reclaim refreshes updated_at, so the loser matches 0 rows.
    ({ data: claimed, error: claimError } = await db
      .from("wa_receipts")
      .update({ status: "correcting", updated_at: new Date().toISOString() })
      .eq("id", receipt.id)
      .eq("status", "correcting")
      .lt("updated_at", staleIso)
      .select("*"));
    if (claimError) throw new Error(`[wa] stale claim failed: ${claimError.message}`);
  }

  if (!claimed || claimed.length === 0) {
    const { data: fresh } = await db.from("wa_receipts").select("status").eq("id", receipt.id).single();
    const status = fresh?.status ?? receipt.status;
    const message =
      status === "deleted"
        ? "Ese registro ya fue eliminado."
        : status === "correcting"
          ? "Hay otra corrección en curso para ese registro; espera el resumen actualizado."
          : `Ese comprobante no se puede corregir en su estado actual (${status}).`;
    await replyToSender(db, receipt.id, sender, message);
    return "not_claimable";
  }
  const current = claimed[0];

  const rollback = async () => {
    await transition(db, current.id, ["correcting"], prevStatus === "correcting" ? "registration_failed" : prevStatus);
  };

  try {
    const extraction = extractionSchema.parse(current.extraction);

    // 1. Get the patch: confirmed stored ops, or interpret the free text.
    let ops: PatchOperation[];
    if (storedOps) {
      ops = storedOps;
    } else {
      const record = describeRecord(current, extraction);
      let patch;
      try {
        patch = await interpretCorrection(record, body);
      } catch (error) {
        await rollback();
        if (error instanceof TransientExtractionError) {
          await replyToSender(db, current.id, sender, "El servicio está ocupado; intenta la corrección en unos minutos.");
          return "transient_interpret_failure";
        }
        throw error;
      }
      ops = patch.operations;
    }

    // 2. Low confidence → persist proposal + ask; never apply.
    if (ops.some((op) => op.confidence === "low")) {
      await proposeClarification(db, current, sender, ops, inboundMessageId);
      await rollback();
      return "clarification_sent";
    }

    // 3. Validate/resolve the target state fully BEFORE touching the ledger.
    const accounts = await loadOwnAccounts(db);
    let resolved: ResolvedPatch;
    try {
      resolved = resolvePatch(ops, current, extraction, accounts);
    } catch (error) {
      if (error instanceof NeedsClarification) {
        await replyToSender(db, current.id, sender, `${error.message} Envía la corrección de nuevo con ese dato.`);
        await rollback();
        return "clarification_sent";
      }
      throw error;
    }

    // 4. Apply.
    const result = await applyResolved(db, current, extraction, resolved, ops, inboundMessageId, sender);
    return result;
  } catch (error) {
    console.error(`[wa] correction failed for receipt ${current.id}:`, error);
    await transition(db, current.id, ["correcting"], "registration_failed", {
      error_detail: `correction failed: ${error instanceof Error ? error.message : String(error)}`,
    });
    const env = getWaEnv();
    const notice = buildErrorNotice(
      'La corrección falló y el registro quedó pendiente. Responde "reintenta" a este mensaje cuando quieras intentarlo de nuevo.',
    );
    for (const partner of env.allowedNumbers) {
      await sendWhatsAppSafe(db, {
        to: partner,
        body: notice.body,
        kind: "error_notice",
        receiptId: current.id,
        templateSid: env.templateErrorSid,
        templateVariables: notice.templateVariables,
      });
    }
    return "correction_failed";
  }
}

function describeRecord(receipt: WaReceiptRow, extraction: Extraction): Record<string, unknown> {
  return {
    estado: receipt.status,
    clasificacion: receipt.classification,
    monto: extraction.amount,
    moneda: extraction.currency,
    fecha: extraction.date,
    concepto: extraction.concept,
    referencia: extraction.reference_number,
    banco_origen: extraction.origin_bank ?? extraction.issuing_bank,
    digitos_origen: extraction.origin_last_digits,
    banco_destino: extraction.destination_bank,
    digitos_destino: extraction.destination_last_digits,
    destinatario: extraction.destination_name_or_phone,
  };
}

function opSummary(op: PatchOperation): string {
  switch (op.field) {
    case "amount":
      return `monto → ${typeof op.new_value === "number" ? formatMoney(op.new_value, null) : String(op.new_value)}`;
    case "date":
      return `fecha → ${String(op.new_value)}`;
    case "delete_movement":
      return "eliminar el registro";
    case "retry_registration":
      return "reintentar el registro";
    case "classification":
      return `tipo → ${String(op.new_value)}`;
    default:
      return `${op.field} → ${String(op.new_value)}`;
  }
}

async function proposeClarification(
  db: Db,
  receipt: WaReceiptRow,
  sender: string,
  ops: PatchOperation[],
  inboundMessageId: string,
): Promise<void> {
  const env = getWaEnv();
  const proposal = ops.map(opSummary).join("; ");
  const bodyText = `¿Confirmas estos cambios? ${proposal}. Responde "sí" a ESTE mensaje para aplicarlos.`;
  const notice = buildErrorNotice(bodyText);

  const sent = await sendWhatsApp(db, {
    to: sender,
    body: bodyText,
    kind: "clarification_request",
    receiptId: receipt.id,
    templateSid: env.templateErrorSid,
    templateVariables: notice.templateVariables,
  });

  const { data: outboundRow } = await db
    .from("wa_outbound_messages")
    .select("id")
    .eq("twilio_message_sid", sent.sid)
    .single();

  await db.from("wa_corrections").insert({
    receipt_id: receipt.id,
    inbound_message_id: inboundMessageId,
    patch: { operations: ops } as unknown as Database["public"]["Tables"]["wa_corrections"]["Insert"]["patch"],
    status: "awaiting_confirmation",
    clarification_outbound_id: outboundRow?.id ?? null,
    detail: "low confidence — awaiting partner confirmation",
  });
}

function parseAmount(value: string | number | null): number | null {
  if (typeof value === "number") return value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const numeric = Number(value.replace(/[^\d.]/g, ""));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function parseDate(value: string | number | null): string | null {
  if (typeof value !== "string") return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const ddmm = value.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (ddmm) return `${ddmm[3]}-${ddmm[2].padStart(2, "0")}-${ddmm[1].padStart(2, "0")}`;
  return null;
}

function matchByDigits(accounts: OwnAccount[], digits: string): OwnAccount {
  const matches = accounts.filter((a) => a.accountDigits.endsWith(digits));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new NeedsClarification(`Ninguna cuenta del negocio termina en ${digits}.`);
  throw new NeedsClarification(`Más de una cuenta termina en ${digits}; indica también el banco.`);
}

/** Resolves ops + current state into a fully validated target. Throws NeedsClarification. */
function resolvePatch(
  ops: PatchOperation[],
  receipt: WaReceiptRow,
  extraction: Extraction,
  accounts: OwnAccount[],
): ResolvedPatch {
  const byField = new Map(ops.map((op) => [op.field, op] as const));

  const deleteMovement = byField.has("delete_movement");
  const retryOnly = byField.has("retry_registration") && ops.length === 1;

  let kind = receipt.classification as "income" | "expense" | "transfer" | null;
  const kindOp = byField.get("classification");
  if (kindOp) {
    kind = KIND_FROM_TEXT[String(kindOp.new_value).toLowerCase().trim()] ?? null;
    if (!kind) throw new NeedsClarification("No entendí el tipo; usa ingreso, gasto o transferencia.");
  }

  const amountOp = byField.get("amount");
  const amount = amountOp ? parseAmount(amountOp.new_value) : extraction.amount;
  if (!deleteMovement && (amount === null || amount === undefined)) {
    throw new NeedsClarification("No entendí el monto.");
  }

  const dateOp = byField.get("date");
  const date = dateOp ? parseDate(dateOp.new_value) : extraction.date;
  if (!deleteMovement && !date) {
    throw new NeedsClarification("No entendí la fecha (usa DD/MM/AAAA).");
  }

  const conceptOp = byField.get("concept");
  const concept = conceptOp ? (conceptOp.new_value === null ? null : String(conceptOp.new_value)) : extraction.concept;

  // Account resolution: explicit op > existing match > classification from extraction.
  let account: OwnAccount | null = null;
  let destAccount: OwnAccount | null = null;
  const accountOp = byField.get("account_last_digits");
  const destOp = byField.get("dest_account_last_digits");
  const accountsById = new Map(accounts.map((a) => [a.id, a]));

  if (accountOp) {
    account = matchByDigits(accounts, String(accountOp.new_value).replace(/\D/g, ""));
  } else if (receipt.matched_account_id) {
    account = accountsById.get(receipt.matched_account_id) ?? null;
  }
  if (destOp) {
    destAccount = matchByDigits(accounts, String(destOp.new_value).replace(/\D/g, ""));
  } else if (receipt.matched_dest_account_id) {
    destAccount = accountsById.get(receipt.matched_dest_account_id) ?? null;
  }

  if (!deleteMovement && (!account || !kind)) {
    // Typical for unclassified receipts: derive from the corrected extraction.
    const merged: Extraction = { ...extraction, amount, date, concept, direction_confidence: "high" };
    const derived: Classification = classifyReceipt(merged, accounts);
    if (derived.kind !== "unclassified") {
      kind = kind ?? derived.kind;
      account = account ?? accountsById.get(derived.accountId) ?? null;
      if (derived.kind === "transfer") {
        destAccount = destAccount ?? accountsById.get(derived.destAccountId) ?? null;
      }
    }
  }

  if (!deleteMovement) {
    if (!kind) throw new NeedsClarification("Indica si es ingreso, gasto o transferencia.");
    if (!account) throw new NeedsClarification("Indica la cuenta del negocio (últimos dígitos).");
    if (kind === "transfer" && !destAccount) {
      throw new NeedsClarification("Indica la cuenta destino de la transferencia (últimos dígitos).");
    }
  }

  const typeOp = byField.get("income_or_expense_type");

  return {
    kind: (kind ?? "expense") as ResolvedPatch["kind"],
    amount: amount ?? 0,
    date: date ?? extraction.date ?? new Date().toISOString().slice(0, 10),
    concept,
    account: account ?? accounts[0],
    destAccount,
    typeName: typeOp ? String(typeOp.new_value) : null,
    deleteMovement,
    retryOnly,
  };
}

async function deleteExistingMovement(db: Db, receipt: WaReceiptRow, extraction: Extraction, createdBy: string | null): Promise<void> {
  if (receipt.income_id || receipt.expense_id) {
    const kind = receipt.income_id ? "income" : "expense";
    const movementId = receipt.income_id ?? receipt.expense_id!;
    const { data: accountId, error } = await db.rpc("delete_financial_movement", {
      p_kind: kind,
      p_movement_id: movementId,
    });
    if (error) throw new Error(`delete_financial_movement: ${error.message}`);
    if (accountId) {
      const { error: repairError } = await db.rpc("repair_bank_transaction_balances", {
        p_bank_account_id: accountId,
      });
      if (repairError) throw new Error(`repair_bank_transaction_balances: ${repairError.message}`);
    }
    return;
  }

  if (receipt.transfer_out_tx_id && receipt.matched_account_id && receipt.matched_dest_account_id) {
    // No delete exists for transfers: compensate with the reverse transfer.
    // Balance-neutral because the bot never passes fees.
    const { error } = await db.rpc("transfer_funds", {
      p_source_account_id: receipt.matched_dest_account_id,
      p_dest_account_id: receipt.matched_account_id,
      p_amount: extraction.amount!,
      p_description: `[WA:${receipt.twilio_message_sid}] reverso por corrección`,
      p_created_by: createdBy,
      p_lbtr_fee: 0,
      p_transfer_tax: 0,
    });
    if (error) throw new Error(`reverse transfer_funds: ${error.message}`);
  }
  // All FKs null: the movement is already gone (previous partial run) — nothing to do.
}

async function applyResolved(
  db: Db,
  receipt: WaReceiptRow,
  extraction: Extraction,
  resolved: ResolvedPatch,
  ops: PatchOperation[],
  inboundMessageId: string,
  sender: string,
): Promise<string> {
  const env = getWaEnv();
  const createdBy = env.partnerUsers[sender] ?? null;

  const recordCorrection = async (detail: string) => {
    await db.from("wa_corrections").insert({
      receipt_id: receipt.id,
      inbound_message_id: inboundMessageId,
      patch: { operations: ops } as unknown as Database["public"]["Tables"]["wa_corrections"]["Insert"]["patch"],
      status: "applied",
      detail,
    });
  };

  // --- Delete -----------------------------------------------------------------
  if (resolved.deleteMovement) {
    await deleteExistingMovement(db, receipt, extraction, createdBy);
    await transition(db, receipt.id, ["correcting"], "deleted", { error_detail: null });
    await recordCorrection("movement deleted");
    const notice = buildErrorNotice(
      `🗑️ Eliminado: ${KIND_LABEL[(receipt.classification as "income" | "expense" | "transfer") ?? "expense"]} de ${formatMoney(extraction.amount ?? 0, extraction.currency)} del ${extraction.date ? formatDate(extraction.date) : "—"}.`,
    );
    for (const partner of env.allowedNumbers) {
      await sendWhatsAppSafe(db, {
        to: partner,
        body: notice.body,
        kind: "correction_ack",
        receiptId: receipt.id,
        templateSid: env.templateErrorSid,
        templateVariables: notice.templateVariables,
      });
    }
    return "deleted";
  }

  // Merge corrected values into the stored extraction BEFORE registering so
  // dedupe checks and the re-sent summary use the corrected data.
  const merged: Extraction = {
    ...extraction,
    amount: resolved.amount,
    date: resolved.date,
    concept: resolved.concept,
    direction_confidence: "high",
  };
  await db
    .from("wa_receipts")
    .update({ extraction: merged as unknown as Database["public"]["Tables"]["wa_receipts"]["Update"]["extraction"] })
    .eq("id", receipt.id);
  const currentReceipt: WaReceiptRow = { ...receipt, extraction: merged as unknown as WaReceiptRow["extraction"], status: "correcting" };

  const classification: Exclude<Classification, { kind: "unclassified" }> =
    resolved.kind === "transfer"
      ? { kind: "transfer", accountId: resolved.account.id, destAccountId: resolved.destAccount!.id }
      : { kind: resolved.kind, accountId: resolved.account.id };

  const accounts = await loadOwnAccounts(db);
  const accountsById = new Map(accounts.map((a) => [a.id, a]));

  // --- Retry as-is / first registration of an unclassified receipt -------------
  const hasMovement = Boolean(receipt.income_id || receipt.expense_id || receipt.transfer_out_tx_id);
  if (resolved.retryOnly || !hasMovement) {
    const outcome = await registerClassified(db, currentReceipt, merged, classification, accountsById);
    if (outcome.outcome === "registered") await recordCorrection(resolved.retryOnly ? "registration retried" : "classified by partner");
    return outcome.outcome;
  }

  // --- Replace an existing income/expense (atomic RPC), same kind --------------
  const currentKind = receipt.income_id ? "income" : receipt.expense_id ? "expense" : "transfer";
  if (currentKind !== "transfer" && resolved.kind === currentKind) {
    const movementId = receipt.income_id ?? receipt.expense_id!;
    const typeId = await resolveTypeId(db, resolved.kind, resolved.typeName, movementId);
    const { deriveBranchId } = await import("./accounts");
    const { businessDate } = await import("./register");

    const { data, error } = await db.rpc("wa_replace_movement", {
      p_receipt_id: receipt.id,
      p_kind: resolved.kind,
      p_movement_id: movementId,
      p_branch_id: deriveBranchId(resolved.account, env.defaultBranchId),
      p_type_id: typeId,
      p_amount: resolved.amount,
      p_description: buildCorrectedDescription(receipt, merged, resolved.kind),
      p_date: businessDate(resolved.date),
      p_bank_account_id: resolved.account.id,
      p_created_by: createdBy,
    });
    if (error) throw new Error(`wa_replace_movement: ${error.message}`);

    await recordCorrection("movement replaced");
    await resendSummary(db, receipt.id, merged, classification, accountsById, data?.[0]?.movement_friendly_id ?? null);
    return "corrected";
  }

  // --- Kind change (income↔expense↔transfer): validate → remove old → register.
  await deleteExistingMovement(db, receipt, extraction, createdBy);
  await db
    .from("wa_receipts")
    .update({ income_id: null, expense_id: null, transfer_out_tx_id: null })
    .eq("id", receipt.id);
  const outcome = await registerClassified(
    db,
    { ...currentReceipt, income_id: null, expense_id: null, transfer_out_tx_id: null },
    merged,
    classification,
    accountsById,
  );
  if (outcome.outcome === "registered") await recordCorrection("movement re-created with new kind/values");
  return outcome.outcome;
}

function buildCorrectedDescription(receipt: WaReceiptRow, extraction: Extraction, kind: "income" | "expense" | "transfer"): string {
  const parts = [
    `[WA:${receipt.twilio_message_sid}]`,
    extraction.concept ?? KIND_LABEL[kind],
    extraction.reference_number ? `REF ${extraction.reference_number}` : null,
    extraction.tax && extraction.tax > 0 ? `(impuesto ${formatMoney(extraction.tax, extraction.currency)} en comprobante)` : null,
    "(corregido)",
  ];
  return parts.filter(Boolean).join(" ");
}

async function resolveTypeId(
  db: Db,
  kind: "income" | "expense",
  typeName: string | null,
  currentMovementId: string,
): Promise<string> {
  const table = kind === "income" ? "income_types" : "expense_types";
  if (typeName) {
    // Escape ILIKE wildcards: typeName originates from partner free text.
    const escaped = typeName.replace(/[\\%_]/g, "\\$&");
    const { data } = await db.from(table).select("id, name").ilike("name", `%${escaped}%`).limit(2);
    if (data?.length === 1) return data[0].id;
    throw new NeedsClarification(`No identifico el tipo "${typeName}" (o hay varios parecidos).`);
  }
  const movementTable = kind === "income" ? "incomes" : "expenses";
  const column = kind === "income" ? "income_type_id" : "expense_type_id";
  const { data } = await db.from(movementTable).select(column).eq("id", currentMovementId).single();
  const typeId = (data as Record<string, string> | null)?.[column];
  if (!typeId) throw new Error(`[wa] could not resolve current type for ${movementTable} ${currentMovementId}`);
  return typeId;
}

async function resendSummary(
  db: Db,
  receiptId: string,
  extraction: Extraction,
  classification: Exclude<Classification, { kind: "unclassified" }>,
  accountsById: Map<string, OwnAccount>,
  movementFriendlyId: string | null,
): Promise<void> {
  const { buildSummary, sideLabel } = await import("./messages");
  const { sendSummaryToPartners } = await import("./register");

  const account = accountsById.get(classification.accountId)!;
  const dest = classification.kind === "transfer" ? accountsById.get(classification.destAccountId) ?? null : null;
  const own = (a: OwnAccount) => sideLabel(a.bankName, a.accountDigits.slice(-4));

  const originLabel =
    classification.kind === "income"
      ? sideLabel(extraction.origin_bank ?? extraction.issuing_bank, extraction.origin_last_digits)
      : own(account);
  const destLabel =
    classification.kind === "income"
      ? own(account)
      : classification.kind === "transfer" && dest
        ? own(dest)
        : sideLabel(extraction.destination_bank, extraction.destination_last_digits, extraction.destination_name_or_phone);

  const summary = buildSummary({
    kind: classification.kind,
    amount: extraction.amount!,
    currency: extraction.currency,
    originLabel,
    destLabel,
    date: extraction.date!,
    concept: extraction.concept,
    reference: extraction.reference_number,
    movementFriendlyId,
    dupeWarning: null,
  });
  summary.body = `✏️ Corregido — ${summary.body}`;
  await sendSummaryToPartners(db, receiptId, summary);
}
