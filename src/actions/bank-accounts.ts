"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { getBranchScope } from "@/lib/auth/branch-scope";
import { can } from "@/lib/auth/can";
import { requirePermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { assertNotFutureDate } from "@/lib/system-clock";
import type { Database } from "@/lib/supabase/types";
import { dateOnlyToISOString } from "@/utils/dates";

interface CreateBankAccountData {
  accountType: "bank" | "petty_cash";
  bankName?: string | null;
  accountNumber?: string | null;
  accountName: string;
  iconUrl?: string | null;
  currentBalance?: number;
  currency?: "DOP" | "USD";
  isActive?: boolean;
  isPublic?: boolean | null;
  branchIds: string[];
}

interface UpdateBankAccountData {
  accountType?: "bank" | "petty_cash";
  bankName?: string | null;
  accountNumber?: string | null;
  accountName?: string;
  iconUrl?: string | null;
  currency?: "DOP" | "USD";
  isActive?: boolean;
  isPublic?: boolean | null;
  branchIds?: string[];
}

interface TransferFundsData {
  sourceAccountId: string;
  destAccountId: string;
  amount: number;
  description?: string | null;
  lbtrFee?: number;
  transferTax?: number;
  date?: string | null;
}

const transferFundsSchema = z
  .object({
    sourceAccountId: z.string().uuid(),
    destAccountId: z.string().uuid(),
    amount: z.coerce.number().positive(),
    description: z.string().trim().min(1).nullable().optional(),
    lbtrFee: z.coerce.number().min(0).optional(),
    transferTax: z.coerce.number().min(0).optional(),
    date: z.string().min(1).nullable().optional(),
  })
  .refine((value) => value.sourceAccountId !== value.destAccountId, {
    message: "La cuenta origen y la cuenta destino deben ser distintas.",
  });

interface AdjustBalanceData {
  bankAccountId: string;
  targetBalance: number;
  description?: string | null;
}

interface WithdrawFundsData {
  bankAccountId: string;
  amount: number;
  description?: string | null;
  createReceivable?: boolean;
  receivableClientId?: string | null;
  receivableBranchId?: string | null;
  receivableDueDate?: string | null;
  expenseBranchId?: string | null;
  expenseTypeId?: string | null;
}

export async function createBankAccount(data: CreateBankAccountData) {
  const session = await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { data: inserted, error } = await supabase
    .from("bank_accounts")
    .insert({
      account_type: data.accountType,
      bank_name: data.bankName ?? null,
      account_number: data.accountNumber ?? null,
      account_name: data.accountName,
      icon_url: data.iconUrl ?? null,
      current_balance: data.currentBalance ?? 0,
      currency: data.currency ?? "DOP",
      is_active: data.isActive ?? true,
      is_public: data.isPublic ?? null,
      created_by: createdBy,
    })
    .select("id")
    .single();

  if (error || !inserted) {
    throw new Error(`Error al crear la cuenta bancaria: ${error?.message}`);
  }

  // Link the account to the specified branches
  if (data.branchIds.length > 0) {
    const rows = data.branchIds.map((branchId) => ({
      bank_account_id: inserted.id,
      branch_id: branchId,
    }));

    const { error: linkError } = await supabase
      .from("bank_account_branches")
      .insert(rows);

    if (linkError) {
      throw new Error(
        `Error al asignar sucursales a la cuenta: ${linkError.message}`,
      );
    }
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function updateBankAccount(
  id: string,
  data: UpdateBankAccountData,
) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const updatePayload: Database["public"]["Tables"]["bank_accounts"]["Update"] = {};
  if (data.accountType !== undefined) updatePayload.account_type = data.accountType;
  if (data.bankName !== undefined) updatePayload.bank_name = data.bankName;
  if (data.accountNumber !== undefined) updatePayload.account_number = data.accountNumber;
  if (data.accountName !== undefined) updatePayload.account_name = data.accountName;
  if (data.iconUrl !== undefined) updatePayload.icon_url = data.iconUrl;
  if (data.currency !== undefined) updatePayload.currency = data.currency;
  if (data.isActive !== undefined) updatePayload.is_active = data.isActive;
  if (data.isPublic !== undefined) updatePayload.is_public = data.isPublic;

  if (Object.keys(updatePayload).length > 0) {
    const { error } = await supabase
      .from("bank_accounts")
      .update(updatePayload)
      .eq("id", id);

    if (error) {
      throw new Error(
        `Error al actualizar la cuenta bancaria: ${error.message}`,
      );
    }
  }

  // Replace branch associations if provided
  if (data.branchIds !== undefined) {
    const { error: deleteError } = await supabase
      .from("bank_account_branches")
      .delete()
      .eq("bank_account_id", id);

    if (deleteError) {
      throw new Error(
        `Error al actualizar sucursales de la cuenta: ${deleteError.message}`,
      );
    }

    if (data.branchIds.length > 0) {
      const rows = data.branchIds.map((branchId) => ({
        bank_account_id: id,
        branch_id: branchId,
      }));

      const { error: insertError } = await supabase
        .from("bank_account_branches")
        .insert(rows);

      if (insertError) {
        throw new Error(
          `Error al asignar sucursales a la cuenta: ${insertError.message}`,
        );
      }
    }
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function deleteBankAccount(id: string) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("delete_bank_account", {
    p_bank_account_id: id,
  });

  if (error) {
    throw new Error(`Error al eliminar la cuenta bancaria: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function toggleBankAccountActive(id: string, isActive: boolean) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase
    .from("bank_accounts")
    .update({ is_active: isActive })
    .eq("id", id);

  if (error) {
    throw new Error(
      `Error al cambiar el estado de la cuenta: ${error.message}`,
    );
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function transferFunds(data: TransferFundsData) {
  const session = await requirePermission(PERMISSIONS.cashboxTransfer);
  const validated = transferFundsSchema.parse(data);
  if (validated.date) {
    await assertNotFutureDate(validated.date);
  }

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  // Without settings.manage the transfer leaves a petty cash of the user's
  // branches, goes to an account of those branches and carries no fees.
  if (!can(session.user.role, PERMISSIONS.settingsManage)) {
    const scope = (await getBranchScope(session, supabase)) ?? [];
    const ids = [validated.sourceAccountId, validated.destAccountId];
    const [accounts, links] = await Promise.all([
      supabase.from("bank_accounts").select("id, account_type, is_active").in("id", ids),
      supabase.from("bank_account_branches").select("bank_account_id, branch_id").in("bank_account_id", ids),
    ]);
    const lookupError = accounts.error ?? links.error;
    if (lookupError) {
      throw new Error(`Error al validar las cuentas: ${lookupError.message}`);
    }

    const inScope = (id: string) => {
      const account = accounts.data?.find((item) => item.id === id);
      const reachable = links.data?.some(
        (row) => row.bank_account_id === id && scope.includes(row.branch_id),
      );
      return account?.is_active && reachable ? account : null;
    };
    if (inScope(validated.sourceAccountId)?.account_type !== "petty_cash") {
      throw new Error("Solo puedes transferir desde la caja de tu sucursal.");
    }
    if (!inScope(validated.destAccountId)) {
      throw new Error("La cuenta destino no pertenece a tu sucursal.");
    }
    if ((validated.lbtrFee ?? 0) > 0 || (validated.transferTax ?? 0) > 0) {
      throw new Error("Las transferencias desde caja no llevan comisiones.");
    }
  }

  const { error } = await supabase.rpc("transfer_funds", {
    p_source_account_id: validated.sourceAccountId,
    p_dest_account_id: validated.destAccountId,
    p_amount: validated.amount,
    p_description: validated.description ?? null,
    p_created_by: createdBy,
    p_lbtr_fee: validated.lbtrFee ?? 0,
    p_transfer_tax: validated.transferTax ?? 0,
    ...(validated.date ? { p_date: dateOnlyToISOString(validated.date) } : {}),
  });

  if (error) {
    throw new Error(`Error al transferir fondos: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function reverseTransfer(bankTransactionId: string) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("reverse_transfer", {
    p_bank_transaction_id: bankTransactionId,
  });

  if (error) {
    throw new Error(`Error al anular la transferencia: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function reverseBankMovement(bankTransactionId: string) {
  await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();

  const { error } = await supabase.rpc("reverse_bank_movement", {
    p_bank_transaction_id: bankTransactionId,
  });

  if (error) {
    throw new Error(`Error al anular el movimiento: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
  revalidatePath("/dashboard/transactions/incomes");
  revalidatePath("/dashboard/transactions/expenses");
  revalidatePath("/dashboard/receivables");
}

export async function adjustBalance(data: AdjustBalanceData) {
  const session = await requirePermission(PERMISSIONS.settingsManage);

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { error } = await supabase.rpc("adjust_balance", {
    p_bank_account_id: data.bankAccountId,
    p_target_balance: data.targetBalance,
    p_description: data.description ?? null,
    p_created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al ajustar el balance: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
}

export async function withdrawFunds(data: WithdrawFundsData) {
  const session = await requirePermission(PERMISSIONS.settingsManage);

  if (!data.createReceivable) {
    if (!data.expenseBranchId || !data.expenseTypeId) {
      throw new Error("El retiro debe registrarse como gasto o como cuenta por cobrar.");
    }
    if (
      session.user.role === "USER" &&
      !(session.user.branchIds ?? []).includes(data.expenseBranchId)
    ) {
      throw new Error("No tienes acceso a la sucursal seleccionada.");
    }
  }

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { error } = await supabase.rpc("withdraw_funds", {
    p_bank_account_id: data.bankAccountId,
    p_amount: data.amount,
    p_description: data.description ?? null,
    p_created_by: createdBy,
    p_create_receivable: data.createReceivable ?? false,
    p_receivable_client_id: data.receivableClientId ?? null,
    p_receivable_branch_id: data.receivableBranchId ?? null,
    p_receivable_due_date: data.receivableDueDate ?? null,
    p_expense_branch_id: data.createReceivable ? null : data.expenseBranchId ?? null,
    p_expense_type_id: data.createReceivable ? null : data.expenseTypeId ?? null,
  });

  if (error) {
    throw new Error(`Error al realizar el retiro: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
  revalidatePath("/dashboard/receivables");
  revalidatePath("/dashboard/transactions/expenses");
}

const categorizeBankTransactionSchema = z.object({
  bankTransactionId: z.string().uuid(),
  kind: z.enum(["income", "expense"]),
  branchId: z.string().min(1),
  typeId: z.string().uuid(),
});

export async function categorizeBankTransaction(
  data: z.infer<typeof categorizeBankTransactionSchema>,
) {
  const session = await requirePermission(PERMISSIONS.settingsManage);
  const validated = categorizeBankTransactionSchema.parse(data);

  if (
    session.user.role === "USER" &&
    !(session.user.branchIds ?? []).includes(validated.branchId)
  ) {
    throw new Error("No tienes acceso a la sucursal seleccionada.");
  }

  const supabase = await getSupabaseServerClient();
  const createdBy = await resolveSessionUserId(session, supabase);

  const { error } = await supabase.rpc("categorize_bank_transaction", {
    p_bank_transaction_id: validated.bankTransactionId,
    p_kind: validated.kind,
    p_branch_id: validated.branchId,
    p_type_id: validated.typeId,
    p_created_by: createdBy,
  });

  if (error) {
    throw new Error(`Error al categorizar el movimiento: ${error.message}`);
  }

  revalidatePath("/dashboard/bank-accounts");
  revalidatePath("/dashboard/transactions/incomes");
  revalidatePath("/dashboard/transactions/expenses");
}
