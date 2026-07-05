import { NextResponse } from "next/server";

import { getWaEnv } from "@/lib/wa/env";
import { processInbound } from "@/lib/wa/inbound";
import { validateTwilioSignature } from "@/lib/wa/twilio";

/**
 * Twilio Fallback URL: invoked directly by Twilio (form-encoded) when n8n did
 * not answer the primary webhook. Twilio does NOT retry inbound webhooks, so
 * without this fallback an n8n outage silently loses the message.
 *
 * Responds empty TwiML immediately semantics-wise, but processing is done
 * inline (Twilio's fallback has already been "lost" once; better to spend the
 * time than to drop it — the payload is identical to the primary webhook).
 */
export const maxDuration = 120;

export async function POST(request: Request) {
  const form = await request.formData();
  const params: Record<string, string> = {};
  for (const [key, value] of form.entries()) {
    if (typeof value === "string") params[key] = value;
  }

  // Twilio signs the exact URL it called. Prefer the fixed configured base
  // (WA_PUBLIC_URL) over the client-controlled Host header; the signature
  // itself binds the URL, so this mainly removes preview/custom-domain
  // ambiguity.
  const url = new URL(request.url);
  const env = getWaEnv();
  const signedUrl = env.publicUrl
    ? `${env.publicUrl}${url.pathname}${url.search}`
    : `https://${request.headers.get("host") ?? url.host}${url.pathname}${url.search}`;

  if (!validateTwilioSignature(request.headers.get("x-twilio-signature"), signedUrl, params)) {
    return NextResponse.json({ error: "invalid_signature" }, { status: 403 });
  }

  try {
    await processInbound({
      MessageSid: params.MessageSid,
      From: params.From,
      Body: params.Body,
      NumMedia: params.NumMedia,
      MediaUrl0: params.MediaUrl0,
      MediaContentType0: params.MediaContentType0,
      OriginalRepliedMessageSid: params.OriginalRepliedMessageSid,
    });
  } catch (error) {
    // Never bounce Twilio's single fallback attempt; the reconcile cron sweeps.
    console.error("[wa] inbound-twilio failed:", error);
  }

  return new NextResponse('<?xml version="1.0" encoding="UTF-8"?><Response></Response>', {
    status: 200,
    headers: { "Content-Type": "text/xml" },
  });
}
