"use client";

import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";

import { categorizeBankTransaction } from "@/actions/bank-accounts";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useExpenseTypes } from "@/hooks/use-expense-types";
import { useIncomeTypes } from "@/hooks/use-income-types";
import { useAuthStore } from "@/store/auth";
import { BankTransaction } from "@/types/bank-transaction.types";

interface CategorizeTransactionFormProps {
  transaction: BankTransaction;
  branchIds: string[];
  branchNameById: Record<string, string>;
  onDone: () => void;
}

/** Registers a bare deposit / withdrawal as an income / expense. */
export function CategorizeTransactionForm({
  transaction,
  branchIds,
  branchNameById,
  onDone,
}: CategorizeTransactionFormProps) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const kind = transaction.type === "deposit" ? "income" : "expense";
  const { data: incomeTypes } = useIncomeTypes(user?.id || "");
  const { data: expenseTypes } = useExpenseTypes(user?.id || "");
  const types = kind === "income" ? incomeTypes : expenseTypes;

  const [branchId, setBranchId] = React.useState(
    branchIds.length === 1 ? branchIds[0] : "",
  );
  const [typeId, setTypeId] = React.useState("");

  const { mutate, isPending } = useMutation({
    mutationFn: () =>
      categorizeBankTransaction({
        bankTransactionId: transaction.id,
        kind,
        branchId,
        typeId,
      }),
    onSuccess: () => {
      toast.success(
        kind === "income"
          ? "Movimiento registrado como ingreso"
          : "Movimiento registrado como gasto",
      );
      void queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
      void queryClient.invalidateQueries({
        queryKey: [kind === "income" ? "incomes" : "expenses"],
      });
      onDone();
    },
    onError: (error: Error) =>
      toast.error(error.message || "No se pudo categorizar el movimiento."),
  });

  return (
    <div className="space-y-3">
      <div>
        <p className="dashboard-field-label">
          {kind === "income" ? "Registrar como ingreso" : "Registrar como gasto"}
        </p>
        <p className="dashboard-field-hint">
          Este movimiento no aparece en los reportes. Al categorizarlo se crea
          el {kind === "income" ? "ingreso" : "gasto"} sin cambiar el saldo.
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Select value={branchId} onValueChange={setBranchId} disabled={isPending}>
          <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
            <SelectValue placeholder="Sucursal" />
          </SelectTrigger>
          <SelectContent>
            {branchIds.map((id) => (
              <SelectItem key={id} value={id}>
                {branchNameById[id] ?? id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={typeId} onValueChange={setTypeId} disabled={isPending}>
          <SelectTrigger className="min-h-11 w-full rounded-2xl border-input bg-background">
            <SelectValue
              placeholder={kind === "income" ? "Tipo de ingreso" : "Tipo de gasto"}
            />
          </SelectTrigger>
          <SelectContent>
            {types.map((type) => (
              <SelectItem key={type.id} value={type.id}>
                {type.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <Button
        type="button"
        className="w-full rounded-2xl"
        disabled={!branchId || !typeId || isPending}
        onClick={() => mutate()}
      >
        {isPending ? "Procesando…" : "Categorizar"}
      </Button>
    </div>
  );
}
