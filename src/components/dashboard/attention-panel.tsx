"use client";

import * as React from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";

import { CompleteAlertDialog } from "@/app/dashboard/costos-operativos/components/complete-alert-dialog";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useBranches } from "@/hooks/use-branches";
import { useCuadreSyncs } from "@/hooks/use-cuadre-syncs";
import { useOperatingCostAlerts } from "@/hooks/use-operating-cost-alerts";
import { usePayables } from "@/hooks/use-payables";
import { useReceivables } from "@/hooks/use-receivables";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { mapError } from "@/lib/error-messages";
import { formatMoney, type CurrencyCode } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/auth";
import type { OperatingCostAlert } from "@/types/operating-cost.types";
import { extractDateOnlyKey, getTodayDateKey } from "@/utils/dates";

const COLLAPSED_COUNT = 6;
const UPCOMING_DAYS = 7;

type AttentionItem = {
  id: string;
  kind: string;
  name: string;
  days: number;
  amount: number;
  currency: CurrencyCode;
  href?: string;
  actionLabel?: string;
  alert?: OperatingCostAlert;
};

const toUtc = (key: string) => Date.parse(`${key}T00:00:00Z`);

function getDaysUntil(date: string, today: string) {
  const key = extractDateOnlyKey(date);
  return key ? Math.round((toUtc(key) - toUtc(today)) / 86400000) : null;
}

function getDueLabel(days: number) {
  if (days === 0) return "Vence hoy";
  const count = Math.abs(days);
  const unit = count === 1 ? "día" : "días";
  return days < 0 ? `Vencido hace ${count} ${unit}` : `Vence en ${count} ${unit}`;
}

const isPaid = (status: string | null) => (status ?? "").toLowerCase() === "pagado";

export function AttentionPanel() {
  const { user } = useAuthStore();
  const userId = user?.id ?? "";
  const isAdmin = can(user?.type, PERMISSIONS.settingsManage);
  const allowedBranchIds = user?.type === "USER" ? user.branch_ids : undefined;

  const alertsQuery = useOperatingCostAlerts(userId, { branchIds: allowedBranchIds });
  const receivablesQuery = useReceivables(userId);
  const payablesQuery = usePayables(userId);
  const branchesQuery = useBranches(userId, allowedBranchIds);
  // Only admins can sync cuadres; an empty id keeps the query disabled.
  const syncsQuery = useCuadreSyncs(isAdmin ? userId : "");
  const queries = [alertsQuery, receivablesQuery, payablesQuery, branchesQuery, syncsQuery];

  const alerts = alertsQuery.data;
  const receivables = receivablesQuery.data;
  const payables = payablesQuery.data;
  const branches = branchesQuery.data;
  const syncs = syncsQuery.data;

  const [expanded, setExpanded] = React.useState(false);
  const [completingAlert, setCompletingAlert] = React.useState<OperatingCostAlert | null>(null);
  const [completeDialogOpen, setCompleteDialogOpen] = React.useState(false);

  const today = getTodayDateKey();

  const items = React.useMemo(() => {
    const result: AttentionItem[] = [];
    const isVisible = (branchId: string | null) =>
      !allowedBranchIds?.length || !branchId || allowedBranchIds.includes(branchId);

    alerts.forEach((alert) => {
      const days = getDaysUntil(alert.due_date, today);
      if (alert.status !== "pending" || days === null) return;
      result.push({
        id: `alert-${alert.id}`,
        kind: "Costo operativo",
        name: alert.operating_cost_name || "Costo operativo",
        days,
        amount: Number(alert.default_amount || 0),
        currency: alert.currency ?? "DOP",
        alert,
      });
    });

    receivables.forEach((receivable) => {
      const days = getDaysUntil(receivable.due_date, today);
      const outstanding = Number(receivable.amount || 0) - Number(receivable.paid_amount || 0);
      if (isPaid(receivable.status) || outstanding <= 0 || !isVisible(receivable.branch_id)) return;
      if (days === null || days > UPCOMING_DAYS) return;
      result.push({
        id: `receivable-${receivable.id}`,
        kind: "Por cobrar",
        name: receivable.name,
        days,
        amount: outstanding,
        currency: "DOP",
        href: "/dashboard/receivables",
        actionLabel: "Ir a cobrar",
      });
    });

    payables.forEach((payable) => {
      const days = getDaysUntil(payable.due_date, today);
      if (isPaid(payable.status) || !isVisible(payable.branch_id)) return;
      if (days === null || days > UPCOMING_DAYS) return;
      result.push({
        id: `payable-${payable.id}`,
        kind: "Por pagar",
        name: payable.name,
        days,
        amount: Number(payable.amount || 0) - Number(payable.paid_amount || 0),
        currency: "DOP",
        href: "/dashboard/payables",
        actionLabel: "Ver cuenta",
      });
    });

    return result.sort((a, b) => a.days - b.days || b.amount - a.amount);
  }, [alerts, allowedBranchIds, payables, receivables, today]);

  const unsyncedBranches = React.useMemo(() => {
    if (!isAdmin) return [];
    const yesterday = new Date(toUtc(today) - 86400000).toISOString().slice(0, 10);
    const synced = new Set(
      syncs
        .filter((sync) => extractDateOnlyKey(sync.cuadre_date) === yesterday)
        .map((sync) => sync.branch_id),
    );
    return branches.filter((branch) => branch.enviosrd_branch_key && !synced.has(branch.id));
  }, [branches, isAdmin, syncs, today]);

  const failed = queries.find((query) => query.isError);
  if (failed) {
    return (
      <ErrorState
        title="No pudimos cargar los pendientes"
        description={mapError(failed.error)}
        onRetry={() => queries.filter((query) => query.isError).forEach((query) => void query.refetch())}
      />
    );
  }

  if (!userId || queries.some((query) => query.isLoading)) {
    return <Skeleton className="h-64 rounded-2xl" />;
  }

  const overdueCount = items.filter((item) => item.days < 0).length;
  const visibleItems = expanded ? items : items.slice(0, COLLAPSED_COUNT);
  const isEmpty = items.length === 0 && unsyncedBranches.length === 0;

  return (
    <section aria-labelledby="attention-heading" className="dashboard-panel overflow-hidden">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-5 pb-3 pt-5">
        <h2 id="attention-heading" className="text-lg font-semibold tracking-tight">
          Qué atender hoy
        </h2>
        {overdueCount > 0 ? (
          <p className="text-sm font-medium text-destructive">
            {overdueCount} {overdueCount === 1 ? "vencido" : "vencidos"}
          </p>
        ) : null}
      </div>

      {isEmpty ? (
        <p className="flex items-center gap-2 border-t border-border px-5 py-6 text-sm text-muted-foreground">
          <CheckCircle2 className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Nada vencido ni por vencer en los próximos {UPCOMING_DAYS} días.
        </p>
      ) : (
        <ul className="divide-y divide-border border-t border-border">
          {unsyncedBranches.length > 0 ? (
            <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <div className="font-medium">
                  {unsyncedBranches.length === 1
                    ? "1 sucursal sin cuadre de ayer"
                    : `${unsyncedBranches.length} sucursales sin cuadre de ayer`}
                </div>
                <div className="truncate text-sm text-muted-foreground">
                  {unsyncedBranches.map((branch) => branch.name).join(", ")}
                </div>
              </div>
              <Button asChild variant="outline" size="sm">
                <Link href="/dashboard/sync-cuadres">Sincronizar cuadres</Link>
              </Button>
            </li>
          ) : null}
          {visibleItems.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
              <div className="min-w-0 flex-1 basis-56">
                <div className="truncate font-medium">{item.name}</div>
                <div className="text-sm text-muted-foreground">
                  {item.kind} ·{" "}
                  <span
                    className={cn(
                      item.days < 0 && "font-medium text-destructive",
                      item.days >= 0 && item.days <= 3 && "font-medium text-amber-700 dark:text-amber-400",
                    )}
                  >
                    {getDueLabel(item.days)}
                  </span>
                </div>
              </div>
              <div className="font-semibold tabular-nums">{formatMoney(item.amount, item.currency)}</div>
              {item.href ? (
                <Button asChild variant="outline" size="sm" className="sm:w-28">
                  <Link href={item.href}>{item.actionLabel}</Link>
                </Button>
              ) : isAdmin && item.alert ? (
                <Button
                  variant="outline"
                  size="sm"
                  className="sm:w-28"
                  onClick={() => {
                    setCompletingAlert(item.alert ?? null);
                    setCompleteDialogOpen(true);
                  }}
                >
                  Completar
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {items.length > COLLAPSED_COUNT ? (
        <div className="border-t border-border px-3 py-2">
          <Button
            variant="ghost"
            size="sm"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? "Ver menos" : `Ver los ${items.length} pendientes`}
          </Button>
        </div>
      ) : null}

      {isAdmin ? (
        <CompleteAlertDialog
          alert={completingAlert}
          open={completeDialogOpen}
          onOpenChange={(open) => {
            setCompleteDialogOpen(open);
            if (!open) setCompletingAlert(null);
          }}
        />
      ) : null}
    </section>
  );
}
