import { createHmac, timingSafeEqual } from "crypto";

import type { SupabaseClient } from "@supabase/supabase-js";

import { getWaEnv } from "./env";

import type { Database, WaOutboundKind } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

const TWILIO_API = "https://api.twilio.com/2010-04-01";
/** Twilio error: freeform message outside the 24h customer-service window. */
const OUT_OF_WINDOW_CODE = 63016;

function authHeader(): string {
  const env = getWaEnv();
  return `Basic ${Buffer.from(`${env.twilioAccountSid}:${env.twilioAuthToken}`).toString("base64")}`;
}

interface SendResult {
  sid: string;
  usedTemplate: boolean;
}

async function postMessage(params: URLSearchParams): Promise<{ ok: boolean; code: number | null; sid: string | null; detail: string }> {
  const env = getWaEnv();
  const res = await fetch(`${TWILIO_API}/Accounts/${env.twilioAccountSid}/Messages.json`, {
    method: "POST",
    headers: {
      Authorization: authHeader(),
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });
  const body = (await res.json().catch(() => ({}))) as {
    sid?: string;
    code?: number;
    message?: string;
  };
  if (!res.ok) {
    return { ok: false, code: body.code ?? res.status, sid: null, detail: body.message ?? `HTTP ${res.status}` };
  }
  return { ok: true, code: null, sid: body.sid ?? null, detail: "" };
}

/**
 * Sends a WhatsApp message: freeform first, falling back to the pre-approved
 * Content Template when Twilio reports the 24h window is closed (63016).
 * Twilio does not expose the window state reliably, so the error-code
 * fallback is the deterministic strategy.
 *
 * On success the outbound SID is persisted in wa_outbound_messages so
 * reply-based corrections can resolve back to the receipt.
 */
export async function sendWhatsApp(
  db: Db,
  options: {
    to: string;
    body: string;
    kind: WaOutboundKind;
    receiptId: string | null;
    templateSid?: string | null;
    templateVariables?: Record<string, string>;
  },
): Promise<SendResult> {
  const env = getWaEnv();

  const freeform = new URLSearchParams({ To: options.to, From: env.twilioWaFrom, Body: options.body });
  let result = await postMessage(freeform);
  let usedTemplate = false;

  if (!result.ok && result.code === OUT_OF_WINDOW_CODE && options.templateSid) {
    const templated = new URLSearchParams({
      To: options.to,
      From: env.twilioWaFrom,
      ContentSid: options.templateSid,
      ContentVariables: JSON.stringify(options.templateVariables ?? {}),
    });
    result = await postMessage(templated);
    usedTemplate = true;
  }

  if (!result.ok || !result.sid) {
    throw new Error(`[wa] Twilio send failed (${result.code}): ${result.detail}`);
  }

  const { error } = await db.from("wa_outbound_messages").insert({
    receipt_id: options.receiptId,
    twilio_message_sid: result.sid,
    to_phone: options.to,
    kind: options.kind,
    used_template: usedTemplate,
    body: options.body,
  });
  if (error) {
    // The message DID go out; a missing row only degrades reply-resolution.
    console.error(`[wa] failed to persist outbound ${result.sid}: ${error.message}`);
  }

  return { sid: result.sid, usedTemplate };
}

/** Sends with up to 2 retries; returns null instead of throwing on failure. */
export async function sendWhatsAppSafe(
  db: Db,
  options: Parameters<typeof sendWhatsApp>[1],
): Promise<SendResult | null> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await sendWhatsApp(db, options);
    } catch (error) {
      console.error(`[wa] send attempt ${attempt + 1} to ${options.to} failed:`, error);
    }
  }
  return null;
}

/**
 * Downloads a Twilio media resource (basic auth). The URL arrives from the
 * webhook payload, so it is pinned to api.twilio.com over https — otherwise a
 * compromised caller could point the backend (and its Twilio credentials) at
 * an arbitrary or internal host (SSRF).
 */
export async function downloadMedia(url: string): Promise<{ buffer: Buffer; contentType: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== "api.twilio.com") {
    throw new Error(`[wa] refusing media download from ${parsed.hostname}`);
  }
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, { headers: { Authorization: authHeader() }, redirect: "follow" });
    if (res.ok) {
      const buffer = Buffer.from(await res.arrayBuffer());
      return { buffer, contentType: res.headers.get("content-type") ?? "image/jpeg" };
    }
    lastError = `HTTP ${res.status}`;
  }
  throw new Error(`[wa] media download failed: ${lastError}`);
}

/** Lists inbound message SIDs of the last N hours (reconciliation cron). */
export async function listRecentInboundSids(hours: number): Promise<
  Array<{ sid: string; from: string; body: string; numMedia: number; mediaUrl: string | null; mediaContentType: string | null }>
> {
  const env = getWaEnv();
  const since = new Date(Date.now() - hours * 3600 * 1000);
  const results: Array<{ sid: string; from: string; body: string; numMedia: number; mediaUrl: string | null; mediaContentType: string | null }> = [];

  let url: string | null =
    `${TWILIO_API}/Accounts/${env.twilioAccountSid}/Messages.json?To=${encodeURIComponent(env.twilioWaFrom)}&DateSent%3E=${since.toISOString().slice(0, 10)}&PageSize=100`;

  while (url) {
    const res: Response = await fetch(url, { headers: { Authorization: authHeader() } });
    if (!res.ok) throw new Error(`[wa] Twilio message list failed: HTTP ${res.status}`);
    const page = (await res.json()) as {
      messages: Array<{
        sid: string;
        from: string;
        body: string;
        num_media: string;
        date_sent: string | null;
        subresource_uris?: { media?: string };
      }>;
      next_page_uri: string | null;
    };
    for (const m of page.messages) {
      results.push({
        sid: m.sid,
        from: m.from,
        body: m.body ?? "",
        numMedia: Number(m.num_media ?? "0"),
        mediaUrl: Number(m.num_media ?? "0") > 0 && m.subresource_uris?.media
          ? `https://api.twilio.com${m.subresource_uris.media.replace(/\.json$/, "")}`
          : null,
        mediaContentType: null,
      });
    }
    url = page.next_page_uri ? `https://api.twilio.com${page.next_page_uri}` : null;
  }
  return results;
}

/** Resolves the first media item of a message (reconciliation cron). */
export async function getFirstMediaUrl(
  messageSid: string,
): Promise<{ url: string; contentType: string } | null> {
  const env = getWaEnv();
  const res = await fetch(`${TWILIO_API}/Accounts/${env.twilioAccountSid}/Messages/${messageSid}/Media.json`, {
    headers: { Authorization: authHeader() },
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { media_list: Array<{ sid: string; content_type: string }> };
  const media = body.media_list?.[0];
  if (!media) return null;
  return {
    url: `${TWILIO_API}/Accounts/${env.twilioAccountSid}/Messages/${messageSid}/Media/${media.sid}`,
    contentType: media.content_type,
  };
}

/**
 * Validates X-Twilio-Signature for the direct fallback webhook:
 * HMAC-SHA1 over the full URL + form params sorted by key, base64.
 */
export function validateTwilioSignature(
  signature: string | null,
  url: string,
  params: Record<string, string>,
): boolean {
  if (!signature) return false;
  const env = getWaEnv();
  const data = url + Object.keys(params).sort().map((key) => key + params[key]).join("");
  const expected = createHmac("sha1", env.twilioAuthToken).update(Buffer.from(data, "utf-8")).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Constant-time comparison for the internal n8n API key. */
export function validInternalApiKey(header: string | null): boolean {
  if (!header) return false;
  const env = getWaEnv();
  const a = Buffer.from(env.internalApiKey);
  const b = Buffer.from(header);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Constant-time check of the Vercel cron Authorization header. */
export function validCronSecret(authorization: string | null): boolean {
  const env = getWaEnv();
  if (!env.cronSecret || !authorization) return false;
  const a = Buffer.from(`Bearer ${env.cronSecret}`);
  const b = Buffer.from(authorization);
  return a.length === b.length && timingSafeEqual(a, b);
}
