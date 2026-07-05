import { NextResponse } from "next/server";

import { getSupabaseServerClient } from "@/lib/supabase/server";
import { getWaTypeIds, loadOwnAccounts } from "@/lib/wa/accounts";
import { getWaEnv, missingWaEnv } from "@/lib/wa/env";
import { countStuckReceipts } from "@/lib/wa/notify";
import { validInternalApiKey } from "@/lib/wa/twilio";

/**
 * Operational health (DECISIÓN PROPUESTA in the plan): validates the env FKs
 * that would otherwise only explode at registration time (WA_PARTNER_USERS
 * UUIDs, WA_DEFAULT_BRANCH_ID) and exposes the stuck-receipts alarm.
 */
export async function GET(request: Request) {
  if (!validInternalApiKey(request.headers.get("x-internal-api-key"))) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const missingEnv = missingWaEnv();
  if (missingEnv.length > 0) {
    return NextResponse.json({ ok: false, missing_env: missingEnv }, { status: 503 });
  }

  const env = getWaEnv();
  const db = await getSupabaseServerClient();
  const problems: string[] = [];

  let accounts = 0;
  try {
    accounts = (await loadOwnAccounts(db)).length;
    if (accounts === 0) problems.push("no active bank accounts with account_number");
  } catch (error) {
    problems.push(`accounts: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    await getWaTypeIds(db);
  } catch {
    problems.push("'WhatsApp' income/expense types missing — apply migration 027");
  }

  const { data: branch } = await db.from("branches").select("id").eq("id", env.defaultBranchId).maybeSingle();
  if (!branch) problems.push(`WA_DEFAULT_BRANCH_ID '${env.defaultBranchId}' not found in branches`);

  const partnerIds = Object.values(env.partnerUsers);
  if (partnerIds.length > 0) {
    const { data: users } = await db.from("users").select("id").in("id", partnerIds);
    const found = new Set((users ?? []).map((u) => u.id));
    for (const [phone, id] of Object.entries(env.partnerUsers)) {
      if (!found.has(id)) problems.push(`WA_PARTNER_USERS: user ${id} (${phone}) not found`);
    }
  }

  const { error: bucketError } = await db.storage.from(env.storageBucket).list("", { limit: 1 });
  if (bucketError) problems.push(`storage bucket '${env.storageBucket}': ${bucketError.message}`);

  const stuck = await countStuckReceipts(db);

  return NextResponse.json({
    ok: problems.length === 0,
    model: env.anthropicModel,
    accounts,
    template_configured: Boolean(env.templateSummarySid && env.templateUnclassifiedSid && env.templateErrorSid),
    stuck_receipts: stuck,
    problems,
  });
}
