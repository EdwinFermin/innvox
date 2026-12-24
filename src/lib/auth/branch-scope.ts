import type { Session } from "next-auth";

import type { SupabaseClient } from "@supabase/supabase-js";

import { normalizeRole } from "@/lib/auth/roles";

/**
 * Branches the user is limited to, or null when they may see all of them.
 * A USER without branches gets an empty list, which means none. Read from the
 * database so a change made by an admin applies without a new login.
 */
export async function getBranchScope(
  session: Session,
  supabase: SupabaseClient,
): Promise<string[] | null> {
  if (normalizeRole(session.user.role) !== "USER") return null;

  const { data, error } = await supabase
    .from("user_branches")
    .select("branch_id")
    .eq("user_id", session.user.id);

  if (error) {
    throw new Error(`Error al validar tus sucursales: ${error.message}`);
  }
  return (data ?? []).map((row) => row.branch_id as string);
}

export async function assertBranchAccess(
  session: Session,
  supabase: SupabaseClient,
  branchId: string | null | undefined,
) {
  const scope = await getBranchScope(session, supabase);
  if (scope && (!branchId || !scope.includes(branchId))) {
    throw new Error("No tienes acceso a la sucursal seleccionada.");
  }
}

/** For users limited to branches, every account must belong to `branchId`. */
export async function assertAccountsInBranch(
  session: Session,
  supabase: SupabaseClient,
  branchId: string,
  accountIds: (string | null | undefined)[],
) {
  const ids = Array.from(new Set(accountIds.filter((id): id is string => !!id)));
  if (normalizeRole(session.user.role) !== "USER" || ids.length === 0) return;

  const { data, error } = await supabase
    .from("bank_account_branches")
    .select("bank_account_id")
    .eq("branch_id", branchId)
    .in("bank_account_id", ids);

  if (error) {
    throw new Error(`Error al validar la cuenta: ${error.message}`);
  }

  const allowed = new Set((data ?? []).map((row) => row.bank_account_id));
  if (ids.some((id) => !allowed.has(id))) {
    throw new Error("La cuenta financiera no pertenece a la sucursal seleccionada.");
  }
}
