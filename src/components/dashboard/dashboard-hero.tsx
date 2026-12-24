"use client";

import * as React from "react";
import Link from "next/link";

import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/ui/error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { mapError } from "@/lib/error-messages";
import { formatMoney } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useExpenses } from "@/hooks/use-expenses";
import { useIncomes } from "@/hooks/use-incomes";
import { useInvoices } from "@/hooks/use-invoices";
import { useAuthStore } from "@/store/auth";
import { extractDateOnlyKey, getTimestampDateKey, getTodayDateKey } from "@/utils/dates";

const VISIBLE_ACCOUNTS = 4;

type Comparison = { current: number; previous: number };

// Adds each row to this month or to the same stretch of last month, so a month
// in progress is never compared against a complete one.
function compareToDate<T extends { amount: number }>(
  rows: T[],
  getKey: (row: T) => string | null,
  today: string,
): Comparison {
  const month = today.slice(0, 7);
  const [year, monthNumber] = month.split("-").map(Number);
  const previousMonth =
    monthNumber === 1
      ? `${year - 1}-12`
      : `${year}-${String(monthNumber - 1).padStart(2, "0")}`;
  const previousCutoff = `${previousMonth}-${today.slice(8)}`;

  return rows.reduce<Comparison>(
    (acc, row) => {
      const key = getKey(row);
      if (!key) return acc;
      if (key.startsWith(month) && key <= today) acc.current += Number(row.amount || 0);
      if (key.startsWith(previousMonth) && key <= previousCutoff) acc.previous += Number(row.amount || 0);
      return acc;
    },
    { current: 0, previous: 0 },
  );
}

function MonthFigure({ label, current, previous }: Comparison & { label: string }) {
  const change = previous > 0 ? ((current - previous) / previous) * 100 : null;

  return (
    <div className="min-w-0 px-5 py-4">
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-1">
        <div className={cn("truncate text-xl font-semibold tabular-nums", current < 0 && "text-destructive")}>
          {formatMoney(current)}
        </div>
        <div className="mt-1 text-xs tabular-nums text-muted-foreground">
          {change !== null ? `${change > 0 ? "+" : ""}${change.toFixed(1)}% · ` : ""}
          antes {formatMoney(previous)}
        </div>
      </dd>
    </div>
  );
}

export function DashboardHero() {
  const { user } = useAuthStore();
  const userId = user?.id ?? "";
  const allowedBranchIds = user?.type === "USER" ? user.branch_ids : undefined;
  const canViewAccounts = can(user?.type, PERMISSIONS.treasuryView);

  const accountsQuery = useBankAccounts(userId, { allowedBranchIds });
  const incomesQuery = useIncomes(userId);
  const expensesQuery = useExpenses(userId);
  const invoicesQuery = useInvoices(userId);
  const queries = [accountsQuery, incomesQuery, expensesQuery, invoicesQuery];

  const accounts = accountsQuery.data;
  const incomes = incomesQuery.data;
  const expenses = expensesQuery.data;
  const invoices = invoicesQuery.data;

  const today = getTodayDateKey();

  const { balances, topAccounts } = React.useMemo(() => {
    // Balances in different currencies must never be added together.
    const totals = { DOP: 0, USD: 0 };
    accounts.forEach((account) => {
      totals[account.currency] += Number(account.current_balance || 0);
    });

    const sorted = [...accounts].sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        Number(b.current_balance || 0) - Number(a.current_balance || 0),
    );

    return { balances: totals, topAccounts: sorted.slice(0, VISIBLE_ACCOUNTS) };
  }, [accounts]);

  const month = React.useMemo(() => {
    const income = compareToDate(incomes, (row) => extractDateOnlyKey(row.date), today);
    const expense = compareToDate(expenses, (row) => extractDateOnlyKey(row.date), today);

    return {
      income,
      expense,
      net: {
        current: income.current - expense.current,
        previous: income.previous - expense.previous,
      },
      invoiced: compareToDate(invoices, (row) => getTimestampDateKey(row.created_at), today),
    };
  }, [expenses, incomes, invoices, today]);

  // Error wins over loading: React Query marks isError only after all retries.
  const failed = queries.find((query) => query.isError);
  if (failed) {
    return (
      <ErrorState
        title="No pudimos cargar tus balances"
        description={mapError(failed.error)}
        onRetry={() => queries.forEach((query) => void query.refetch())}
      />
    );
  }

  if (!userId || queries.some((query) => query.isLoading)) {
    return (
      <div className="grid gap-4">
        <Skeleton className="h-56 rounded-2xl" />
        <Skeleton className="h-28 rounded-2xl" />
      </div>
    );
  }

  const hasUsdAccounts = accounts.some((account) => account.currency === "USD");

  return (
    <div className="grid gap-4">
      <section
        aria-labelledby="cash-heading"
        className="grid gap-8 rounded-2xl bg-brand-deep p-6 text-white lg:grid-cols-2 lg:gap-12 lg:p-8"
      >
        <div className="flex flex-col justify-between gap-8">
          <div>
            <h2 id="cash-heading" className="text-sm text-white/80">
              Efectivo disponible
            </h2>
            <div className="mt-2 break-words text-4xl font-semibold tracking-tight tabular-nums sm:text-5xl">
              {formatMoney(balances.DOP)}
            </div>
            {hasUsdAccounts ? (
              <div className="mt-2 text-2xl font-semibold tabular-nums text-white/90">
                {formatMoney(balances.USD, "USD")}
              </div>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild className="bg-white text-brand-deep hover:bg-white/90">
              <Link href="/dashboard/transactions/incomes?new=1">Registrar ingreso</Link>
            </Button>
            <Button
              asChild
              variant="ghost"
              className="border border-white/30 text-white hover:bg-white/10 hover:text-white dark:hover:bg-white/10"
            >
              <Link href="/dashboard/transactions/expenses?new=1">Registrar gasto</Link>
            </Button>
          </div>
        </div>

        <div>
          {topAccounts.length > 0 ? (
            <ul className="divide-y divide-white/15">
              {topAccounts.map((account) => {
                const balance = Number(account.current_balance || 0);
                return (
                  <li key={account.id} className="flex items-baseline justify-between gap-4 py-3 first:pt-0">
                    <span className="min-w-0 truncate text-sm text-white/90">{account.account_name}</span>
                    <span className="shrink-0 font-medium tabular-nums">
                      {formatMoney(balance, account.currency)}
                      {balance < 0 ? <span className="ml-2 text-xs text-red-200">Sobregirada</span> : null}
                    </span>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="text-sm text-white/80">Todavía no hay cuentas activas.</p>
          )}
          {canViewAccounts ? (
            <Link
              href="/dashboard/bank-accounts"
              className="mt-3 inline-block rounded text-sm font-medium underline underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
            >
              {accounts.length > VISIBLE_ACCOUNTS ? `Ver las ${accounts.length} cuentas` : "Ver cuentas"}
            </Link>
          ) : null}
        </div>
      </section>

      <section aria-labelledby="month-heading" className="dashboard-panel overflow-hidden">
        <h2 id="month-heading" className="px-5 pt-4 text-sm font-medium">
          Este mes, comparado con el mismo día del mes pasado
        </h2>
        <dl className="grid grid-cols-1 divide-y divide-border sm:grid-cols-2 sm:divide-y-0 xl:grid-cols-4 xl:divide-x">
          <MonthFigure label="Ingresos" {...month.income} />
          <MonthFigure label="Gastos" {...month.expense} />
          <MonthFigure label="Flujo neto" {...month.net} />
          <MonthFigure label="Facturado" {...month.invoiced} />
        </dl>
      </section>
    </div>
  );
}
