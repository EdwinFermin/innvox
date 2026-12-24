"use server";

import { redirect } from "next/navigation";

import { requireAuth } from "@/lib/auth/guards";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { buildRedirect, issueCode, parseAuthorizeRequest } from "@/lib/mcp/oauth";
import { getSupabaseServerClient } from "@/lib/supabase/server";

const AUTHORIZE_FIELDS = [
  "client_id",
  "redirect_uri",
  "response_type",
  "code_challenge",
  "code_challenge_method",
  "state",
] as const;

export async function decideAuthorization(formData: FormData) {
  const session = await requireAuth();

  const params = Object.fromEntries(
    AUTHORIZE_FIELDS.map((name) => {
      const value = formData.get(name);
      return [name, typeof value === "string" && value ? value : null];
    }),
  );
  const request = await parseAuthorizeRequest(params);

  if (formData.get("decision") !== "approve") {
    redirect(buildRedirect(request, { error: "access_denied" }));
  }

  const userId = await resolveSessionUserId(session, await getSupabaseServerClient());
  const code = await issueCode(request, userId);
  redirect(buildRedirect(request, { code }));
}
