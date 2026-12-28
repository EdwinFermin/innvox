"use server";

import { revalidatePath } from "next/cache";

import { requirePermission } from "@/lib/auth/guards";
import { assertNotFutureDate } from "@/lib/system-clock";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { OperatingCostFrequency } from "@/types/operating-cost.types";
import { dateOnlyToISOString } from "@/utils/dates";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CreateOperatingCostData {
  branchId: string;
  expenseTypeId: string;
  name: string;
  defaultAmount: number;
  currency: "DOP" | "USD";
  allowsCustomAmount: boolean;
  frequency: OperatingCostFrequency;
  customIntervalDays?: number | null;
  dayOfMonth?: number | null;
  description?: string | null;
}

interface UpdateOperatingCostData {
  branchId?: string;
  expenseTypeId?: string;
  name?: string;
  defaultAmount?: number;
  currency?: "DOP" | "USD";
  allowsCustomAmount?: boolean;
  frequency?: OperatingCostFrequency;
  customIntervalDays?: number | null;
  dayOfMonth?: number | null;
  description?: string | null;
}

interface CreateOperatingCostExpenseData {
  operatingCostId: string;
  amount: number;
  bankAccountId: string;
  /** YYYY-MM-DD */
  date: string;
  description?: string;
  lbtrFee?: number;
  transferTax?: number;
}

// ---------------------------------------------------------------------------
// CRUD – Operating Costs (admin only)
// ---------------------------------------------------------------------------

export async function createOperatingCost(data: CreateOperatingCostData) {
  const session = await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { error } = await supabase.from("operating_costs").insert({
    branch_id: data.branchId,
    expense_type_id: data.expenseTypeId,
    name: data.name,
    default_amount: data.defaultAmount,
    currency: data.currency,
    allows_custom_amount: data.allowsCustomAmount,
    frequency: data.frequency,
    custom_interval_days: data.customIntervalDays ?? null,
    day_of_month: data.dayOfMonth ?? null,
    description: data.description ?? null,
    created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al crear el costo operativo: ${error.message}`);
  }

  revalidatePath("/dashboard/costos-operativos");
}

export async function updateOperatingCost(
  id: string,
  data: UpdateOperatingCostData,
) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase
    .from("operating_costs")
    .update({
      branch_id: data.branchId,
      expense_type_id: data.expenseTypeId,
      name: data.name,
      default_amount: data.defaultAmount,
      currency: data.currency,
      allows_custom_amount: data.allowsCustomAmount,
      frequency: data.frequency,
      custom_interval_days: data.customIntervalDays,
      day_of_month: data.dayOfMonth,
      description: data.description,
    })
    .eq("id", id);

  if (error) {
    throw new Error(
      `Error al actualizar el costo operativo: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/costos-operativos");
}

export async function toggleOperatingCostActive(
  id: string,
  isActive: boolean,
) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase
    .from("operating_costs")
    .update({ is_active: isActive })
    .eq("id", id);

  if (error) {
    throw new Error(
      `Error al cambiar estado del costo operativo: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/costos-operativos");
}

export async function deleteOperatingCost(id: string) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase
    .from("operating_costs")
    .delete()
    .eq("id", id);

  if (error) {
    throw new Error(`Error al eliminar el costo operativo: ${error.message}`);
  }

  revalidatePath("/dashboard/costos-operativos");
}

// ---------------------------------------------------------------------------
// Expense from an operating cost (admin only)
// ---------------------------------------------------------------------------

export async function createOperatingCostExpense(data: CreateOperatingCostExpenseData) {
  const session = await requirePermission(PERMISSIONS.settingsManage);
  await assertNotFutureDate(data.date);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { error } = await supabase.rpc("create_operating_cost_expense", {
    p_operating_cost_id: data.operatingCostId,
    p_amount: data.amount,
    p_date: dateOnlyToISOString(data.date),
    p_bank_account_id: data.bankAccountId,
    p_description: data.description ?? null,
    p_created_by: createdBy,
    p_lbtr_fee: data.lbtrFee ?? 0,
    p_transfer_tax: data.transferTax ?? 0,
  });

  if (error) {
    throw new Error(`Error al registrar el gasto: ${error.message}`);
  }

  revalidatePath("/dashboard");
  revalidatePath("/dashboard/costos-operativos");
  revalidatePath("/dashboard/transactions/expenses");
}
