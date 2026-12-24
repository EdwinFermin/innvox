"use client";

import * as React from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { DashboardChartSkeleton } from "@/components/dashboard/dashboard-loading";
import {
  ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import { ErrorState } from "@/components/ui/error-state";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useExpenses } from "@/hooks/use-expenses";
import { useIncomes } from "@/hooks/use-incomes";
import { useIsMobile } from "@/hooks/use-mobile";
import { mapError } from "@/lib/error-messages";
import { formatCompact, formatMoney } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/auth";
import { extractDateOnlyKey, getTodayDateKey, parseDateOnly } from "@/utils/dates";

const chartConfig = {
  income: { label: "Ingresos", color: "var(--chart-1)" },
  expense: { label: "Gastos", color: "var(--chart-4)" },
} satisfies ChartConfig;

// `step` is how many days each bar covers.
const RANGES = {
  "7d": { label: "7 días", buckets: 7, step: 1 },
  "30d": { label: "30 días", buckets: 30, step: 1 },
  "90d": { label: "13 semanas", buckets: 13, step: 7 },
} as const;

type RangeKey = keyof typeof RANGES;

const DAY_MS = 86400000;

const formatDay = (key: string) =>
  parseDateOnly(key)?.toLocaleDateString("es-DO", { month: "short", day: "numeric" }) ?? key;

export function ChartAreaInteractive() {
  const isMobile = useIsMobile();
  const { user } = useAuthStore();
  const userId = user?.id ?? "";
  const incomesQuery = useIncomes(userId);
  const expensesQuery = useExpenses(userId);
  const incomes = incomesQuery.data;
  const expenses = expensesQuery.data;
  const [range, setRange] = React.useState<RangeKey>("30d");

  React.useEffect(() => {
    if (isMobile) setRange("7d");
  }, [isMobile]);

  const today = getTodayDateKey();
  const { step } = RANGES[range];

  const data = React.useMemo(() => {
    const { buckets, step: bucketDays } = RANGES[range];
    const end = Date.parse(`${today}T00:00:00Z`);
    const start = end - (buckets * bucketDays - 1) * DAY_MS;
    // Every bucket exists even without movements, so gaps read as zero.
    const result = Array.from({ length: buckets }, (_, index) => ({
      date: new Date(start + index * bucketDays * DAY_MS).toISOString().slice(0, 10),
      income: 0,
      expense: 0,
    }));

    const add = (date: string, amount: number, field: "income" | "expense") => {
      const key = extractDateOnlyKey(date);
      if (!key) return;
      const time = Date.parse(`${key}T00:00:00Z`);
      if (time < start || time > end) return;
      result[Math.floor((time - start) / (bucketDays * DAY_MS))][field] += Number(amount || 0);
    };

    incomes.forEach((income) => add(income.date, income.amount, "income"));
    expenses.forEach((expense) => add(expense.date, expense.amount, "expense"));

    return result;
  }, [expenses, incomes, range, today]);

  const totals = React.useMemo(
    () =>
      data.reduce(
        (acc, item) => ({
          income: acc.income + item.income,
          expense: acc.expense + item.expense,
        }),
        { income: 0, expense: 0 },
      ),
    [data],
  );
  const net = totals.income - totals.expense;
  const hasMovements = totals.income > 0 || totals.expense > 0;

  const failed = [incomesQuery, expensesQuery].find((query) => query.isError);
  if (failed) {
    return (
      <ErrorState
        title="No pudimos cargar el flujo de caja"
        description={mapError(failed.error)}
        onRetry={() => {
          void incomesQuery.refetch();
          void expensesQuery.refetch();
        }}
      />
    );
  }

  if (!userId || incomesQuery.isLoading || expensesQuery.isLoading) {
    return <DashboardChartSkeleton />;
  }

  return (
    <section aria-labelledby="cash-flow-heading" className="dashboard-panel p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 id="cash-flow-heading" className="text-lg font-semibold tracking-tight">
            Flujo de caja
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {step === 1 ? "Ingresos y gastos de cada día." : "Ingresos y gastos de cada semana."}
          </p>
        </div>
        <ToggleGroup
          type="single"
          value={range}
          onValueChange={(value) => {
            if (value) setRange(value as RangeKey);
          }}
          variant="outline"
          size="sm"
          aria-label="Periodo del flujo de caja"
        >
          {(Object.keys(RANGES) as RangeKey[]).map((key) => (
            <ToggleGroupItem key={key} value={key} className="px-3">
              {RANGES[key].label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>

      <dl className="mt-5 flex flex-wrap gap-x-10 gap-y-3">
        <div>
          <dt className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="size-2.5 rounded-sm bg-chart-1" aria-hidden="true" />
            Ingresos
          </dt>
          <dd className="text-lg font-semibold tabular-nums">{formatMoney(totals.income)}</dd>
        </div>
        <div>
          <dt className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="size-2.5 rounded-sm bg-chart-4" aria-hidden="true" />
            Gastos
          </dt>
          <dd className="text-lg font-semibold tabular-nums">{formatMoney(totals.expense)}</dd>
        </div>
        <div>
          <dt className="text-sm text-muted-foreground">Neto</dt>
          <dd className={cn("text-lg font-semibold tabular-nums", net < 0 && "text-destructive")}>
            {formatMoney(net)}
          </dd>
        </div>
      </dl>

      {hasMovements ? (
        <ChartContainer config={chartConfig} className="mt-5 aspect-auto h-64 w-full">
          <BarChart data={data} margin={{ left: 0, right: 0, top: 4 }} barGap={2}>
            <CartesianGrid vertical={false} />
            <XAxis
              dataKey="date"
              tickLine={false}
              axisLine={false}
              tickMargin={8}
              minTickGap={24}
              tickFormatter={formatDay}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={52}
              tickFormatter={(value) => formatCompact(Number(value))}
            />
            <ChartTooltip
              content={
                <ChartTooltipContent
                  labelFormatter={(value) =>
                    step === 1 ? formatDay(String(value)) : `Semana del ${formatDay(String(value))}`
                  }
                  formatter={(value, name) => (
                    <div className="flex w-full justify-between gap-4">
                      <span className="text-muted-foreground">
                        {chartConfig[name as keyof typeof chartConfig]?.label ?? name}
                      </span>
                      <span className="font-medium tabular-nums">{formatMoney(Number(value))}</span>
                    </div>
                  )}
                />
              }
            />
            <Bar dataKey="income" fill="var(--color-income)" radius={[3, 3, 0, 0]} maxBarSize={28} />
            <Bar dataKey="expense" fill="var(--color-expense)" radius={[3, 3, 0, 0]} maxBarSize={28} />
          </BarChart>
        </ChartContainer>
      ) : (
        <p className="mt-5 border-t border-border pt-5 text-sm text-muted-foreground">
          No hay ingresos ni gastos en este periodo. Elige uno más largo o registra un movimiento.
        </p>
      )}
    </section>
  );
}
