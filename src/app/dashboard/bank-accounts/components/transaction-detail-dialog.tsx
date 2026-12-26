"use client";

import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import { toast } from "sonner";

import { reverseBankMovement, reverseTransfer } from "@/actions/bank-accounts";
import { CategorizeTransactionForm } from "@/app/dashboard/bank-accounts/components/categorize-transaction-form";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { BankTransaction, BankTransactionType } from "@/types/bank-transaction.types";
import { cn } from "@/lib/utils";
import { formatDateOnly } from "@/utils/dates";

const formatCurrency = (amount: number, currency: string): string => {
  return new Intl.NumberFormat("es-DO", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(amount);
};

const getTransactionTypeLabel = (type: BankTransactionType): string => {
  const labels: Record<BankTransactionType, string> = {
    deposit: "Depósito",
    withdrawal: "Retiro",
    transfer_in: "Transferencia entrante",
    transfer_out: "Transferencia saliente",
    adjustment: "Ajuste",
    lbtr_fee: "Comisión LBTR",
    transfer_tax: "Impuesto transferencia",
  };
  return labels[type];
};

interface TransactionDetailDialogProps {
  transaction: BankTransaction | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currency: string;
  branchNameById: Record<string, string>;
  userNameById: Record<string, string>;
  canReverseTransfer?: boolean;
  /** Branches the account belongs to; enables categorizing bare movements. */
  categorizeBranchIds?: string[];
}

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-6 py-2.5 text-sm">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right text-foreground [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

export function TransactionDetailDialog({
  transaction,
  open,
  onOpenChange,
  currency,
  branchNameById,
  userNameById,
  canReverseTransfer = false,
  categorizeBranchIds,
}: TransactionDetailDialogProps) {
  const queryClient = useQueryClient();

  if (!transaction) return null;

  const isTransfer =
    transaction.type === "transfer_in" || transaction.type === "transfer_out";
  const canReverseMovement =
    canReverseTransfer &&
    (transaction.type === "deposit" ||
      transaction.type === "withdrawal" ||
      transaction.type === "adjustment");
  const canCategorize =
    !!categorizeBranchIds?.length &&
    (transaction.type === "deposit" || transaction.type === "withdrawal") &&
    !transaction.linked_income_id &&
    !transaction.linked_expense_id;

  const isNegative =
    transaction.type === "withdrawal" ||
    transaction.type === "transfer_out" ||
    transaction.type === "lbtr_fee" ||
    transaction.type === "transfer_tax" ||
    transaction.amount < 0;

  const branchName = transaction.linked_branch_id
    ? branchNameById[transaction.linked_branch_id]
    : undefined;
  const createdByName = transaction.created_by
    ? userNameById[transaction.created_by]
    : undefined;
  const isUncategorized =
    (transaction.type === "deposit" || transaction.type === "withdrawal") &&
    !transaction.linked_income_id &&
    !transaction.linked_expense_id;

  const relatedAccount = transaction.related_account_name
    ? `${transaction.related_account_name}${transaction.related_account_number_last4 ? ` ****${transaction.related_account_number_last4}` : ""}`
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="dashboard-dialog-content sm:max-w-md">
        <DialogHeader className="dashboard-dialog-header">
          <DialogTitle className="text-xl font-semibold tracking-[-0.02em]">
            {getTransactionTypeLabel(transaction.type)}
          </DialogTitle>
          <DialogDescription>
            <span className="font-mono text-xs">{transaction.friendly_id}</span>
            {" · "}
            {formatDateOnly(transaction.date, "d 'de' MMMM yyyy", es) ?? "Sin fecha"}
          </DialogDescription>
        </DialogHeader>

        <div className="dashboard-dialog-body">
        <div className="tabular-nums">
          <p
            className={cn(
              "text-3xl font-semibold tracking-[-0.03em]",
              isNegative ? "text-destructive" : "text-emerald-600 dark:text-emerald-400",
            )}
          >
            {isNegative ? "−" : "+"}
            {formatCurrency(Math.abs(transaction.amount), currency)}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Saldo después: {formatCurrency(transaction.balance_after, currency)}
          </p>
        </div>

        <dl className="divide-y divide-border/60 border-y border-border/60">
          {transaction.description ? (
            <DetailRow label="Descripción">{transaction.description}</DetailRow>
          ) : null}
          {branchName ? <DetailRow label="Sucursal">{branchName}</DetailRow> : null}
          {transaction.linked_income_friendly_id ? (
            <DetailRow label="Ingreso">
              <span className="font-mono text-xs">{transaction.linked_income_friendly_id}</span>
            </DetailRow>
          ) : null}
          {transaction.linked_expense_friendly_id ? (
            <DetailRow label="Gasto">
              <span className="font-mono text-xs">{transaction.linked_expense_friendly_id}</span>
            </DetailRow>
          ) : null}
          {relatedAccount ? (
            <DetailRow label={transaction.type === "transfer_in" ? "Cuenta de origen" : "Cuenta de destino"}>
              {relatedAccount}
            </DetailRow>
          ) : null}
          {transaction.related_transfer_friendly_id ? (
            <DetailRow label="Transferencia">
              <span className="font-mono text-xs">{transaction.related_transfer_friendly_id}</span>
            </DetailRow>
          ) : null}
          {createdByName ? <DetailRow label="Registrado por">{createdByName}</DetailRow> : null}
          {transaction.created_at ? (
            <DetailRow label="Registrado el">
              {format(new Date(transaction.created_at), "d 'de' MMMM yyyy, HH:mm", { locale: es })}
            </DetailRow>
          ) : null}
        </dl>

        {isUncategorized && !canCategorize ? (
          <p className="dashboard-field-hint">
            Este movimiento no tiene ingreso ni gasto asociado, así que no aparece en los reportes.
          </p>
        ) : null}

        {canCategorize ? (
            <CategorizeTransactionForm
              key={transaction.id}
              transaction={transaction}
              branchIds={categorizeBranchIds ?? []}
              branchNameById={branchNameById}
              onDone={() => onOpenChange(false)}
            />
        ) : null}
        </div>

        {(canReverseTransfer && isTransfer) || canReverseMovement ? (
        <div className="dashboard-dialog-footer flex justify-end">
        {canReverseTransfer && isTransfer ? (
            <ConfirmDialog
              title="Anular transferencia"
              description={`Se eliminarán los dos movimientos de la transferencia ${transaction.related_transfer_friendly_id ?? transaction.friendly_id} y sus comisiones. Las dos cuentas volverán al saldo que tenían.`}
              confirmLabel="Anular"
              onConfirm={async () => {
                try {
                  await reverseTransfer(transaction.id);
                  toast.success("Transferencia anulada");
                  void queryClient.invalidateQueries({ queryKey: ["bankAccount"] });
                  void queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
                  void queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
                  onOpenChange(false);
                } catch (error) {
                  toast.error(
                    error instanceof Error && error.message
                      ? error.message
                      : "No se pudo anular la transferencia",
                  );
                  throw error;
                }
              }}
            >
              <Button type="button" variant="destructive" className="rounded-2xl">
                Anular transferencia
              </Button>
            </ConfirmDialog>
        ) : null}
        {canReverseMovement ? (
            <ConfirmDialog
              title="Anular movimiento"
              description={`Se eliminará ${transaction.friendly_id} por ${formatCurrency(Math.abs(transaction.amount), currency)} junto con su ingreso, gasto o cuenta por cobrar. La cuenta volverá al saldo que tenía.`}
              confirmLabel="Anular"
              onConfirm={async () => {
                try {
                  await reverseBankMovement(transaction.id);
                  toast.success("Movimiento anulado");
                  void queryClient.invalidateQueries({ queryKey: ["bankAccount"] });
                  void queryClient.invalidateQueries({ queryKey: ["bankAccounts"] });
                  void queryClient.invalidateQueries({ queryKey: ["bankTransactions"] });
                  void queryClient.invalidateQueries({ queryKey: ["incomes"] });
                  void queryClient.invalidateQueries({ queryKey: ["expenses"] });
                  void queryClient.invalidateQueries({ queryKey: ["receivables"] });
                  onOpenChange(false);
                } catch (error) {
                  toast.error(
                    error instanceof Error && error.message
                      ? error.message
                      : "No se pudo anular el movimiento",
                  );
                  throw error;
                }
              }}
            >
              <Button type="button" variant="destructive" className="rounded-2xl">
                Anular movimiento
              </Button>
            </ConfirmDialog>
        ) : null}
        </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
