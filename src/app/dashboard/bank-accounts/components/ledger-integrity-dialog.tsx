"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";

import { runLedgerIntegrityCheck } from "@/actions/account-reconciliation";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";

const checkLabel: Record<string, string> = {
  balance_mismatch: "Balance no coincide con los movimientos",
  negative_balance: "Balance negativo",
  income_without_movement: "Ingreso sin movimiento bancario",
  expense_without_movement: "Gasto sin movimiento bancario",
  movement_link_broken: "Movimiento con vinculo roto",
  movement_mismatch: "Monto o cuenta distinta al movimiento",
  orphan_fee: "Comision huerfana",
  transfer_unpaired: "Transferencia sin contraparte",
  receivable_paid_mismatch: "CxC: abonado no coincide con los cobros",
  payable_paid_mismatch: "CxP: abonado no coincide con los pagos",
  uncategorized_movements: "Movimientos sin categorizar",
};

export function LedgerIntegrityDialog() {
  const [open, setOpen] = React.useState(false);

  const { data, isFetching, isError, error, refetch } = useQuery({
    queryKey: ["ledgerIntegrity"],
    queryFn: () => runLedgerIntegrityCheck(),
    enabled: open,
    staleTime: 0,
  });

  const groups = React.useMemo(() => {
    const map = new Map<string, NonNullable<typeof data>>();
    (data ?? []).forEach((issue) => {
      const list = map.get(issue.check_code) ?? [];
      list.push(issue);
      map.set(issue.check_code, list);
    });
    return Array.from(map.entries());
  }, [data]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" className="rounded-2xl">
          <ShieldCheck className="mr-2 h-4 w-4" />
          Integridad
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Chequeo de integridad</DialogTitle>
          <p className="text-sm text-muted-foreground">
            Revisa que balances, movimientos, ingresos, gastos, CxC y CxP sean
            coherentes entre si. No modifica ningun dato.
          </p>
        </DialogHeader>

        {isFetching ? (
          <p className="text-sm text-muted-foreground">Revisando...</p>
        ) : isError ? (
          <p className="text-sm text-red-500">
            {error instanceof Error ? error.message : "No se pudo revisar."}
          </p>
        ) : groups.length === 0 ? (
          <p className="text-sm text-emerald-700">
            Sin inconsistencias: todo cuadra.
          </p>
        ) : (
          <div className="space-y-4">
            {groups.map(([code, issues]) => (
              <div key={code} className="space-y-1">
                <p className="text-sm font-semibold">
                  {checkLabel[code] ?? code} ({issues.length})
                </p>
                <ul className="divide-y rounded-lg border">
                  {issues.map((issue) => (
                    <li key={`${code}-${issue.entity_id}`} className="px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-muted-foreground">
                        {issue.reference ?? issue.entity_id}
                      </span>
                      <p className="text-muted-foreground">{issue.detail}</p>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        )}

        <Button
          type="button"
          variant="outline"
          onClick={() => refetch()}
          disabled={isFetching}
        >
          Volver a revisar
        </Button>
      </DialogContent>
    </Dialog>
  );
}
