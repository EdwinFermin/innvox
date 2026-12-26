"use client";

import { useQueryClient } from "@tanstack/react-query";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import { toast } from "sonner";

import { reverseBankMovement, reverseTransfer } from "@/actions/bank-accounts";
import { CategorizeTransactionForm } from "@/app/dashboard/bank-accounts/components/categorize-transaction-form";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Separator } from "@/components/ui/separator";
import { BankTransaction, BankTransactionType } from "@/types/bank-transaction.types";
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

const getTransactionTypeBadgeClassName = (type: BankTransactionType): string => {
  switch (type) {
    case "deposit":
    case "transfer_in":
      return "border-transparent bg-emerald-100 text-emerald-800";
    case "withdrawal":
    case "transfer_out":
    case "lbtr_fee":
    case "transfer_tax":
      return "border-transparent bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-400";
    case "adjustment":
      return "border-transparent bg-amber-100 text-amber-800";
    default:
      return "border-transparent bg-slate-100 text-slate-800";
  }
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
    <div className="flex flex-col gap-0.5">
      <p className="text-[11px] font-semibold uppercase tracking-[0.18em] text-muted-foreground">
        {label}
      </p>
      <div className="text-sm text-foreground">{children}</div>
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

  const relatedAccount = transaction.related_account_name
    ? `${transaction.related_account_name}${transaction.related_account_number_last4 ? ` ****${transaction.related_account_number_last4}` : ""}`
    : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Detalle de transaccion</DialogTitle>
          <p className="font-mono text-xs text-muted-foreground">
            {transaction.friendly_id}
          </p>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-4">
          <DetailRow label="Fecha">
            {formatDateOnly(transaction.date, "d 'de' MMMM yyyy", es) ?? "—"}
          </DetailRow>
          <DetailRow label="Tipo">
            <Badge
              variant="outline"
              className={getTransactionTypeBadgeClassName(transaction.type)}
            >
              {getTransactionTypeLabel(transaction.type)}
            </Badge>
          </DetailRow>
          <DetailRow label="Monto">
            <span className={isNegative ? "text-red-500" : "text-green-600"}>
              {isNegative ? "-" : "+"}
              {formatCurrency(Math.abs(transaction.amount), currency)}
            </span>
          </DetailRow>
          <DetailRow label="Balance despues">
            {formatCurrency(transaction.balance_after, currency)}
          </DetailRow>
        </div>

        <Separator />

        <div className="space-y-3">
          <DetailRow label="Descripcion">
            {transaction.description || "—"}
          </DetailRow>
          <DetailRow label="Sucursal">
            {transaction.linked_branch_id
              ? branchNameById[transaction.linked_branch_id] ?? "—"
              : "—"}
          </DetailRow>
        </div>

        <Separator />

        <div className="grid grid-cols-2 gap-4">
          <DetailRow label="Ingreso vinculado">
            {transaction.linked_income_friendly_id ? (
              <span className="font-mono text-xs">
                {transaction.linked_income_friendly_id}
              </span>
            ) : (
              "—"
            )}
          </DetailRow>
          <DetailRow label="Gasto vinculado">
            {transaction.linked_expense_friendly_id ? (
              <span className="font-mono text-xs">
                {transaction.linked_expense_friendly_id}
              </span>
            ) : (
              "—"
            )}
          </DetailRow>
          <DetailRow label="Cuenta relacionada">
            {relatedAccount ?? "—"}
          </DetailRow>
          <DetailRow label="Transferencia relacionada">
            {transaction.related_transfer_friendly_id ? (
              <span className="font-mono text-xs">
                {transaction.related_transfer_friendly_id}
              </span>
            ) : (
              "—"
            )}
          </DetailRow>
        </div>

        <Separator />

        <div className="grid grid-cols-2 gap-4">
          <DetailRow label="Creado por">
            {transaction.created_by
              ? userNameById[transaction.created_by] ?? "—"
              : "—"}
          </DetailRow>
          <DetailRow label="Fecha de creacion">
            {transaction.created_at
              ? format(new Date(transaction.created_at), "d 'de' MMMM yyyy, HH:mm", { locale: es })
              : "—"}
          </DetailRow>
        </div>

        {canCategorize ? (
          <>
            <Separator />
            <CategorizeTransactionForm
              key={transaction.id}
              transaction={transaction}
              branchIds={categorizeBranchIds ?? []}
              branchNameById={branchNameById}
              onDone={() => onOpenChange(false)}
            />
          </>
        ) : null}

        {canReverseTransfer && isTransfer ? (
          <>
            <Separator />
            <ConfirmDialog
              title="Anular transferencia"
              description="Se eliminaran ambos movimientos y sus comisiones, y se restauraran los balances de las dos cuentas."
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
              <Button type="button" variant="destructive" className="w-full">
                Anular transferencia
              </Button>
            </ConfirmDialog>
          </>
        ) : null}
        {canReverseMovement ? (
          <>
            <Separator />
            <ConfirmDialog
              title="Anular movimiento"
              description="Se eliminara el movimiento junto con su ingreso, gasto o cuenta por cobrar, y se restaurara el balance de la cuenta."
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
              <Button type="button" variant="destructive" className="w-full">
                Anular movimiento
              </Button>
            </ConfirmDialog>
          </>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
