import type { SupabaseClient } from "@supabase/supabase-js";

import type { OwnAccount } from "./types";

import type { Database } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

/**
 * Loads the business's own bank accounts for classification.
 * account_number is free-form TEXT (may contain dashes/spaces/masking),
 * so both sides of the suffix match are normalized to digits only.
 */
export async function loadOwnAccounts(db: Db): Promise<OwnAccount[]> {
  const [{ data: accounts, error }, { data: branches, error: branchError }] = await Promise.all([
    db
      .from("bank_accounts")
      .select("id, bank_name, account_number, currency, account_type, is_active")
      .eq("account_type", "bank")
      .eq("is_active", true),
    db.from("bank_account_branches").select("bank_account_id, branch_id"),
  ]);
  if (error) throw new Error(`[wa] loading accounts failed: ${error.message}`);
  if (branchError) throw new Error(`[wa] loading account branches failed: ${branchError.message}`);

  const branchesByAccount = new Map<string, string[]>();
  for (const row of branches ?? []) {
    const list = branchesByAccount.get(row.bank_account_id) ?? [];
    list.push(row.branch_id);
    branchesByAccount.set(row.bank_account_id, list);
  }

  const result: OwnAccount[] = [];
  for (const account of accounts ?? []) {
    if (!account.bank_name || !account.account_number) continue;
    const digits = account.account_number.replace(/\D/g, "");
    if (digits.length < 2) continue;
    result.push({
      id: account.id,
      bankName: account.bank_name,
      accountDigits: digits,
      currency: account.currency as "DOP" | "USD",
      branchIds: branchesByAccount.get(account.id) ?? [],
    });
  }
  return result;
}

/**
 * Resolves the catch-all 'WhatsApp' movement types seeded by migration 027.
 * Throws if the migration has not been applied.
 */
export async function getWaTypeIds(db: Db): Promise<{ incomeTypeId: string; expenseTypeId: string }> {
  const [{ data: income, error: incomeError }, { data: expense, error: expenseError }] = await Promise.all([
    db.from("income_types").select("id").eq("name", "WhatsApp").limit(1).maybeSingle(),
    db.from("expense_types").select("id").eq("name", "WhatsApp").limit(1).maybeSingle(),
  ]);
  if (incomeError || expenseError) {
    throw new Error(`[wa] loading WhatsApp types failed: ${incomeError?.message ?? expenseError?.message}`);
  }
  if (!income || !expense) {
    throw new Error("[wa] 'WhatsApp' income/expense types not found — apply migration 027");
  }
  return { incomeTypeId: income.id, expenseTypeId: expense.id };
}

/** Branch for a bot movement: the account's only branch, else the default. */
export function deriveBranchId(account: OwnAccount, defaultBranchId: string): string {
  return account.branchIds.length === 1 ? account.branchIds[0] : defaultBranchId;
}
