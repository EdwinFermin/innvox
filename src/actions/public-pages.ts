"use server";

// Reads for the pages customers open without signing in. They are public
// endpoints: return only what those pages show.

import type { PublicBankAccount } from "@/lib/public-accounts";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import type { LinkPayment } from "@/types/link-payment.types";

export type PublicLinkPayment = Pick<LinkPayment, "id" | "amount" | "payment_url">;

const isBranchId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 100;

export async function getPendingBranchPayment(branchId: string): Promise<PublicLinkPayment | null> {
  if (!isBranchId(branchId)) return null;

  const supabase = await getSupabaseServerClient();
  const { data, error } = await supabase
    .from("link_payments")
    .select("id, amount, payment_url")
    .eq("branch_id", branchId)
    .eq("status", "pending")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error("No se pudo cargar el pago pendiente.");
  return data;
}

export async function getPublicBranchAccounts(branchId: string): Promise<PublicBankAccount[]> {
  if (!isBranchId(branchId)) return [];

  const supabase = await getSupabaseServerClient();
  const { data: junctionRows, error: junctionError } = await supabase
    .from("bank_account_branches")
    .select("bank_account_id")
    .eq("branch_id", branchId);

  if (junctionError) throw new Error("No se pudieron cargar las cuentas.");

  const accountIds = (junctionRows ?? []).map((row) => row.bank_account_id);
  if (accountIds.length === 0) return [];

  const { data, error } = await supabase
    .from("bank_accounts")
    .select("id, account_name, bank_name, account_number, currency, icon_url, account_type")
    .in("id", accountIds)
    .eq("is_active", true)
    .eq("account_type", "bank")
    .eq("is_public", true);

  if (error) throw new Error("No se pudieron cargar las cuentas.");
  return (data ?? []) as PublicBankAccount[];
}
