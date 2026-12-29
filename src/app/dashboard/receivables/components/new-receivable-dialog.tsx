import React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { PlusCircle } from "lucide-react";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { BankAccountOptionContent } from "@/components/bank-account-option-content";
import { ClientsCombobox } from "@/components/clients-combobox";
import { BalanceImpact } from "@/components/dashboard/balance-impact";
import { createReceivable, createReceivableWithExpense } from "@/actions/receivables";
import { useClients } from "@/hooks/use-clients";
import { Button } from "@/components/ui/button";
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
import { Textarea } from "@/components/ui/textarea";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useBranches } from "@/hooks/use-branches";
import { useConfigs } from "@/hooks/use-configs";
import { useExpenseTypes } from "@/hooks/use-expense-types";
import { accountSupportsBranch } from "@/lib/bank-accounts";
import { formatMoney } from "@/lib/format-currency";
import { useAuthStore } from "@/store/auth";
import { getDateInputValue, getTodayDateKey } from "@/utils/dates";

const newReceivableSchema = z.object({
  branch_id: z.string().min(1, "La sucursal es obligatoria"),
  client_id: z.string().min(1, "El cliente es obligatorio"),
  amount: z.coerce.number().positive("Monto inválido"),
  due_date: z.string().min(1, "La fecha de vencimiento es obligatoria"),
  status: z.string().min(1, "El estado es obligatorio"),
  description: z.string().min(1, "La descripción es obligatoria"),
  generate_expense: z.boolean(),
  expense_type_id: z.string(),
  bank_account_id: z.string(),
  expense_date: z.string(),
}).superRefine((values, ctx) => {
  if (!values.generate_expense) return;

  if (!values.expense_type_id) {
    ctx.addIssue({ code: "custom", path: ["expense_type_id"], message: "El tipo de gasto es obligatorio" });
  }
  if (!values.bank_account_id) {
    ctx.addIssue({ code: "custom", path: ["bank_account_id"], message: "La cuenta financiera es obligatoria" });
  }
  if (!values.expense_date) {
    ctx.addIssue({ code: "custom", path: ["expense_date"], message: "La fecha del gasto es obligatoria" });
  }
});

type NewReceivableValues = z.infer<typeof newReceivableSchema>;
type NewReceivableFormValues = z.input<typeof newReceivableSchema>;

const getDefaultValues = (branchId = ""): Partial<NewReceivableFormValues> => ({
  branch_id: branchId,
  status: "pendiente",
  due_date: getTodayDateKey(),
  generate_expense: false,
  expense_type_id: "",
  bank_account_id: "",
  expense_date: getTodayDateKey(),
});

interface NewReceivableDialogProps {
  /** Pass `null` to render no trigger, when the open state is controlled. */
  trigger?: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function NewReceivableDialog({
  trigger,
  open: controlledOpen,
  onOpenChange,
}: NewReceivableDialogProps = {}) {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = onOpenChange ?? setInternalOpen;
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const { data: branches } = useBranches(
    user?.id || "",
    user?.type === "USER" ? user?.branch_ids : undefined,
  );
  const { data: clients } = useClients(user?.id || "");
  const { data: expenseTypes } = useExpenseTypes(user?.id || "");
  const { data: bankAccounts } = useBankAccounts(user?.id || "");
  const { data: configs } = useConfigs();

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
    control,
  } = useForm<NewReceivableFormValues>({
    resolver: zodResolver(newReceivableSchema),
    mode: "onChange",
    defaultValues: getDefaultValues(),
  });

  // Branch users usually have a single branch: never make them pick it.
  React.useEffect(() => {
    if (open && branches.length === 1) {
      setValue("branch_id", branches[0].id, { shouldValidate: true });
    }
  }, [branches, open, setValue]);

  const branchId = watch("branch_id");
  const generateExpense = watch("generate_expense");
  const selectedAccountId = watch("bank_account_id");

  // Receivables are in DOP, so the expense has to come out of a DOP account.
  const availableAccounts = React.useMemo(
    () =>
      branchId
        ? bankAccounts.filter(
            (account) => account.currency === "DOP" && accountSupportsBranch(account, branchId),
          )
        : [],
    [bankAccounts, branchId],
  );

  const selectedAccount = React.useMemo(
    () => availableAccounts.find((account) => account.id === selectedAccountId) ?? null,
    [availableAccounts, selectedAccountId],
  );

  // Auto-select when only one option is available
  React.useEffect(() => {
    if (generateExpense && availableAccounts.length === 1 && !selectedAccountId) {
      setValue("bank_account_id", availableAccounts[0].id, { shouldValidate: true });
    }
  }, [availableAccounts, generateExpense, selectedAccountId, setValue]);

  const currentAmount = Number(watch("amount")) || 0;
  const computedLBTR = includeLBTR ? lbtrFeeAmount : 0;
  const computedTax = includeTransferTax
    ? Math.round(currentAmount * (transferTaxPercentage / 100) * 100) / 100
    : 0;

  const resetForm = () => {
    setIncludeLBTR(false);
    setIncludeTransferTax(false);
    reset(getDefaultValues(branches.length === 1 ? branches[0].id : ""));
  };

  const toggleGenerateExpense = (checked: boolean) => {
    setValue("generate_expense", checked, { shouldValidate: true });
    // The client owes what was just paid: it cannot start as collected.
    if (checked && watch("status") === "pagado") {
      setValue("status", "pendiente", { shouldValidate: true });
    }
  };

  const { mutate, isPending } = useMutation({
    mutationFn: async (data: NewReceivableValues) => {
      if (!user?.id) {
        throw new Error("No se encontró el usuario autenticado.");
      }

      const clientName = clients.find((c) => c.id === data.client_id)?.name;

      const receivable = {
        branch_id: data.branch_id,
        client_id: data.client_id,
        name: clientName ?? "Cliente",
        amount: Number(data.amount),
        due_date: data.due_date,
        description: data.description,
        status: data.status,
      };

      if (!data.generate_expense) {
        await createReceivable(receivable);
        return;
      }

      await createReceivableWithExpense({
        ...receivable,
        expense: {
          expenseTypeId: data.expense_type_id,
          bankAccountId: data.bank_account_id,
          date: data.expense_date,
          lbtrFee: computedLBTR > 0 ? computedLBTR : undefined,
          transferTax: computedTax > 0 ? computedTax : undefined,
        },
      });
    },
    onSuccess: (_result, data) => {
      toast.success(
        data.generate_expense ? "Cuenta por cobrar y gasto registrados" : "Cuenta por cobrar registrada",
      );
      queryClient.invalidateQueries({ queryKey: ["receivables"] });
      if (data.generate_expense) {
        queryClient.invalidateQueries({ queryKey: ["expenses"] });
        queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
        queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
      }
      resetForm();
      setOpen(false);
    },
    onError: (error: Error) => {
      toast.error(error?.message || "Ocurrió un error inesperado.");
    },
  });

  const onSubmit = handleSubmit((values) => mutate(values as NewReceivableValues));

  return (
    <FormDialog
      open={open}
      onOpenChange={setOpen}
      title="Nueva cuenta por cobrar"
      description="Registra un cobro pendiente y deja claro su vencimiento, estado y referencia operativa para seguimiento."
      contentClassName="sm:max-w-xl lg:max-w-2xl"
      trigger={
        trigger !== undefined ? trigger : (
          <Button
            variant="default"
            className="w-full rounded-2xl sm:w-auto"
            onClick={resetForm}
          >
            <PlusCircle className="mr-1" />
            Nueva cuenta por cobrar
          </Button>
        )
      }
      onSubmit={onSubmit}
      isSubmitting={isPending}
      canSubmit={isValid}
      submitLabel="Guardar cuenta por cobrar"
    >
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div className="dashboard-form-card grid gap-4">
                <div className="dashboard-field">
                  <label className="dashboard-field-label">Sucursal</label>
                  <Select
                    value={branchId}
                    onValueChange={(val) => {
                      setValue("branch_id", val, { shouldValidate: true });
                      setValue("bank_account_id", "", { shouldValidate: true });
                    }}
                    disabled={isPending}
                  >
                    <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
                      <SelectValue placeholder="Selecciona una sucursal" />
                    </SelectTrigger>
                    <SelectContent>
                      {branches.map((branch) => (
                        <SelectItem key={branch.id} value={branch.id}>
                          {branch.name} ({branch.code})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {errors.branch_id && <p className="dashboard-field-error">{errors.branch_id.message}</p>}
                </div>

                <div className="dashboard-field">
                  <label className="dashboard-field-label">Cliente</label>
                  <Controller
                    control={control}
                    name="client_id"
                    render={({ field }) => (
                      <ClientsCombobox
                        clients={clients || []}
                        value={field.value || ""}
                        onChange={(val) =>
                          setValue("client_id", val, { shouldValidate: true })
                        }
                      />
                    )}
                  />
                  {errors.client_id && <p className="dashboard-field-error">{errors.client_id.message}</p>}
                </div>

                <div className="dashboard-field">
                  <label className="dashboard-field-label">Monto</label>
                  <Input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="0.00"
                    className="h-11 w-full rounded-2xl border-input bg-background"
                    {...register("amount")}
                    disabled={isPending}
                  />
                  {errors.amount && <p className="dashboard-field-error">{errors.amount.message}</p>}
                </div>
              </div>

              <div className="dashboard-form-card grid gap-4">
                <div className="dashboard-field">
                  <label className="dashboard-field-label">Vencimiento</label>
                  <input
                    type="date"
                    {...register("due_date")}
                    value={getDateInputValue(watch("due_date"))}
                    disabled={isPending}
                    className="h-11 w-full rounded-2xl border-input bg-background border px-3 text-sm dark:bg-input/30 dark:[color-scheme:dark]"
                  />
                  {errors.due_date && <p className="dashboard-field-error">{errors.due_date.message}</p>}
                </div>

                <div className="dashboard-field">
                  <label className="dashboard-field-label">Estado</label>
                  <Select
                    value={watch("status")}
                    onValueChange={(val) => setValue("status", val, { shouldValidate: true })}
                    disabled={isPending}
                  >
                    <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
                      <SelectValue placeholder="Selecciona un estado" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="pendiente">Pendiente</SelectItem>
                      <SelectItem value="pagado" disabled={generateExpense}>Pagado</SelectItem>
                      <SelectItem value="atrasado">Atrasado</SelectItem>
                    </SelectContent>
                  </Select>
                  {errors.status && <p className="dashboard-field-error">{errors.status.message}</p>}
                </div>

                <div className="dashboard-field">
                  <label className="dashboard-field-label">Contexto</label>
                  <p className="dashboard-field-hint rounded-[1rem] border border-border/60 bg-background/80 p-4 leading-6">
                    Usa una referencia clara para facilitar cobranza, acuerdos de pago y seguimiento comercial.
                  </p>
                </div>
              </div>
            </div>

            <div className="dashboard-form-card dashboard-field">
              <label className="dashboard-field-label">Descripción</label>
              <Textarea
                rows={4}
                placeholder="Detalle de la cuenta…"
                className="rounded-2xl border-input bg-background"
                {...register("description")}
                disabled={isPending}
              />
              {errors.description && (
                <p className="dashboard-field-error">{errors.description.message}</p>
              )}
            </div>

            <div className="dashboard-form-card grid gap-4">
              <div className="flex items-start gap-3">
                <Checkbox
                  id="receivableGenerateExpense"
                  className="mt-0.5"
                  checked={generateExpense}
                  onCheckedChange={(checked) => toggleGenerateExpense(checked === true)}
                  disabled={isPending}
                />
                <div className="grid gap-1">
                  <label htmlFor="receivableGenerateExpense" className="cursor-pointer text-sm font-medium">
                    Generar gasto desde una cuenta
                  </label>
                  <p className="dashboard-field-hint">
                    Para dinero que pagas por el cliente: el monto sale de la cuenta como gasto y queda por cobrar.
                  </p>
                </div>
              </div>

              {generateExpense ? (
                <>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="dashboard-field">
                      <label className="dashboard-field-label">Tipo de gasto</label>
                      <Select
                        value={watch("expense_type_id")}
                        onValueChange={(val) => setValue("expense_type_id", val, { shouldValidate: true })}
                        disabled={isPending}
                      >
                        <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
                          <SelectValue placeholder="Selecciona un tipo" />
                        </SelectTrigger>
                        <SelectContent>
                          {expenseTypes.map((type) => (
                            <SelectItem key={type.id} value={type.id}>
                              {type.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      {errors.expense_type_id && (
                        <p className="dashboard-field-error">{errors.expense_type_id.message}</p>
                      )}
                    </div>

                    <div className="dashboard-field">
                      <label htmlFor="receivableExpenseDate" className="dashboard-field-label">
                        Fecha del gasto
                      </label>
                      <Input
                        id="receivableExpenseDate"
                        type="date"
                        max={getTodayDateKey()}
                        className="h-11 w-full rounded-2xl border-input bg-background"
                        {...register("expense_date")}
                        disabled={isPending}
                      />
                      {errors.expense_date && (
                        <p className="dashboard-field-error">{errors.expense_date.message}</p>
                      )}
                    </div>
                  </div>

                  <div className="dashboard-field">
                    <label className="dashboard-field-label">Cuenta financiera</label>
                    <Select
                      value={selectedAccountId}
                      onValueChange={(val) => setValue("bank_account_id", val, { shouldValidate: true })}
                      disabled={isPending || !branchId}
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
                    {!branchId ? (
                      <p className="dashboard-field-hint">Selecciona primero la sucursal.</p>
                    ) : availableAccounts.length === 0 ? (
                      <p className="dashboard-field-hint">La sucursal no tiene cuentas activas en DOP.</p>
                    ) : null}
                    {errors.bank_account_id && (
                      <p className="dashboard-field-error">{errors.bank_account_id.message}</p>
                    )}
                  </div>

                  {lbtrFeeAmount > 0 || transferTaxPercentage > 0 ? (
                    <div className="space-y-3">
                      <p className="dashboard-field-label">Comisiones</p>

                      {lbtrFeeAmount > 0 ? (
                        <div className="flex items-center gap-2">
                          <Checkbox
                            id="receivableIncludeLBTR"
                            checked={includeLBTR}
                            onCheckedChange={(checked) => setIncludeLBTR(checked === true)}
                            disabled={isPending}
                          />
                          <label htmlFor="receivableIncludeLBTR" className="cursor-pointer text-sm">
                            Incluir comisión LBTR ({formatMoney(lbtrFeeAmount, "DOP")})
                          </label>
                        </div>
                      ) : null}

                      {transferTaxPercentage > 0 ? (
                        <div className="flex items-center gap-2">
                          <Checkbox
                            id="receivableIncludeTransferTax"
                            checked={includeTransferTax}
                            onCheckedChange={(checked) => setIncludeTransferTax(checked === true)}
                            disabled={isPending}
                          />
                          <label htmlFor="receivableIncludeTransferTax" className="cursor-pointer text-sm">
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
                </>
              ) : null}
            </div>
    </FormDialog>
  );
}
