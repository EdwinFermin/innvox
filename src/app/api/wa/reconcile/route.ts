import { NextResponse } from "next/server";

import { getSupabaseServerClient } from "@/lib/supabase/server";
import { getWaEnv } from "@/lib/wa/env";
import { processInbound } from "@/lib/wa/inbound";
import { getFirstMediaUrl, listRecentInboundSids, validCronSecret } from "@/lib/wa/twilio";

/**
 * Daily reconciliation (Vercel cron, GET): lists the last 48h of inbound
 * WhatsApp messages from the Twilio Messages API and processes any MessageSid
 * missing from wa_inbound_messages. Covers "n8n ACKed Twilio and crashed
 * before calling innvox" — a loss no webhook retry would ever surface.
 */
export const maxDuration = 300;

export async function GET(request: Request) {
  const env = getWaEnv();
  if (!validCronSecret(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const db = await getSupabaseServerClient();
  const recent = await listRecentInboundSids(48);
  const allowed = recent.filter((m) => env.allowedNumbers.includes(m.from));

  const { data: known } = await db
    .from("wa_inbound_messages")
    .select("twilio_message_sid")
    .in("twilio_message_sid", allowed.map((m) => m.sid));
  const knownSids = new Set((known ?? []).map((row) => row.twilio_message_sid));

  const missing = allowed.filter((m) => !knownSids.has(m.sid));
  const results: Array<{ sid: string; status: string }> = [];

  for (const message of missing) {
    try {
      let mediaUrl: string | undefined;
      let mediaContentType: string | undefined;
      if (message.numMedia > 0) {
        const media = await getFirstMediaUrl(message.sid);
        mediaUrl = media?.url;
        mediaContentType = media?.contentType;
      }
      const result = await processInbound({
        MessageSid: message.sid,
        From: message.from,
        Body: message.body,
        NumMedia: String(message.numMedia),
        MediaUrl0: mediaUrl,
        MediaContentType0: mediaContentType,
      });
      results.push({ sid: message.sid, status: `${result.status}${result.result ? `:${result.result}` : ""}` });
    } catch (error) {
      console.error(`[wa] reconcile failed for ${message.sid}:`, error);
      results.push({ sid: message.sid, status: "error" });
    }
  }

  return NextResponse.json({ scanned: allowed.length, missing: missing.length, results });
}
