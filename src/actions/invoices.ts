"use server";

import { revalidatePath } from "next/cache";

import { can } from "@/lib/auth/can";
import { requireAuth, requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";

interface UpdateInvoiceData {
  id: string;
  clientId: string;
  description: string;
  amount: number;
  montoExento: number;
  montoGravado: number;
  itbis: number;
}

interface CreateInvoiceData {
  id: string;
  invoiceType: string;
  clientId?: string | null;
  description?: string | null;
  amount: number;
  montoExento?: number;
  montoGravado?: number;
  itbis?: number;
  userId?: string | null;
}

export async function createInvoice(data: CreateInvoiceData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  // Generate NCF via RPC
  const { data: ncf, error: ncfError } = await supabase.rpc("generate_ncf");

  if (ncfError) {
    throw new Error(`Error al generar el NCF: ${ncfError.message}`);
  }

  // Insert the invoice
  const { data: created, error } = await supabase.from("invoices").insert({
    id: data.id,
    invoice_type: data.invoiceType,
    ncf,
    client_id: data.clientId ?? null,
    description: data.description ?? null,
    amount: data.amount,
    monto_exento: data.montoExento ?? 0,
    monto_gravado: data.montoGravado ?? 0,
    itbis: data.itbis ?? 0,
    user_id: data.userId ?? null,
    created_by: createdBy,
  }).select("ncf, created_at").single();

  if (error) {
    throw new Error(`Error al crear la factura: ${error.message}`);
  }

  revalidatePath("/dashboard/invoices");

  return { ncf: created.ncf, createdAt: created.created_at, createdBy };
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

  revalidatePath("/dashboard/invoices");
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

  revalidatePath("/dashboard/invoices");
}
