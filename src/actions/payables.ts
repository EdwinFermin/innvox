"use server";

import { revalidatePath } from "next/cache";

import { assertAccountsInBranch, assertBranchAccess } from "@/lib/auth/branch-scope";
import { requireAuth, requirePermission } from "@/lib/auth/guards";
import { assertNotFutureDate } from "@/lib/system-clock";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { dateOnlyToISOString } from "@/utils/dates";

interface CreatePayableData {
  branch_id?: string | null;
  name: string;
  amount: number;
  due_date: string;
  description?: string | null;
  status: string;
}

export async function createPayable(data: CreatePayableData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);
  await assertBranchAccess(session, supabase, data.branch_id);

  const { error } = await supabase.from("payables").insert({
    branch_id: data.branch_id ?? null,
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
      `Error al crear la cuenta por pagar: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/payables");
}

interface PayPayableData {
  payableId: string;
  amount: number;
  expenseTypeId: string;
  bankAccountId: string;
  date: string;
}

export async function payPayable(data: PayPayableData) {
  const session = await requireAuth();
  await assertNotFutureDate(data.date);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { data: payable, error: findError } = await supabase
    .from("payables")
    .select("branch_id")
    .eq("id", data.payableId)
    .maybeSingle();

  if (findError) {
    throw new Error(`Error al buscar la cuenta por pagar: ${findError.message}`);
  }
  if (!payable) {
    throw new Error("La cuenta por pagar no existe.");
  }

  await assertBranchAccess(session, supabase, payable.branch_id);
  if (payable.branch_id) {
    await assertAccountsInBranch(session, supabase, payable.branch_id, [data.bankAccountId]);
  }

  const { error } = await supabase.rpc("pay_payable", {
    p_payable_id: data.payableId,
    p_amount: data.amount,
    p_expense_type_id: data.expenseTypeId,
    p_bank_account_id: data.bankAccountId,
    p_date: dateOnlyToISOString(data.date),
    p_created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al registrar el pago: ${error.message}`);
  }

  revalidatePath("/dashboard/payables");
  revalidatePath("/dashboard/transactions/expenses");
  revalidatePath("/dashboard/bank-accounts");
}

export async function voidPayablePayment(paymentId: string) {
  await requirePermission(PERMISSIONS.dataDelete);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("void_payable_payment", {
    p_payment_id: paymentId,
  });

  if (error) {
    throw new Error(`Error al anular el pago: ${error.message}`);
  }

  revalidatePath("/dashboard/payables");
  revalidatePath("/dashboard/transactions/expenses");
  revalidatePath("/dashboard/bank-accounts");
}

export async function deletePayable(id: string) {
  await requirePermission(PERMISSIONS.dataDelete);

  const supabase = await getSupabaseServerClient();

  const { count, error: paymentsError } = await supabase
    .from("payable_payments")
    .select("id", { count: "exact", head: true })
    .eq("payable_id", id);

  if (paymentsError) {
    throw new Error(`Error al validar los pagos: ${paymentsError.message}`);
  }
  if ((count ?? 0) > 0) {
    throw new Error(
      "La cuenta por pagar tiene pagos registrados. Anula los pagos antes de eliminarla.",
    );
  }

  const { error } = await supabase
    .from("payables")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(
      `Error al eliminar la cuenta por pagar: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/payables");
}
