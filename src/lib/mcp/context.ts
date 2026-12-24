import type { Session } from "next-auth";

import type { SupabaseClient } from "@supabase/supabase-js";

import { getBranchScope } from "@/lib/auth/branch-scope";
import { normalizeRole } from "@/lib/auth/roles";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export interface McpContext {
  supabase: SupabaseClient;
  /** Same shape the dashboard guards expect, built from the token's user. */
  session: Session;
  userId: string;
  /** Branches the user is limited to; null means all. */
  branchScope: string[] | null;
}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

/**
 * Who the request acts as. Role and branches come from the database on every
 * request, so a change made by an admin applies without reconnecting.
 */
export async function loadMcpContext(userId: string): Promise<McpContext | null> {
  const supabase: SupabaseClient = await getSupabaseServerClient();

  const { data: user, error } = await supabase
    .from("users")
    .select("id, name, email, type")
    .eq("id", userId)
    .maybeSingle();

  if (error) throw new Error(`Error al cargar el usuario: ${error.message}`);
  if (!user) return null;

  const session: Session = {
    user: { id: user.id, name: user.name, email: user.email, role: normalizeRole(user.type), branchIds: [] },
    expires: new Date(Date.now() + 60_000).toISOString(),
  };

  return { supabase, session, userId: user.id, branchScope: await getBranchScope(session, supabase) };
}

function errorMessage(error: unknown) {
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  return "Ocurrió un error inesperado.";
}

/** Runs a tool body and reports what it returns or throws as a tool result. */
export async function toolResult(body: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await body()) }] };
  } catch (error) {
    return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
  }
}

/** Branches a query may read: the one asked for, or everything in scope. */
export function branchFilter(context: McpContext, branchId?: string): string[] | null {
  if (!branchId) return context.branchScope;
  if (context.branchScope && !context.branchScope.includes(branchId)) {
    throw new Error("No tienes acceso a la sucursal seleccionada.");
  }
  return [branchId];
}
