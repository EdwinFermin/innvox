"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { es } from "date-fns/locale";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useAuthStore } from "@/store/auth";
import { formatDateOnly } from "@/utils/dates";

export interface PaymentHistoryRow {
  id: string;
  amount: number;
  date: string;
  bank_account_id: string;
}

interface PaymentHistoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  subtitle?: string;
  emptyLabel: string;
  queryKey: readonly unknown[];
  fetchPayments: () => Promise<PaymentHistoryRow[]>;
  canVoid: boolean;
  voidTitle: string;
  voidDescription: string;
  voidSuccessLabel: string;
  onVoid: (paymentId: string) => Promise<void>;
  invalidateKeys: string[];
}

const currencyFormatter = new Intl.NumberFormat("es-DO", {
  style: "currency",
  currency: "DOP",
});

export function PaymentHistoryDialog({
  open,
  onOpenChange,
  title,
  subtitle,
  emptyLabel,
  queryKey,
  fetchPayments,
  canVoid,
  voidTitle,
  voidDescription,
  voidSuccessLabel,
  onVoid,
  invalidateKeys,
}: PaymentHistoryDialogProps) {
  const queryClient = useQueryClient();
  const { user } = useAuthStore();
  const { data: bankAccounts } = useBankAccounts(user?.id || "", {
    activeOnly: false,
  });

  const { data: payments, isLoading } = useQuery({
    queryKey,
    queryFn: fetchPayments,
    enabled: open,
  });

  const accountNameById = new Map(
    bankAccounts.map((account) => [account.id, account.account_name]),
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="dashboard-dialog-content sm:max-w-md">
        <DialogHeader className="dashboard-dialog-header">
          <DialogTitle className="text-xl font-semibold tracking-[-0.02em]">{title}</DialogTitle>
          {subtitle ? <DialogDescription>{subtitle}</DialogDescription> : null}
        </DialogHeader>

        <div className="dashboard-dialog-body">
        {isLoading ? (
          <p className="text-sm text-muted-foreground">Cargando…</p>
        ) : !payments || payments.length === 0 ? (
          <p className="text-sm text-muted-foreground">{emptyLabel}</p>
        ) : (
          <ul className="divide-y divide-border">
            {payments.map((payment) => (
              <li
                key={payment.id}
                className="flex items-center justify-between gap-3 py-3"
              >
                <div className="min-w-0">
                  <p className="text-sm font-medium tabular-nums">
                    {currencyFormatter.format(Number(payment.amount || 0))}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {formatDateOnly(payment.date, "d 'de' MMM yyyy", es) ?? "—"}
                    {" · "}
                    {accountNameById.get(payment.bank_account_id) ?? "Cuenta"}
                  </p>
                </div>
                {canVoid ? (
                  <ConfirmDialog
                    title={voidTitle}
                    description={voidDescription}
                    confirmLabel="Anular"
                    onConfirm={async () => {
                      try {
                        await onVoid(payment.id);
                        toast.success(voidSuccessLabel);
                        void queryClient.invalidateQueries({ queryKey });
                        invalidateKeys.forEach((key) => {
                          void queryClient.invalidateQueries({ queryKey: [key] });
                        });
                      } catch (error) {
                        toast.error(
                          error instanceof Error && error.message
                            ? error.message
                            : "No se pudo anular",
                        );
                        throw error;
                      }
                    }}
                  >
                    <Button type="button" variant="outline" size="sm">
                      Anular
                    </Button>
                  </ConfirmDialog>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
