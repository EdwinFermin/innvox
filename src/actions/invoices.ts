"use server";

import { revalidatePath } from "next/cache";

import { assertBranchAccess } from "@/lib/auth/branch-scope";
import { can } from "@/lib/auth/can";
import { requireAuth, requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { generateInvoiceNumber } from "@/utils/tools";

interface UpdateInvoiceData {
  id: string;
  clientId: string;
  description: string;
  amount: number;
  montoExento: number;
  montoGravado: number;
  itbis: number;
}

interface IssueIncomeInvoiceData {
  incomeId: string;
  invoiceType: "FISCAL" | "CONSUMO";
  clientId: string;
  description: string;
  amount: number;
  montoExento: number;
  montoGravado: number;
  itbis: number;
}

// Issues the fiscal receipt of an income. The NCF is assigned here.
export async function issueIncomeInvoice(data: IssueIncomeInvoiceData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { data: income, error: incomeError } = await supabase
    .from("incomes")
    .select("branch_id")
    .eq("id", data.incomeId)
    .maybeSingle();

  if (incomeError) {
    throw new Error(`Error al buscar el ingreso: ${incomeError.message}`);
  }
  if (!income) {
    throw new Error("El ingreso no existe.");
  }
  await assertBranchAccess(session, supabase, income.branch_id);

  const { data: invoice, error } = await supabase.rpc("issue_income_invoice", {
    p_income_id: data.incomeId,
    p_invoice_id: generateInvoiceNumber(),
    p_invoice_type: data.invoiceType,
    p_client_id: data.clientId,
    p_description: data.description,
    p_amount: data.amount,
    p_monto_exento: data.montoExento,
    p_monto_gravado: data.montoGravado,
    p_itbis: data.itbis,
    p_created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al emitir la factura: ${error.message}`);
  }

  revalidatePath("/dashboard/transactions/incomes");

  return invoice;
}

// Updates an issued invoice in place. The invoice number and its NCF never change.
export async function updateInvoice(data: UpdateInvoiceData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const userId = await resolveSessionUserId(session, supabase);

  const { data: existing, error: findError } = await supabase
    .from("invoices")
    .select("created_by, user_id")
    .eq("id", data.id)
    .maybeSingle();

  if (findError) {
    throw new Error(`Error al buscar la factura: ${findError.message}`);
  }
  if (!existing) {
    throw new Error("La factura no existe.");
  }

  const isOwner = userId !== null && (existing.created_by ?? existing.user_id) === userId;
  if (!isOwner && !can(session.user.role, PERMISSIONS.dataDelete)) {
    throw new Error("Solo puedes editar tus propias facturas.");
  }

  const { error } = await supabase
    .from("invoices")
    .update({
      client_id: data.clientId,
      description: data.description,
      amount: data.amount,
      monto_exento: data.montoExento,
      monto_gravado: data.montoGravado,
      itbis: data.itbis,
    })
    .eq("id", data.id);

  if (error) {
    throw new Error(`Error al actualizar la factura: ${error.message}`);
  }

  revalidatePath("/dashboard/transactions/incomes");
}

export async function deleteInvoice(id: string) {
  await requirePermission(PERMISSIONS.dataDelete);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("delete_invoice", {
    p_invoice_id: id,
  });

  if (error) {
    throw new Error(`Error al eliminar la factura: ${error.message}`);
  }

  revalidatePath("/dashboard/transactions/incomes");
}
