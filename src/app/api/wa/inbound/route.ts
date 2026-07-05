import { NextResponse } from "next/server";
import { z } from "zod";

import { processInbound } from "@/lib/wa/inbound";
import { validInternalApiKey } from "@/lib/wa/twilio";

/**
 * Inbound endpoint for n8n (JSON). n8n already ACKed Twilio; this call is
 * synchronous and idempotent by MessageSid — n8n retries on 500 and the
 * retry RESUMES a receipt stuck mid-pipeline instead of duplicating it.
 *
 * Vision extraction can take 10-30s: keep n8n's HTTP timeout ABOVE this
 * maxDuration (150s vs 120s) so n8n never aborts a request Vercel would
 * still have answered.
 */
export const maxDuration = 120;

const payloadSchema = z.object({
  MessageSid: z.string().min(10),
  From: z.string().min(5),
  Body: z.string().optional(),
  NumMedia: z.string().optional(),
  MediaUrl0: z.string().url().optional(),
  MediaContentType0: z.string().optional(),
  OriginalRepliedMessageSid: z.string().optional(),
});

export async function POST(request: Request) {
  if (!validInternalApiKey(request.headers.get("x-internal-api-key"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let payload;
  try {
    payload = payloadSchema.parse(await request.json());
  } catch (error) {
    return NextResponse.json(
      { error: "invalid_payload", detail: error instanceof Error ? error.message : String(error) },
      { status: 422 },
    );
  }

  try {
    const result = await processInbound(payload);
    return NextResponse.json(result);
  } catch (error) {
    console.error("[wa] inbound failed:", error);
    return NextResponse.json({ error: "internal" }, { status: 500 });
  }
}
