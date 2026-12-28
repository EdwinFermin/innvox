"use server";

import { revalidatePath } from "next/cache";

import { assertAccountsInBranch, assertBranchAccess } from "@/lib/auth/branch-scope";
import { requireAuth, requirePermission } from "@/lib/auth/guards";
import { assertNotFutureDate } from "@/lib/system-clock";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { dateOnlyToISOString } from "@/utils/dates";

interface CreateReceivableData {
  branch_id?: string | null;
  client_id: string;
  name: string;
  amount: number;
  due_date: string;
  description?: string | null;
  status: string;
}

interface PayReceivableData {
  receivableId: string;
  amount: number;
  incomeTypeId?: string | null;
  bankAccountId: string;
  date: string;
}

export async function createReceivable(data: CreateReceivableData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);
  await assertBranchAccess(session, supabase, data.branch_id);

  const { error } = await supabase.from("receivables").insert({
    branch_id: data.branch_id ?? null,
    client_id: data.client_id,
    name: data.name,
    amount: data.amount,
    paid_amount: data.status.toLowerCase() === "pagado" ? data.amount : 0,
    due_date: dateOnlyToISOString(data.due_date),
    description: data.description ?? null,
    status: data.status,
    created_by: createdBy,
  });

  if (error) {
    throw new Error(
      `Error al crear la cuenta por cobrar: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/receivables");
}

export async function payReceivable(data: PayReceivableData) {
  const session = await requireAuth();
  await assertNotFutureDate(data.date);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { data: receivable, error: findError } = await supabase
    .from("receivables")
    .select("branch_id")
    .eq("id", data.receivableId)
    .maybeSingle();

  if (findError) {
    throw new Error(`Error al buscar la cuenta por cobrar: ${findError.message}`);
  }
  if (!receivable) {
    throw new Error("La cuenta por cobrar no existe.");
  }

  await assertBranchAccess(session, supabase, receivable.branch_id);
  if (receivable.branch_id) {
    await assertAccountsInBranch(session, supabase, receivable.branch_id, [data.bankAccountId]);
  }

  const { error } = await supabase.rpc("pay_receivable", {
    p_receivable_id: data.receivableId,
    p_amount: data.amount,
    p_income_type_id: data.incomeTypeId ?? null,
    p_bank_account_id: data.bankAccountId,
    p_date: dateOnlyToISOString(data.date),
    p_created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al registrar el cobro: ${error.message}`);
  }

  revalidatePath("/dashboard/receivables");
  revalidatePath("/dashboard/transactions/incomes");
  revalidatePath("/dashboard/bank-accounts");
}

export async function voidReceivablePayment(paymentId: string) {
  await requirePermission(PERMISSIONS.dataDelete);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("void_receivable_payment", {
    p_payment_id: paymentId,
  });

  if (error) {
    throw new Error(`Error al anular el cobro: ${error.message}`);
  }

  revalidatePath("/dashboard/receivables");
  revalidatePath("/dashboard/transactions/incomes");
  revalidatePath("/dashboard/bank-accounts");
}

export async function deleteReceivable(id: string) {
  await requirePermission(PERMISSIONS.dataDelete);

  const supabase = await getSupabaseServerClient();

  const { count, error: paymentsError } = await supabase
    .from("receivable_payments")
    .select("id", { count: "exact", head: true })
    .eq("receivable_id", id);

  if (paymentsError) {
    throw new Error(`Error al validar los cobros: ${paymentsError.message}`);
  }
  if ((count ?? 0) > 0) {
    throw new Error(
      "La cuenta por cobrar tiene cobros registrados. Anula los cobros antes de eliminarla.",
    );
  }

  const { error } = await supabase
    .from("receivables")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(
      `Error al eliminar la cuenta por cobrar: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/receivables");
}
