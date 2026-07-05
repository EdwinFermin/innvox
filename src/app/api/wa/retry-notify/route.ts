import { NextResponse } from "next/server";

import { getSupabaseServerClient } from "@/lib/supabase/server";
import { retryPendingNotifications } from "@/lib/wa/notify";
import { validCronSecret, validInternalApiKey } from "@/lib/wa/twilio";

/**
 * Re-delivers pending summaries/notices (Vercel cron GET, or manual POST with
 * the internal API key). Also runs as piggyback on every inbound webhook.
 */
export const maxDuration = 60;

async function run() {
  const db = await getSupabaseServerClient();
  const sent = await retryPendingNotifications(db);
  return NextResponse.json({ sent });
}

export async function GET(request: Request) {
  if (!validCronSecret(request.headers.get("authorization"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return run();
}

export async function POST(request: Request) {
  if (!validInternalApiKey(request.headers.get("x-internal-api-key"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  return run();
}
