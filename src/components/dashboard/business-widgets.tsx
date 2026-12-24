"use client";

import * as React from "react";
import { ArrowDownLeft, ArrowUpRight, FileText } from "lucide-react";

import { DashboardWidgetsSkeleton } from "@/components/dashboard/dashboard-loading";
import { ErrorState } from "@/components/ui/error-state";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { mapError } from "@/lib/error-messages";
import { formatMoney } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import { useBranches } from "@/hooks/use-branches";
import { useClients } from "@/hooks/use-clients";
import { useExpenses } from "@/hooks/use-expenses";
import { useIncomes } from "@/hooks/use-incomes";
import { useInvoices } from "@/hooks/use-invoices";
import { useAuthStore } from "@/store/auth";
import { getDateOnlyMonthKey, getTodayDateKey, getTimestampMonthKey } from "@/utils/dates";

const activityStyles = {
  Factura: { icon: FileText, sign: "", className: "text-foreground" },
  Ingreso: { icon: ArrowUpRight, sign: "+", className: "text-emerald-700 dark:text-emerald-400" },
  Gasto: { icon: ArrowDownLeft, sign: "-", className: "text-rose-700 dark:text-rose-400" },
} as const;

export function BusinessWidgets() {
  const { user } = useAuthStore();
  const userId = user?.id ?? "";
  const allowedBranchIds = user?.type === "USER" ? user.branch_ids : undefined;

  const {
    data: branches,
    isLoading: branchesLoading,
    isError: branchesError,
    error: branchesErrorValue,
    refetch: refetchBranches,
  } = useBranches(userId, allowedBranchIds);
  const {
    data: clients,
    isLoading: clientsLoading,
    isError: clientsError,
    error: clientsErrorValue,
    refetch: refetchClients,
  } = useClients(userId);
  const {
    data: invoices,
    isLoading: invoicesLoading,
    isError: invoicesError,
    error: invoicesErrorValue,
    refetch: refetchInvoices,
  } = useInvoices(userId);
  const {
    data: incomes,
    isLoading: incomesLoading,
    isError: incomesError,
    error: incomesErrorValue,
    refetch: refetchIncomes,
  } = useIncomes(userId);
  const {
    data: expenses,
    isLoading: expensesLoading,
    isError: expensesError,
    error: expensesErrorValue,
    refetch: refetchExpenses,
  } = useExpenses(userId);

  const currentMonthKey = getTodayDateKey().slice(0, 7);

  const branchPerformance = React.useMemo(() => {
    const map = new Map<string, { id: string; branch: string; income: number; expense: number; net: number }>();

    branches.forEach((branch) => {
      map.set(branch.id, {
        id: branch.id,
        branch: branch.name,
        income: 0,
        expense: 0,
        net: 0,
      });
    });

    incomes.forEach((income) => {
      if (!income.branch_id || getDateOnlyMonthKey(income.date) !== currentMonthKey) return;
      const current = map.get(income.branch_id);
      if (!current) return;
      current.income += Number(income.amount || 0);
      current.net += Number(income.amount || 0);
    });

    expenses.forEach((expense) => {
      if (!expense.branch_id || getDateOnlyMonthKey(expense.date) !== currentMonthKey) return;
      const current = map.get(expense.branch_id);
      if (!current) return;
      current.expense += Number(expense.amount || 0);
      current.net -= Number(expense.amount || 0);
    });

    return Array.from(map.values())
      .filter((item) => item.income > 0 || item.expense > 0)
      .sort((a, b) => b.net - a.net);
  }, [branches, currentMonthKey, expenses, incomes]);
  // One scale for every row, so bar lengths are comparable between branches.
  const branchMax = Math.max(1, ...branchPerformance.flatMap((item) => [item.income, item.expense]));

  const monthInvoices = invoices.filter(
    (invoice) => getTimestampMonthKey(invoice.created_at) === currentMonthKey,
  );
  const monthInvoicedTotal = monthInvoices.reduce(
    (acc, invoice) => acc + Number(invoice.amount || 0),
    0,
  );
  const averageTicket = monthInvoices.length === 0 ? 0 : monthInvoicedTotal / monthInvoices.length;

  const recentActivity = React.useMemo(() => {
    const items = [
      ...invoices.map((invoice) => ({
        id: `invoice-${invoice.id}`,
        title: invoice.client_name || invoice.description || invoice.id,
        type: "Factura" as const,
        amount: Number(invoice.amount || 0),
        date: invoice.created_at,
      })),
      ...incomes.map((income) => ({
        id: `income-${income.id}`,
        title: income.description || income.friendly_id,
        type: "Ingreso" as const,
        amount: Number(income.amount || 0),
        date: income.created_at || income.date,
      })),
      ...expenses.map((expense) => ({
        id: `expense-${expense.id}`,
        title: expense.description || expense.friendly_id,
        type: "Gasto" as const,
        amount: Number(expense.amount || 0),
        date: expense.created_at || expense.date,
      })),
    ];

    return items
      .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime())
      .slice(0, 6);
  }, [expenses, incomes, invoices]);

  const isError =
    branchesError ||
    clientsError ||
    invoicesError ||
    incomesError ||
    expensesError;
  // First truthy error in the spec's listed hook order.
  const firstError =
    branchesErrorValue ??
    clientsErrorValue ??
    invoicesErrorValue ??
    incomesErrorValue ??
    expensesErrorValue;
  const retryAll = () => {
    refetchBranches();
    refetchClients();
    refetchInvoices();
    refetchIncomes();
    refetchExpenses();
  };

  const isLoading =
    !userId ||
    branchesLoading ||
    clientsLoading ||
    invoicesLoading ||
    incomesLoading ||
    expensesLoading;

  // Error wins over loading: React Query marks isError only after all retries,
  // so by then isLoading is already false (R13/R14).
  if (isError) {
    return (
      <div className="grid grid-cols-1 gap-4">
        <ErrorState
          title="Algo salió mal"
          description={mapError(firstError)}
          onRetry={retryAll}
        />
      </div>
    );
  }

  if (isLoading) {
    return <DashboardWidgetsSkeleton />;
  }

  return (
    <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-5 lg:gap-5">
      <section aria-labelledby="branches-heading" className="dashboard-panel min-w-0 overflow-hidden xl:col-span-3">
        <div className="px-5 pb-3 pt-5">
          <h2 id="branches-heading" className="text-lg font-semibold tracking-tight">
            Sucursales este mes
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">Ordenadas por lo que dejaron después de gastos.</p>
        </div>
        {branchPerformance.length > 0 ? (
          <Table className="tabular-nums">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-5">Sucursal</TableHead>
                <TableHead className="text-right">Ingresos</TableHead>
                <TableHead className="text-right">Gastos</TableHead>
                <TableHead className="pr-5 text-right">Neto</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {branchPerformance.map((item) => (
                <TableRow key={item.id}>
                  <TableCell className="min-w-40 pl-5">
                    <div className="font-medium">{item.branch}</div>
                    <div className="mt-2 space-y-1" aria-hidden="true">
                      <div
                        className="h-1.5 rounded-sm bg-chart-1"
                        style={{ width: `${(item.income / branchMax) * 100}%` }}
                      />
                      <div
                        className="h-1.5 rounded-sm bg-chart-4"
                        style={{ width: `${(item.expense / branchMax) * 100}%` }}
                      />
                    </div>
                  </TableCell>
                  <TableCell className="text-right">{formatMoney(item.income)}</TableCell>
                  <TableCell className="text-right">{formatMoney(item.expense)}</TableCell>
                  <TableCell className={cn("pr-5 text-right font-semibold", item.net < 0 && "text-destructive")}>
                    {formatMoney(item.net)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        ) : (
          <p className="border-t border-border px-5 py-6 text-sm text-muted-foreground">
            Ninguna sucursal tiene ingresos ni gastos este mes.
          </p>
        )}
        <dl className="flex flex-wrap gap-x-8 gap-y-3 border-t border-border px-5 py-4 text-sm">
          {[
            ["Sucursales", String(branches.length)],
            ["Clientes", String(clients.length)],
            ["Facturas del mes", String(monthInvoices.length)],
            ["Ticket promedio", formatMoney(averageTicket)],
          ].map(([label, value]) => (
            <div key={label}>
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-semibold tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section aria-labelledby="activity-heading" className="dashboard-panel min-w-0 overflow-hidden xl:col-span-2">
        <h2 id="activity-heading" className="px-5 pb-3 pt-5 text-lg font-semibold tracking-tight">
          Actividad reciente
        </h2>
        {recentActivity.length > 0 ? (
          <ul className="divide-y divide-border border-t border-border">
            {recentActivity.map((item) => {
              const { icon: Icon, sign, className } = activityStyles[item.type];
              return (
                <li key={item.id} className="flex items-center gap-3 px-5 py-3">
                  <Icon className={cn("size-4 shrink-0", className)} aria-hidden="true" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium">{item.title}</div>
                    <div className="text-sm text-muted-foreground">
                      {item.type} · {new Intl.DateTimeFormat("es-DO", {
                        month: "short",
                        day: "numeric",
                      }).format(new Date(item.date))}
                    </div>
                  </div>
                  <div className={cn("shrink-0 text-sm font-semibold tabular-nums", className)}>
                    {sign}
                    {formatMoney(item.amount)}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="border-t border-border px-5 py-6 text-sm text-muted-foreground">
            Aquí verás los ingresos, gastos y facturas que registres.
          </p>
        )}
      </section>
    </div>
  );
}
