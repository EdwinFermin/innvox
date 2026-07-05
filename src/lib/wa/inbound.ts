import { loadOwnAccounts } from "./accounts";
import { classifyReceipt } from "./classify";
import { getWaEnv } from "./env";
import { extractReceipt, TransientExtractionError } from "./extract";
import { buildErrorNotice, buildUnclassifiedNotice, HELP_MESSAGE } from "./messages";
import { retryPendingNotifications } from "./notify";
import { computePhash, hammingDistance } from "./phash";
import { registerClassified, type WaReceiptRow } from "./register";
import { transition } from "./state";
import { downloadMedia, sendWhatsAppSafe } from "./twilio";
import { extractionSchema, type Extraction, type InboundPayload } from "./types";

import type { SupabaseClient } from "@supabase/supabase-js";

import { getSupabaseServerClient } from "@/lib/supabase/server";
import type { Database, WaReceiptStatus } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

export interface InboundResult {
  status: "processed" | "duplicate" | "ignored";
  reason?: string;
  receiptId?: string;
  result?: string;
}

/** Postgres unique-violation code (idempotency: atomic insert, catch 23505). */
const PG_UNIQUE_VIOLATION = "23505";

/** Statuses where the receipt (or its movement) is alive — phash matches reject the new photo. */
const LIVE_STATUSES: WaReceiptStatus[] = ["extracted", "unclassified", "registered", "correcting"];
/** Failed states — a phash match means the partner is RETRYING; supersede and continue. */
const RETRY_STATUSES: WaReceiptStatus[] = [
  "extraction_failed_transient",
  "extraction_failed",
  "registration_failed",
];
const TERMINAL_STATUSES: WaReceiptStatus[] = [
  "rejected_duplicate_image",
  "rejected_not_receipt",
  "rejected_illegible",
  "extraction_failed",
  "unclassified",
  "deleted",
  "superseded",
];

async function notifySender(db: Db, receipt: WaReceiptRow, message: string): Promise<void> {
  const env = getWaEnv();
  const notice = buildErrorNotice(message);
  await sendWhatsAppSafe(db, {
    to: receipt.sender_phone,
    body: notice.body,
    kind: "error_notice",
    receiptId: receipt.id,
    templateSid: env.templateErrorSid,
    templateVariables: notice.templateVariables,
  });
}

function isImageMessage(payload: InboundPayload): boolean {
  return Number(payload.NumMedia ?? "0") >= 1 && (payload.MediaContentType0 ?? "").startsWith("image/");
}

/**
 * Entry point for every inbound message (n8n, Twilio fallback URL, and the
 * reconciliation cron all land here). Idempotent by MessageSid; duplicates of
 * receipts stuck in a non-terminal state RESUME the pipeline instead of being
 * discarded (a mid-pipeline crash otherwise loses the photo silently).
 */
export async function processInbound(payload: InboundPayload): Promise<InboundResult> {
  const env = getWaEnv();
  const db = await getSupabaseServerClient();

  if (!env.allowedNumbers.includes(payload.From)) {
    return { status: "ignored", reason: "sender_not_allowed" };
  }

  // Piggyback: deliver any pending summaries/notices before new work.
  try {
    await retryPendingNotifications(db);
  } catch (error) {
    console.error("[wa] piggyback retry-notify failed:", error);
  }

  const image = isImageMessage(payload);
  const { data: inbound, error: inboundError } = await db
    .from("wa_inbound_messages")
    .insert({
      twilio_message_sid: payload.MessageSid,
      from_phone: payload.From,
      message_type: image ? "image" : payload.Body ? "text" : "other",
      body: payload.Body ?? null,
      replied_to_sid: payload.OriginalRepliedMessageSid ?? null,
    })
    .select("*")
    .single();

  if (inboundError) {
    if (inboundError.code !== PG_UNIQUE_VIOLATION) {
      throw new Error(`[wa] inbound insert failed: ${inboundError.message}`);
    }
    // Duplicate MessageSid: webhook retry. Resume if the receipt is stuck.
    return await handleDuplicate(db, payload);
  }

  if (image) {
    const { data: receipt, error: receiptError } = await db
      .from("wa_receipts")
      .insert({
        inbound_message_id: inbound.id,
        twilio_message_sid: payload.MessageSid,
        sender_phone: payload.From,
        status: "received",
      })
      .select("*")
      .single();
    if (receiptError) throw new Error(`[wa] receipt insert failed: ${receiptError.message}`);

    const result = await runReceiptPipeline(db, receipt, payload);
    return { status: "processed", receiptId: receipt.id, result };
  }

  if (payload.OriginalRepliedMessageSid) {
    const { handleCorrection } = await import("./correct");
    const result = await handleCorrection(db, inbound.id, payload);
    return { status: "processed", result };
  }

  // Loose text with no reply context: help message, nothing persisted beyond the inbound row.
  await sendWhatsAppSafe(db, {
    to: payload.From,
    body: HELP_MESSAGE,
    kind: "help",
    receiptId: null,
    templateSid: env.templateErrorSid,
    templateVariables: buildErrorNotice(HELP_MESSAGE).templateVariables,
  });
  return { status: "ignored", reason: "no_context" };
}

/** State-aware duplicate handling: terminal → discard, stuck → resume. */
async function handleDuplicate(db: Db, payload: InboundPayload): Promise<InboundResult> {
  const { data: receipt } = await db
    .from("wa_receipts")
    .select("*")
    .eq("twilio_message_sid", payload.MessageSid)
    .maybeSingle();

  if (!receipt) {
    if (isImageMessage(payload)) {
      // Crash between the inbound insert and the receipt insert: create it now.
      const { data: inbound } = await db
        .from("wa_inbound_messages")
        .select("id")
        .eq("twilio_message_sid", payload.MessageSid)
        .single();
      if (inbound) {
        const { data: created, error } = await db
          .from("wa_receipts")
          .insert({
            inbound_message_id: inbound.id,
            twilio_message_sid: payload.MessageSid,
            sender_phone: payload.From,
            status: "received",
          })
          .select("*")
          .single();
        if (!error && created) {
          const result = await runReceiptPipeline(db, created, payload);
          return { status: "processed", receiptId: created.id, result };
        }
      }
    }
    // Text duplicates (corrections) are not replayed.
    return { status: "duplicate" };
  }

  if (TERMINAL_STATUSES.includes(receipt.status)) {
    return { status: "duplicate" };
  }
  if (receipt.status === "registered") {
    // Registered but a summary send may have been lost mid-crash; piggyback
    // at the top of processInbound already retried. Nothing else to do.
    return { status: "duplicate" };
  }
  if (receipt.status === "correcting") {
    // Intentional: a webhook retry never re-enters an active correction.
    // If the claim was abandoned by a crash, the stale-claim recovery in
    // correct.ts (>5 min) unblocks it on the partner's next message.
    return { status: "duplicate" };
  }

  const result = await runReceiptPipeline(db, receipt, payload);
  return { status: "processed", receiptId: receipt.id, result };
}

/**
 * Receipt pipeline, resumable from any persisted state:
 * received → stored → extracted → (unclassified | registered | rejected_* | *_failed)
 */
export async function runReceiptPipeline(
  db: Db,
  receipt: WaReceiptRow,
  payload: Pick<InboundPayload, "MediaUrl0" | "MediaContentType0">,
): Promise<string> {
  const env = getWaEnv();

  // --- Stage 1: download media + store evidence + phash ---------------------
  if (receipt.status === "received") {
    if (!payload.MediaUrl0) {
      await notifySender(db, receipt, "No pude descargar la imagen; reenvíala por favor.");
      return "media_url_missing";
    }
    let buffer: Buffer;
    let contentType: string;
    try {
      ({ buffer, contentType } = await downloadMedia(payload.MediaUrl0));
    } catch (error) {
      await db
        .from("wa_receipts")
        .update({ error_detail: `media download: ${String(error)}`, updated_at: new Date().toISOString() })
        .eq("id", receipt.id);
      await notifySender(db, receipt, "No pude descargar la imagen; reenvíala por favor.");
      return "media_download_failed";
    }

    const ext = contentType.includes("png") ? "png" : contentType.includes("webp") ? "webp" : "jpg";
    const storagePath = `${receipt.id}.${ext}`;
    const upload = await db.storage
      .from(env.storageBucket)
      .upload(storagePath, buffer, { contentType, upsert: true });
    if (upload.error) {
      await db
        .from("wa_receipts")
        .update({ error_detail: `storage upload: ${upload.error.message}`, updated_at: new Date().toISOString() })
        .eq("id", receipt.id);
      await notifySender(db, receipt, "Error temporal guardando la evidencia; reenvía la foto en unos minutos.");
      return "storage_upload_failed";
    }

    let phash: string | null = null;
    try {
      phash = await computePhash(buffer);
    } catch (error) {
      console.error("[wa] phash failed (continuing without it):", error);
    }

    await transition(db, receipt.id, ["received"], "stored", {
      image_storage_path: storagePath,
      image_phash: phash,
      error_detail: null,
    });
    receipt = { ...receipt, status: "stored", image_storage_path: storagePath, image_phash: phash };
  }

  // --- Stage 2: perceptual dedupe (retry-aware) ------------------------------
  if (receipt.status === "stored" || receipt.status === "extraction_failed_transient") {
    if (receipt.image_phash) {
      const dedupe = await phashLookup(db, receipt);
      if (dedupe.duplicateOf) {
        await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "rejected_duplicate_image", {
          business_dupe_of: dedupe.duplicateOf,
          error_detail: `phash match with receipt ${dedupe.duplicateOf}`,
        });
        await notifySender(db, receipt, "♻️ Esa foto ya fue procesada antes; no la registré de nuevo.");
        return "rejected_duplicate_image";
      }
      if (dedupe.superseded.length > 0) {
        // Same photo, previous attempt failed: this message is a retry.
        await db
          .from("wa_receipts")
          .update({ status: "superseded", updated_at: new Date().toISOString() })
          .in("id", dedupe.superseded)
          .in("status", [...RETRY_STATUSES, "received", "stored"]);
      }
    }

    // --- Stage 3: extraction --------------------------------------------------
    const { data: file, error: downloadError } = await db.storage
      .from(env.storageBucket)
      .download(receipt.image_storage_path!);
    if (downloadError || !file) {
      await notifySender(db, receipt, "Error temporal leyendo la evidencia; reenvía la foto.");
      return "storage_download_failed";
    }
    const buffer = Buffer.from(await file.arrayBuffer());
    const contentType = payload.MediaContentType0 ?? (receipt.image_storage_path!.endsWith("png") ? "image/png" : "image/jpeg");

    let extraction: Extraction;
    try {
      extraction = await extractReceipt(buffer, contentType);
    } catch (error) {
      if (error instanceof TransientExtractionError) {
        await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "extraction_failed_transient", {
          error_detail: error.message,
        });
        await notifySender(db, receipt, "El servicio de lectura está ocupado; reenvía la foto en unos minutos.");
        return "extraction_failed_transient";
      }
      await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "extraction_failed", {
        error_detail: error instanceof Error ? error.message : String(error),
      });
      await notifySender(db, receipt, "No pude procesar la imagen. Intenta con otra captura del comprobante.");
      return "extraction_failed";
    }

    if (!extraction.is_bank_receipt) {
      await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "rejected_not_receipt", {
        extraction: extraction as unknown as Database["public"]["Tables"]["wa_receipts"]["Update"]["extraction"],
      });
      await notifySender(db, receipt, "Eso no parece un comprobante bancario, así que no registré nada.");
      return "rejected_not_receipt";
    }
    if (!extraction.is_legible || extraction.amount === null || extraction.date === null) {
      await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "rejected_illegible", {
        extraction: extraction as unknown as Database["public"]["Tables"]["wa_receipts"]["Update"]["extraction"],
      });
      await notifySender(db, receipt, "No pude leer el monto o la fecha; reenvía una captura más clara del comprobante.");
      return "rejected_illegible";
    }

    await transition(db, receipt.id, ["stored", "extraction_failed_transient"], "extracted", {
      extraction: extraction as unknown as Database["public"]["Tables"]["wa_receipts"]["Update"]["extraction"],
      error_detail: null,
    });
    receipt = { ...receipt, status: "extracted", extraction: extraction as unknown as WaReceiptRow["extraction"] };
  }

  // --- Stage 4: classification + registration -------------------------------
  if (receipt.status === "extracted") {
    const extraction = extractionSchema.parse(receipt.extraction);
    const accounts = await loadOwnAccounts(db);
    const classification = classifyReceipt(extraction, accounts);

    if (classification.kind === "unclassified") {
      await transition(db, receipt.id, ["extracted"], "unclassified", { error_detail: classification.reason });
      const notice = buildUnclassifiedNotice(extraction, classification.reason);
      for (const partner of env.allowedNumbers) {
        await sendWhatsAppSafe(db, {
          to: partner,
          body: notice.body,
          kind: "unclassified_notice",
          receiptId: receipt.id,
          templateSid: env.templateUnclassifiedSid,
          templateVariables: notice.templateVariables,
        });
      }
      return "unclassified";
    }

    const accountsById = new Map(accounts.map((a) => [a.id, a]));
    const outcome = await registerClassified(db, receipt, extraction, classification, accountsById);
    return outcome.outcome;
  }

  return receipt.status;
}

/**
 * App-side phash scan (90-day window, tiny volume). LIVE matches (and fresh
 * in-flight rows) reject the new photo; failed/stale matches mean the partner
 * is retrying — they get superseded and the pipeline continues.
 */
async function phashLookup(
  db: Db,
  receipt: WaReceiptRow,
): Promise<{ duplicateOf: string | null; superseded: string[] }> {
  const env = getWaEnv();
  const since = new Date(Date.now() - 90 * 24 * 3600 * 1000).toISOString();
  const { data: candidates, error } = await db
    .from("wa_receipts")
    .select("id, status, image_phash, updated_at")
    .neq("id", receipt.id)
    .not("image_phash", "is", null)
    .gte("created_at", since);
  if (error) throw new Error(`[wa] phash scan failed: ${error.message}`);

  const tenMinutesAgo = Date.now() - 10 * 60 * 1000;
  let duplicateOf: string | null = null;
  const superseded: string[] = [];

  for (const candidate of candidates ?? []) {
    if (hammingDistance(receipt.image_phash!, candidate.image_phash!) > env.phashThreshold) continue;

    const isFreshInFlight =
      (candidate.status === "received" || candidate.status === "stored") &&
      new Date(candidate.updated_at).getTime() >= tenMinutesAgo;

    if (LIVE_STATUSES.includes(candidate.status) || isFreshInFlight) {
      duplicateOf = duplicateOf ?? candidate.id;
    } else if (
      RETRY_STATUSES.includes(candidate.status) ||
      candidate.status === "received" ||
      candidate.status === "stored"
    ) {
      superseded.push(candidate.id);
    }
  }
  return { duplicateOf, superseded };
}
