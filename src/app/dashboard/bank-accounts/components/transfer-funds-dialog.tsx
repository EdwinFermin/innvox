"use client";

import { BalanceImpact } from "@/components/dashboard/balance-impact";
import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { BankAccountOptionContent } from "@/components/bank-account-option-content";
import { Checkbox } from "@/components/ui/checkbox";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useConfigs } from "@/hooks/use-configs";
import { transferFunds } from "@/actions/bank-accounts";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { useAuthStore } from "@/store/auth";
import { BankAccount } from "@/types/bank-account.types";
import { Button } from "@/components/ui/button";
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

const schema = z.object({
  destinationAccountId: z.string().min(1, "Selecciona una cuenta destino"),
  amount: z.coerce.number().positive("El monto debe ser mayor a 0"),
  date: z
    .string()
    .min(1, "La fecha es obligatoria")
    .refine((value) => value <= getTodayDateKey(), "La fecha no puede estar en el futuro"),
  description: z.string().min(1, "La descripción es obligatoria"),
});

type Values = z.infer<typeof schema>;
type FormValues = z.input<typeof schema>;

interface TransferFundsDialogProps {
  account: BankAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialAmount?: number;
  initialDescription?: string;
  lockAmount?: boolean;
}

export function TransferFundsDialog({
  account,
  open,
  onOpenChange,
  initialAmount,
  initialDescription,
  lockAmount = false,
}: TransferFundsDialogProps) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const { data: configs } = useConfigs();
  const allowedBranchIds =
    user?.type === "USER" ? user?.branch_ids : undefined;
  // A petty-cash transfer by a branch user carries no fees, and the balance of
  // a bank account is not theirs to see.
  const isBranchUser = !can(user?.type, PERMISSIONS.settingsManage);
  const { data: allAccounts } = useBankAccounts(user?.id || "", {
    allowedBranchIds,
    activeOnly: true,
  });

  const [includeLBTR, setIncludeLBTR] = React.useState(false);
  const [includeTransferTax, setIncludeTransferTax] = React.useState(false);

  const lbtrFeeAmount = React.useMemo(() => {
    const raw = configs.LBTR_FEE?.amount;
    return raw ? Number(raw) : 0;
  }, [configs]);

  const transferTaxPercentage = React.useMemo(() => {
    const raw = configs.TRANSFER_TAX?.percentage;
    return raw ? Number(raw) : 0;
  }, [configs]);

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
    defaultValues: {
      destinationAccountId: "",
      amount: 0,
      date: getTodayDateKey(),
      description: "",
    },
  });

  // Reset form when dialog opens
  React.useEffect(() => {
    if (open) {
      reset({
        destinationAccountId: "",
        amount: initialAmount ?? 0,
        date: getTodayDateKey(),
        description: initialDescription ?? "",
      });
      setIncludeLBTR(false);
      setIncludeTransferTax(false);
    }
  }, [initialAmount, initialDescription, open, reset]);

  const availableDestinations = React.useMemo(
    () =>
      allAccounts.filter(
        (item) =>
          item.id !== account.id &&
          item.currency === account.currency,
      ),
    [account.currency, account.id, allAccounts],
  );

  const selectedDestinationId = watch("destinationAccountId");
  const selectedDestination = React.useMemo(
    () =>
      availableDestinations.find(
        (item) => item.id === selectedDestinationId,
      ) ?? null,
    [availableDestinations, selectedDestinationId],
  );

  const watchedAmount = watch("amount");
  const currentAmount = React.useMemo(() => Number(watchedAmount) || 0, [watchedAmount]);

  const computedLBTR = includeLBTR ? lbtrFeeAmount : 0;
  const computedTax = includeTransferTax
    ? Math.round(currentAmount * (transferTaxPercentage / 100) * 100) / 100
    : 0;

  const { mutate, isPending } = useMutation({
    mutationFn: async (values: Values) => {
      if (!user?.id)
        throw new Error("No se encontró el usuario autenticado.");

      const lbtr = includeLBTR ? lbtrFeeAmount : 0;
      const tax = includeTransferTax
        ? Math.round(values.amount * (transferTaxPercentage / 100) * 100) / 100
        : 0;
      const total = values.amount + lbtr + tax;

      if (total > account.current_balance)
        throw new Error("El monto total (incluyendo comisiones) excede el balance disponible.");

      await transferFunds({
        sourceAccountId: account.id,
        destAccountId: values.destinationAccountId,
        amount: values.amount,
        description: values.description,
        date: values.date === getTodayDateKey() ? undefined : values.date,
        lbtrFee: lbtr > 0 ? lbtr : undefined,
        transferTax: tax > 0 ? tax : undefined,
      });
    },
    onSuccess: () => {
      toast.success("Transferencia realizada exitosamente");
      queryClient.invalidateQueries({ queryKey: ["bankAccount"] });
      queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
      queryClient.invalidateQueries({
        queryKey: ["bankTransactions"],
      });
      onOpenChange(false);
    },
    onError: (error: Error) =>
      toast.error(error.message || "Ocurrió un error inesperado."),
  });

  const formatCurrency = React.useCallback(
    (value: number, cur: string) =>
      new Intl.NumberFormat("es-DO", {
        style: "currency",
        currency: cur,
      }).format(value),
    [],
  );

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Mover fondos"
      description={`Desde ${account.account_name}.`}
      contentClassName="sm:max-w-lg"
      onSubmit={handleSubmit((values) => mutate(values as Values))}
      isSubmitting={isPending}
      canSubmit={isValid}
      submitLabel="Mover"
      submittingLabel="Moviendo..."
      footer={
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancelar
            </Button>
          </DialogClose>
          <Button type="submit" disabled={!isValid || isPending}>
            {isPending ? "Moviendo..." : "Mover"}
          </Button>
        </div>
      }
    >
          <div className="space-y-2">
            <label className="dashboard-field-label">
              Cuenta destino
            </label>
            <Select
              value={selectedDestinationId}
              onValueChange={(val) =>
                setValue("destinationAccountId", val, {
                  shouldValidate: true,
                })
              }
              disabled={isPending}
            >
              <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
                {selectedDestination ? (
                  <BankAccountOptionContent account={selectedDestination} />
                ) : (
                  <SelectValue placeholder="Selecciona la cuenta destino" />
                )}
              </SelectTrigger>
              <SelectContent>
                {availableDestinations.length === 0 ? (
                  <SelectItem value="none" disabled>
                    No hay cuentas disponibles
                  </SelectItem>
                ) : (
                  availableDestinations.map((item) => (
                    <SelectItem key={item.id} value={item.id} className="py-2">
                      <BankAccountOptionContent account={item} />
                    </SelectItem>
                  ))
                )}
              </SelectContent>
            </Select>
            {errors.destinationAccountId ? (
              <p className="dashboard-field-error">
                {errors.destinationAccountId.message}
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <label className="dashboard-field-label">Monto</label>
            <Input
              type="number"
              step="0.01"
              min="0.01"
              max={account.current_balance}
              {...register("amount", { valueAsNumber: true })}
              disabled={isPending || lockAmount}
            />
            {errors.amount ? (
              <p className="dashboard-field-error">
                {errors.amount.message}
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <label className="dashboard-field-label">Fecha</label>
            <Input
              type="date"
              max={getTodayDateKey()}
              {...register("date")}
              disabled={isPending}
            />
            {errors.date ? (
              <p className="dashboard-field-error">
                {errors.date.message}
              </p>
            ) : null}
          </div>

          {!isBranchUser && (lbtrFeeAmount > 0 || transferTaxPercentage > 0) ? (
            <div className="space-y-3 rounded-lg border p-3">
              <p className="text-sm font-medium">Comisiones</p>

              {lbtrFeeAmount > 0 ? (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="includeLBTR"
                    checked={includeLBTR}
                    onCheckedChange={(checked) => setIncludeLBTR(checked === true)}
                    disabled={isPending}
                  />
                  <label htmlFor="includeLBTR" className="text-sm cursor-pointer">
                    Incluir comisión LBTR ({formatCurrency(lbtrFeeAmount, account.currency)})
                  </label>
                </div>
              ) : null}

              {transferTaxPercentage > 0 ? (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="includeTransferTax"
                    checked={includeTransferTax}
                    onCheckedChange={(checked) => setIncludeTransferTax(checked === true)}
                    disabled={isPending}
                  />
                  <label htmlFor="includeTransferTax" className="text-sm cursor-pointer">
                    Incluir impuesto de transferencia ({transferTaxPercentage}%)
                  </label>
                </div>
              ) : null}

            </div>
          ) : null}

          <BalanceImpact
            account={account}
            lines={[
              { label: "Esta transferencia", amount: -currentAmount },
              { label: "Comisión LBTR", amount: -computedLBTR },
              { label: `Impuesto (${transferTaxPercentage}%)`, amount: -computedTax },
            ]}
          />
          {selectedDestination && (!isBranchUser || selectedDestination.account_type === "petty_cash") ? (
            <BalanceImpact
              account={selectedDestination}
              lines={[{ label: "Esta transferencia", amount: currentAmount }]}
            />
          ) : null}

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
    </FormDialog>
  );
}
