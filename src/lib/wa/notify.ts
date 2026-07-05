import { loadOwnAccounts } from "./accounts";
import { getWaEnv } from "./env";
import { buildSummary, buildUnclassifiedNotice, sideLabel } from "./messages";
import { sendWhatsAppSafe } from "./twilio";
import { extractionSchema, type OwnAccount } from "./types";

import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

/**
 * Re-delivers pending notifications: registered/unclassified receipts missing
 * their summary/notice for one of the partners (Twilio outage, crash after
 * the RPC, template rejected...). "Registered but undelivered" would otherwise
 * be a dead end — the partner can neither see nor correct the movement.
 *
 * Invoked as piggyback on every inbound webhook and by the daily cron.
 */
export async function retryPendingNotifications(db: Db): Promise<number> {
  const env = getWaEnv();
  const since = new Date(Date.now() - 7 * 24 * 3600 * 1000).toISOString();
  // Skip receipts updated in the last 2 minutes: their sends may be in flight.
  const settledBefore = new Date(Date.now() - 2 * 60 * 1000).toISOString();

  const { data: receipts, error } = await db
    .from("wa_receipts")
    .select("*")
    .in("status", ["registered", "unclassified"])
    .gte("created_at", since)
    .lt("updated_at", settledBefore)
    .limit(20);
  if (error) throw new Error(`[wa] retry-notify scan failed: ${error.message}`);
  if (!receipts || receipts.length === 0) return 0;

  const kindByStatus = { registered: "summary", unclassified: "unclassified_notice" } as const;
  const { data: outbound } = await db
    .from("wa_outbound_messages")
    .select("receipt_id, to_phone, kind")
    .in("receipt_id", receipts.map((r) => r.id))
    .in("kind", ["summary", "unclassified_notice"]);

  const deliveredTo = new Map<string, Set<string>>();
  for (const row of outbound ?? []) {
    if (!row.receipt_id) continue;
    const key = `${row.receipt_id}:${row.kind}`;
    const set = deliveredTo.get(key) ?? new Set<string>();
    set.add(row.to_phone);
    deliveredTo.set(key, set);
  }

  let sent = 0;
  let accountsById: Map<string, OwnAccount> | null = null;

  for (const receipt of receipts) {
    const expectedKind = kindByStatus[receipt.status as "registered" | "unclassified"];
    const already = deliveredTo.get(`${receipt.id}:${expectedKind}`) ?? new Set<string>();
    const missing = env.allowedNumbers.filter((partner) => !already.has(partner));
    if (missing.length === 0) continue;

    const parsedExtraction = extractionSchema.safeParse(receipt.extraction);
    if (!parsedExtraction.success) continue;
    const extraction = parsedExtraction.data;

    if (receipt.status === "unclassified") {
      const notice = buildUnclassifiedNotice(extraction, receipt.error_detail ?? "sin clasificar");
      for (const partner of missing) {
        const ok = await sendWhatsAppSafe(db, {
          to: partner,
          body: notice.body,
          kind: "unclassified_notice",
          receiptId: receipt.id,
          templateSid: env.templateUnclassifiedSid,
          templateVariables: notice.templateVariables,
        });
        if (ok) sent++;
      }
      continue;
    }

    // registered: rebuild the summary from stored state.
    if (!receipt.classification || !receipt.matched_account_id) continue;
    if (!accountsById) {
      const accounts = await loadOwnAccounts(db);
      accountsById = new Map(accounts.map((a) => [a.id, a]));
    }
    const account = accountsById.get(receipt.matched_account_id);
    if (!account) continue;
    const dest = receipt.matched_dest_account_id ? accountsById.get(receipt.matched_dest_account_id) ?? null : null;
    const own = (a: OwnAccount) => sideLabel(a.bankName, a.accountDigits.slice(-4));

    const friendly = await movementFriendlyId(db, receipt);
    const kind = receipt.classification;
    const summary = buildSummary({
      kind,
      amount: extraction.amount!,
      currency: extraction.currency,
      originLabel:
        kind === "income"
          ? sideLabel(extraction.origin_bank ?? extraction.issuing_bank, extraction.origin_last_digits)
          : own(account),
      destLabel:
        kind === "income"
          ? own(account)
          : kind === "transfer" && dest
            ? own(dest)
            : sideLabel(extraction.destination_bank, extraction.destination_last_digits, extraction.destination_name_or_phone),
      date: extraction.date!,
      concept: extraction.concept,
      reference: extraction.reference_number,
      movementFriendlyId: friendly,
      dupeWarning: null,
    });

    for (const partner of missing) {
      const ok = await sendWhatsAppSafe(db, {
        to: partner,
        body: summary.body,
        kind: "summary",
        receiptId: receipt.id,
        templateSid: env.templateSummarySid,
        templateVariables: summary.templateVariables,
      });
      if (ok) sent++;
    }
  }
  return sent;
}

async function movementFriendlyId(
  db: Db,
  receipt: Database["public"]["Tables"]["wa_receipts"]["Row"],
): Promise<string | null> {
  if (receipt.income_id) {
    const { data } = await db.from("incomes").select("friendly_id").eq("id", receipt.income_id).maybeSingle();
    return data?.friendly_id ?? null;
  }
  if (receipt.expense_id) {
    const { data } = await db.from("expenses").select("friendly_id").eq("id", receipt.expense_id).maybeSingle();
    return data?.friendly_id ?? null;
  }
  if (receipt.transfer_out_tx_id) {
    const { data } = await db
      .from("bank_transactions")
      .select("friendly_id")
      .eq("id", receipt.transfer_out_tx_id)
      .maybeSingle();
    return data?.friendly_id ?? null;
  }
  return null;
}

/** Non-terminal receipts stuck for >10 minutes (health alarm). */
export async function countStuckReceipts(db: Db): Promise<number> {
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { count } = await db
    .from("wa_receipts")
    .select("id", { count: "exact", head: true })
    .in("status", ["received", "stored", "extracted", "correcting"])
    .lt("updated_at", cutoff);
  return count ?? 0;
}
