"use client";

import { BalanceImpact } from "@/components/dashboard/balance-impact";
import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { ClientsCombobox } from "@/components/clients-combobox";
import { withdrawFunds } from "@/actions/bank-accounts";
import { useBranches } from "@/hooks/use-branches";
import { useClients } from "@/hooks/use-clients";
import { useExpenseTypes } from "@/hooks/use-expense-types";
import { useAuthStore } from "@/store/auth";
import { BankAccount } from "@/types/bank-account.types";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DialogClose } from "@/components/ui/dialog";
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
import { getTodayDateKey } from "@/utils/dates";

const schema = z
  .object({
    amount: z.coerce.number().positive("El monto debe ser mayor a 0"),
    description: z.string().min(1, "La descripción es obligatoria"),
    createReceivable: z.boolean(),
    clientId: z.string(),
    dueDate: z.string(),
    expenseBranchId: z.string(),
    expenseTypeId: z.string(),
  })
  .refine((data) => data.createReceivable || data.expenseBranchId.length > 0, {
    message: "La sucursal es obligatoria",
    path: ["expenseBranchId"],
  })
  .refine((data) => data.createReceivable || data.expenseTypeId.length > 0, {
    message: "El tipo de gasto es obligatorio",
    path: ["expenseTypeId"],
  })
  .refine((data) => !data.createReceivable || data.clientId.length > 0, {
    message: "El cliente es obligatorio",
    path: ["clientId"],
  })
  .refine((data) => !data.createReceivable || data.dueDate.length > 0, {
    message: "La fecha de vencimiento es obligatoria",
    path: ["dueDate"],
  });

type Values = z.infer<typeof schema>;
type FormValues = z.input<typeof schema>;

interface WithdrawFundsDialogProps {
  account: BankAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function WithdrawFundsDialog({
  account,
  open,
  onOpenChange,
}: WithdrawFundsDialogProps) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const { data: clients } = useClients(user?.id || "");
  const { data: branches } = useBranches(user?.id || "");
  const { data: expenseTypes } = useExpenseTypes(user?.id || "");

  const receivableBranchId = account.branch_ids?.[0] ?? account.branch_id ?? null;
  const accountBranchIds = React.useMemo(
    () =>
      Array.from(
        new Set([
          ...(account.branch_ids ?? []),
          ...(account.branch_id ? [account.branch_id] : []),
        ]),
      ).filter((id) => user?.type !== "USER" || (user?.branch_ids ?? []).includes(id)),
    [account.branch_ids, account.branch_id, user?.type, user?.branch_ids],
  );
  const defaultExpenseBranchId = accountBranchIds.length === 1 ? accountBranchIds[0] : "";

  const {
    register,
    handleSubmit,
    formState: { errors, isValid },
    reset,
    watch,
    setValue,
    control,
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: {
      amount: 0,
      description: "",
      createReceivable: false,
      clientId: "",
      dueDate: getTodayDateKey(),
      expenseBranchId: defaultExpenseBranchId,
      expenseTypeId: "",
    },
  });

  React.useEffect(() => {
    if (open) {
      reset({
        amount: 0,
        description: "",
        createReceivable: false,
        clientId: "",
        dueDate: getTodayDateKey(),
        expenseBranchId: defaultExpenseBranchId,
        expenseTypeId: "",
      });
    }
  }, [open, reset, defaultExpenseBranchId]);

  const createReceivable = watch("createReceivable");

  const { mutate, isPending } = useMutation({
    mutationFn: async (values: Values) => {
      if (!user?.id) throw new Error("No se encontró el usuario autenticado.");

      if (values.amount > account.current_balance) {
        throw new Error("Fondos insuficientes en la cuenta.");
      }

      await withdrawFunds({
        bankAccountId: account.id,
        amount: values.amount,
        description: values.description,
        createReceivable: values.createReceivable,
        receivableClientId: values.createReceivable ? values.clientId : null,
        receivableBranchId: values.createReceivable ? receivableBranchId : null,
        receivableDueDate: values.createReceivable ? values.dueDate : null,
        expenseBranchId: values.createReceivable ? null : values.expenseBranchId,
        expenseTypeId: values.createReceivable ? null : values.expenseTypeId,
      });
    },
    onSuccess: () => {
      toast.success("Retiro realizado exitosamente");
      queryClient.invalidateQueries({ queryKey: ["bankAccount", account.id] });
      queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
      queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
      queryClient.invalidateQueries({ queryKey: ["receivables"] });
      queryClient.invalidateQueries({ queryKey: ["expenses"] });
      onOpenChange(false);
    },
    onError: (error: Error) =>
      toast.error(error.message || "Ocurrió un error inesperado."),
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Retiro de dinero"
      description={`Sale de ${account.account_name}. Se registra como gasto o como cuenta por cobrar.`}
      contentClassName="sm:max-w-lg"
      onSubmit={handleSubmit((values) => mutate(values as Values))}
      isSubmitting={isPending}
      canSubmit={isValid}
      submitLabel="Realizar retiro"
      submittingLabel="Procesando..."
      footer={
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancelar
            </Button>
          </DialogClose>
          <Button type="submit" disabled={!isValid || isPending}>
            {isPending ? "Procesando..." : "Realizar retiro"}
          </Button>
        </div>
      }
    >
          <div className="space-y-2">
            <label className="dashboard-field-label">Monto a retirar</label>
            <Input
              type="number"
              step="0.01"
              {...register("amount", { valueAsNumber: true })}
              disabled={isPending}
            />
            {errors.amount ? (
              <p className="dashboard-field-error">{errors.amount.message}</p>
            ) : null}
          </div>

          <BalanceImpact
            account={account}
            lines={[{ label: "Este retiro", amount: -(Number(watch("amount")) || 0) }]}
          />

          <div className="space-y-2">
            <label className="dashboard-field-label">Descripción</label>
            <Textarea
              rows={3}
              {...register("description")}
              disabled={isPending}
            />
            {errors.description ? (
              <p className="dashboard-field-error">
                {errors.description.message}
              </p>
            ) : null}
          </div>

          <div className="space-y-3 rounded-lg border p-3">
            <div className="flex items-center gap-2">
              <Checkbox
                id="createReceivable"
                checked={createReceivable}
                onCheckedChange={(checked) =>
                  setValue("createReceivable", checked === true, {
                    shouldValidate: true,
                  })
                }
                disabled={isPending}
              />
              <label
                htmlFor="createReceivable"
                className="text-sm cursor-pointer font-medium"
              >
                Crear cuenta por cobrar por este retiro
              </label>
            </div>

            {createReceivable ? (
              <div className="space-y-4 pt-1">
                <div className="space-y-2">
                  <label className="dashboard-field-label">Cliente</label>
                  <Controller
                    control={control}
                    name="clientId"
                    render={({ field }) => (
                      <ClientsCombobox
                        clients={clients || []}
                        value={field.value || ""}
                        onChange={field.onChange}
                      />
                    )}
                  />
                  {errors.clientId ? (
                    <p className="dashboard-field-error">
                      {errors.clientId.message}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-2">
                  <label className="dashboard-field-label">Vencimiento</label>
                  <Input
                    type="date"
                    {...register("dueDate")}
                    disabled={isPending}
                  />
                  {errors.dueDate ? (
                    <p className="dashboard-field-error">
                      {errors.dueDate.message}
                    </p>
                  ) : null}
                </div>
              </div>
            ) : (
              <div className="space-y-4 pt-1">
                <p className="text-xs text-muted-foreground">
                  Sin cuenta por cobrar, el retiro se registra como gasto.
                </p>
                <div className="space-y-2">
                  <label className="dashboard-field-label">Sucursal</label>
                  <Controller
                    control={control}
                    name="expenseBranchId"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={field.onChange}
                        disabled={isPending}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue placeholder="Sucursal" />
                        </SelectTrigger>
                        <SelectContent>
                          {accountBranchIds.map((id) => (
                            <SelectItem key={id} value={id}>
                              {branches.find((branch) => branch.id === id)?.name ?? id}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                  {errors.expenseBranchId ? (
                    <p className="dashboard-field-error">
                      {errors.expenseBranchId.message}
                    </p>
                  ) : null}
                </div>

                <div className="space-y-2">
                  <label className="dashboard-field-label">Tipo de gasto</label>
                  <Controller
                    control={control}
                    name="expenseTypeId"
                    render={({ field }) => (
                      <Select
                        value={field.value}
                        onValueChange={field.onChange}
                        disabled={isPending}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue placeholder="Tipo de gasto" />
                        </SelectTrigger>
                        <SelectContent>
                          {expenseTypes.map((type) => (
                            <SelectItem key={type.id} value={type.id}>
                              {type.name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  />
                  {errors.expenseTypeId ? (
                    <p className="dashboard-field-error">
                      {errors.expenseTypeId.message}
                    </p>
                  ) : null}
                </div>
              </div>
            )}
          </div>
    </FormDialog>
  );
}
