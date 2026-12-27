"use client";

import { BalanceImpact } from "@/components/dashboard/balance-impact";
import * as React from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { z } from "zod";

import { adjustBalance } from "@/actions/bank-accounts";
import { useAuthStore } from "@/store/auth";
import { BankAccount } from "@/types/bank-account.types";
import { Button } from "@/components/ui/button";
import { DialogClose } from "@/components/ui/dialog";
import { FormDialog } from "@/components/ui/form-dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";

const schema = z.object({
  newBalance: z.coerce.number(),
  description: z.string().min(1, "La descripción del ajuste es obligatoria"),
});

type Values = z.infer<typeof schema>;
type FormValues = z.input<typeof schema>;

interface AdjustBalanceDialogProps {
  account: BankAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function AdjustBalanceDialog({
  account,
  open,
  onOpenChange,
}: AdjustBalanceDialogProps) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();

  const {
    register,
    handleSubmit,
    formState: { errors, isValid },
    reset,
    watch,
  } = useForm<FormValues>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: {
      newBalance: account.current_balance ?? 0,
      description: "",
    },
  });

  // Reset form when dialog opens
  React.useEffect(() => {
    if (open) {
      reset({
        newBalance: account.current_balance ?? 0,
        description: "",
      });
    }
  }, [open, account.current_balance, reset]);

  const { mutate, isPending } = useMutation({
    mutationFn: async (values: Values) => {
      if (!user?.id)
        throw new Error("No se encontró el usuario autenticado.");

      await adjustBalance({
        bankAccountId: account.id,
        targetBalance: values.newBalance,
        description: values.description,
      });
    },
    onSuccess: () => {
      toast.success("Balance ajustado exitosamente");
      queryClient.invalidateQueries({
        queryKey: ["bankAccount", account.id],
      });
      queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
      queryClient.invalidateQueries({
        queryKey: ["bankTransactions"],
      });
      onOpenChange(false);
    },
    onError: (error: Error) =>
      toast.error(error.message || "Ocurrió un error inesperado."),
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Ajustar balance"
      description={`Corrige el saldo de ${account.account_name} cuando no coincide con el real.`}
      contentClassName="sm:max-w-lg"
      onSubmit={handleSubmit((values) => mutate(values as Values))}
      isSubmitting={isPending}
      canSubmit={isValid}
      submitLabel="Aplicar ajuste"
      submittingLabel="Guardando..."
      footer={
        <div className="flex justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" variant="outline">
              Cancelar
            </Button>
          </DialogClose>
          <Button type="submit" disabled={!isValid || isPending}>
            {isPending ? "Guardando..." : "Aplicar ajuste"}
          </Button>
        </div>
      }
    >
          <div className="space-y-2">
            <label className="dashboard-field-label">
              Nuevo balance
            </label>
            <Input
              type="number"
              step="0.01"
              {...register("newBalance", { valueAsNumber: true })}
              disabled={isPending}
            />
            {errors.newBalance ? (
              <p className="dashboard-field-error">
                {errors.newBalance.message}
              </p>
            ) : null}
          </div>

          <BalanceImpact
            account={account}
            lines={[
              {
                label: "Este ajuste",
                amount: (Number(watch("newBalance")) || 0) - (account.current_balance ?? 0),
              },
            ]}
          />

          <div className="space-y-2">
            <label className="dashboard-field-label">
              Descripción del ajuste
            </label>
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
