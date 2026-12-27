"use client";

import React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { createOperatingCostExpense } from "@/actions/operating-costs";
import { BankAccountOptionContent } from "@/components/bank-account-option-content";
import { BalanceImpact } from "@/components/dashboard/balance-impact";
import { Checkbox } from "@/components/ui/checkbox";
import { FormDialog } from "@/components/ui/form-dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useConfigs } from "@/hooks/use-configs";
import { accountSupportsBranch } from "@/lib/bank-accounts";
import { formatMoney } from "@/lib/format-currency";
import { useAuthStore } from "@/store/auth";
import { OperatingCost } from "@/types/operating-cost.types";
import { getTodayDateKey } from "@/utils/dates";

const schema = z.object({
  amount: z.coerce.number().positive("Monto inválido"),
  bankAccountId: z.string().min(1, "La cuenta es obligatoria"),
  date: z.string().min(1, "La fecha es obligatoria"),
  description: z.string().trim().max(200, "Máximo 200 caracteres").optional(),
});

type FormValues = z.input<typeof schema>;

interface Props {
  cost: OperatingCost | null;
  branchName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function OperatingCostExpenseDialog({ cost, branchName, open, onOpenChange }: Props) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const { data: configs } = useConfigs();
  const { data: bankAccounts } = useBankAccounts(user?.id || "");

  const [includeLBTR, setIncludeLBTR] = React.useState(false);
  const [includeTransferTax, setIncludeTransferTax] = React.useState(false);

  const lbtrFeeAmount = Number(configs.LBTR_FEE?.amount) || 0;
  const transferTaxPercentage = Number(configs.TRANSFER_TAX?.percentage) || 0;

  const {
    register,
    handleSubmit,
    formState: { errors, isValid },
    reset,
    setValue,
    watch,
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: { bankAccountId: "", date: getTodayDateKey(), description: "" },
  });

  const selectedAccountId = watch("bankAccountId");

  const availableAccounts = React.useMemo(() => {
    if (!cost) return [];
    return bankAccounts.filter(
      (account) => accountSupportsBranch(account, cost.branch_id) && account.currency === cost.currency,
    );
  }, [bankAccounts, cost]);

  const selectedAccount = React.useMemo(
    () => availableAccounts.find((account) => account.id === selectedAccountId) ?? null,
    [availableAccounts, selectedAccountId],
  );

  const currentAmount = Number(watch("amount")) || 0;
  const computedLBTR = includeLBTR ? lbtrFeeAmount : 0;
  const computedTax = includeTransferTax
    ? Math.round(currentAmount * (transferTaxPercentage / 100) * 100) / 100
    : 0;

  const { mutate, isPending } = useMutation({
    mutationFn: async (data: FormValues) => {
      if (!cost) throw new Error("No hay costo seleccionado");

      await createOperatingCostExpense({
        operatingCostId: cost.id,
        amount: Number(data.amount),
        bankAccountId: data.bankAccountId,
        date: data.date,
        description: data.description || undefined,
        lbtrFee: computedLBTR > 0 ? computedLBTR : undefined,
        transferTax: computedTax > 0 ? computedTax : undefined,
      });
    },
    onSuccess: () => {
      toast.success("Gasto registrado");
      queryClient.invalidateQueries({ queryKey: ["operatingCosts"] });
      queryClient.invalidateQueries({ queryKey: ["expenses"] });
      queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
      queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
      onOpenChange(false);
    },
    onError: (error: Error) => {
      toast.error(error?.message || "Ocurrió un error inesperado.");
    },
  });

  // Auto-select when only one option is available
  React.useEffect(() => {
    if (availableAccounts.length === 1 && !selectedAccountId) {
      setValue("bankAccountId", availableAccounts[0].id, { shouldValidate: true });
    }
  }, [availableAccounts, selectedAccountId, setValue]);

  React.useEffect(() => {
    if (!open || !cost) return;

    setIncludeLBTR(false);
    setIncludeTransferTax(false);
    reset({
      amount: cost.default_amount,
      bankAccountId: "",
      date: getTodayDateKey(),
      description: "",
    });
  }, [cost, open, reset]);

  if (!cost) return null;

  const canEditAmount = cost.allows_custom_amount;

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Registrar gasto"
      description={`${cost.name}${branchName ? ` · ${branchName}` : ""}. El gasto queda enlazado a este costo operativo.`}
      contentClassName="sm:max-w-xl"
      onSubmit={handleSubmit((values) => mutate(values))}
      isSubmitting={isPending}
      canSubmit={isValid}
      submitLabel="Registrar gasto"
      submittingLabel="Registrando…"
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="dashboard-field">
          <label htmlFor="opc-amount" className="dashboard-field-label">
            Monto ({cost.currency})
          </label>
          <Input
            id="opc-amount"
            type="number"
            step="0.01"
            min="0"
            placeholder="0.00"
            className="h-11 w-full rounded-2xl border-input bg-background"
            {...register("amount")}
            disabled={isPending || !canEditAmount}
          />
          <p className="dashboard-field-hint">
            {canEditAmount
              ? `Monto habitual: ${formatMoney(cost.default_amount, cost.currency)}. Puedes ajustarlo.`
              : "Este costo tiene un monto fijo."}
          </p>
          {errors.amount && <p className="dashboard-field-error">{errors.amount.message}</p>}
        </div>

        <div className="dashboard-field">
          <label htmlFor="opc-date" className="dashboard-field-label">
            Fecha
          </label>
          <Input
            id="opc-date"
            type="date"
            max={getTodayDateKey()}
            className="h-11 w-full rounded-2xl border-input bg-background"
            {...register("date")}
            disabled={isPending}
          />
          {errors.date && <p className="dashboard-field-error">{errors.date.message}</p>}
        </div>
      </div>

      <div className="dashboard-field">
        <label className="dashboard-field-label">Cuenta financiera</label>
        <Select
          value={selectedAccountId}
          onValueChange={(val) => setValue("bankAccountId", val, { shouldValidate: true })}
          disabled={isPending}
        >
          <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
            {selectedAccount ? (
              <BankAccountOptionContent account={selectedAccount} />
            ) : (
              <SelectValue placeholder="Selecciona la cuenta" />
            )}
          </SelectTrigger>
          <SelectContent>
            {availableAccounts.map((account) => (
              <SelectItem key={account.id} value={account.id} className="py-2">
                <BankAccountOptionContent account={account} />
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {availableAccounts.length === 0 ? (
          <p className="dashboard-field-hint">
            La sucursal no tiene cuentas activas en {cost.currency}.
          </p>
        ) : null}
        {errors.bankAccountId && (
          <p className="dashboard-field-error">{errors.bankAccountId.message}</p>
        )}
      </div>

      <div className="dashboard-field">
        <label htmlFor="opc-description" className="dashboard-field-label">
          Descripción (opcional)
        </label>
        <Input
          id="opc-description"
          placeholder={cost.name}
          className="h-11 w-full rounded-2xl border-input bg-background"
          {...register("description")}
          disabled={isPending}
        />
        <p className="dashboard-field-hint">Si la dejas vacía se usa el nombre del costo.</p>
        {errors.description && <p className="dashboard-field-error">{errors.description.message}</p>}
      </div>

      {lbtrFeeAmount > 0 || transferTaxPercentage > 0 ? (
        <div className="space-y-3">
          <p className="dashboard-field-label">Comisiones</p>

          {lbtrFeeAmount > 0 ? (
            <div className="flex items-center gap-2">
              <Checkbox
                id="opcIncludeLBTR"
                checked={includeLBTR}
                onCheckedChange={(checked) => setIncludeLBTR(checked === true)}
                disabled={isPending}
              />
              <label htmlFor="opcIncludeLBTR" className="cursor-pointer text-sm">
                Incluir comisión LBTR ({formatMoney(lbtrFeeAmount, cost.currency)})
              </label>
            </div>
          ) : null}

          {transferTaxPercentage > 0 ? (
            <div className="flex items-center gap-2">
              <Checkbox
                id="opcIncludeTransferTax"
                checked={includeTransferTax}
                onCheckedChange={(checked) => setIncludeTransferTax(checked === true)}
                disabled={isPending}
              />
              <label htmlFor="opcIncludeTransferTax" className="cursor-pointer text-sm">
                Incluir impuesto de transferencia ({transferTaxPercentage}%)
              </label>
            </div>
          ) : null}
        </div>
      ) : null}

      <BalanceImpact
        account={selectedAccount}
        lines={[
          { label: "Este gasto", amount: -currentAmount },
          { label: "Comisión LBTR", amount: -computedLBTR },
          { label: `Impuesto (${transferTaxPercentage}%)`, amount: -computedTax },
        ]}
      />
    </FormDialog>
  );
}
