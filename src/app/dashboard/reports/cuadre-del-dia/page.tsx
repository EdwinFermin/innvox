"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { format } from "date-fns";
import { es } from "date-fns/locale";
import { Building2, Inbox, Printer, RefreshCcw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DashboardPageHeader } from "@/components/ui/dashboard-page-header";
import { EmptyState } from "@/components/ui/empty-state";
import { ErrorState } from "@/components/ui/error-state";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { TableSkeleton } from "@/components/ui/table-skeleton";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import {
  useDailyCloseReport,
  type DailyCloseCashMovementInput,
  type DailyCloseCashMovementRow,
  type DailyCloseMovementRow,
} from "@/hooks/use-daily-close-report";
import { useExpenses } from "@/hooks/use-expenses";
import { useIncomes } from "@/hooks/use-incomes";
import { useBranches } from "@/hooks/use-branches";
import { usePrintDailyClose } from "@/hooks/use-print-daily-close";
import { useAuthStore } from "@/store/auth";
import type { Currency } from "@/types/bank-account.types";
import { mapError } from "@/lib/error-messages";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import { formatDateOnly, getDateInputValue, getTodayDateKey } from "@/utils/dates";

function formatMoney(currency: Currency, amount: number) {
  return new Intl.NumberFormat("es-DO", {
    style: "currency",
    currency,
    minimumFractionDigits: 2,
  }).format(amount);
}

function movementTypeLabel(row: DailyCloseMovementRow) {
  if (row.kind === "expense") return "Gasto";
  return row.method === "cash" ? "Ingreso efectivo" : "Ingreso transferencia";
}

function movementPillClass(row: DailyCloseMovementRow) {
  if (row.kind === "expense") return "border-red-200 bg-red-50 text-red-700 dark:border-red-800/40 dark:bg-red-950/40 dark:text-red-400";
  return row.method === "cash"
    ? "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-900/30 dark:text-amber-300"
    : "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800/40 dark:bg-emerald-950/40 dark:text-emerald-400";
}

const EMPTY_CASH_MOVEMENTS: DailyCloseCashMovementInput[] = [];

const cashMovementTypeLabel: Record<DailyCloseCashMovementRow["type"], string> = {
  transfer_in: "Transferencia recibida",
  transfer_out: "Transferencia enviada",
  deposit: "Depósito",
  withdrawal: "Retiro",
};

function shiftDateKey(dateKey: string, days: number) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString();
}

function accountLabel(row: DailyCloseMovementRow) {
  if (row.bankAccountName) return row.bankAccountName;
  if (row.kind === "income" && row.method === "cash") return "Efectivo";
  if (row.kind === "expense" && row.paymentMethod === "cash") return "Efectivo";
  return "Sin cuenta";
}

export default function DailyCloseReportPage() {
  const { user } = useAuthStore();
  const allowedBranchIds = user?.type === "USER" ? user.branch_ids : undefined;

  const {
    data: branches,
    isLoading: isBranchesLoading,
    isError: isBranchesError,
    error: branchesError,
    refetch: refetchBranches,
  } = useBranches(user?.id || "", allowedBranchIds);
  const {
    data: incomes,
    isLoading: isIncomesLoading,
    isError: isIncomesError,
    error: incomesError,
    refetch: refetchIncomes,
  } = useIncomes(user?.id || "");
  const {
    data: expenses,
    isLoading: isExpensesLoading,
    isError: isExpensesError,
    error: expensesError,
    refetch: refetchExpenses,
  } = useExpenses(user?.id || "");

  const [selectedDate, setSelectedDate] = React.useState("");
  const [selectedBranchId, setSelectedBranchId] = React.useState("");

  React.useEffect(() => {
    setSelectedDate((currentDate) => currentDate || getTodayDateKey());
  }, []);

  React.useEffect(() => {
    if (!branches.length) {
      setSelectedBranchId("");
      return;
    }

    if (!selectedBranchId || !branches.some((branch) => branch.id === selectedBranchId)) {
      setSelectedBranchId(branches[0].id);
    }
  }, [branches, selectedBranchId]);

  const { data: accounts } = useBankAccounts(user?.id || "", {
    branchId: selectedBranchId || undefined,
    allowedBranchIds,
    activeOnly: false,
  });

  const [selectedCurrency, setSelectedCurrency] = React.useState<Currency>("DOP");

  const availableCurrencies = React.useMemo(
    () => Array.from(new Set(accounts.map((account) => account.currency))).sort(),
    [accounts],
  );

  React.useEffect(() => {
    if (availableCurrencies.length && !availableCurrencies.includes(selectedCurrency)) {
      setSelectedCurrency(availableCurrencies[0]);
    }
  }, [availableCurrencies, selectedCurrency]);

  // Cash-box movements that are neither income nor expense (transfers,
  // withdrawals, deposits): they change the cash on hand without touching the
  // day's result.
  const pettyCashAccountIds = React.useMemo(
    () =>
      accounts
        .filter((account) => account.account_type === "petty_cash")
        .map((account) => account.id)
        .sort(),
    [accounts],
  );

  const { data: cashMovements = EMPTY_CASH_MOVEMENTS } = useQuery({
    queryKey: ["dailyCloseCashMovements", pettyCashAccountIds, selectedDate],
    queryFn: async (): Promise<DailyCloseCashMovementInput[]> => {
      const { data, error } = await getSupabaseBrowserClient()
        .from("bank_transactions")
        .select("id, bank_account_id, type, amount, description, date")
        .in("bank_account_id", pettyCashAccountIds)
        .in("type", ["transfer_in", "transfer_out", "deposit", "withdrawal"])
        .is("linked_income_id", null)
        .is("linked_expense_id", null)
        .gte("date", shiftDateKey(selectedDate, -1))
        .lt("date", shiftDateKey(selectedDate, 2));
      if (error) throw error;
      return data ?? [];
    },
    enabled: !!selectedDate && pettyCashAccountIds.length > 0,
  });

  const report = useDailyCloseReport({
    incomes,
    expenses,
    accounts,
    selectedDate,
    selectedBranchId,
    currency: selectedCurrency,
    cashMovements,
  });

  const branchLabel = React.useMemo(() => {
    return (
      branches.find((branch) => branch.id === selectedBranchId)?.name ||
      "Sin sucursal"
    );
  }, [branches, selectedBranchId]);

  const dateLabel = React.useMemo(() => {
    if (!selectedDate) return "Sin fecha";

    return formatDateOnly(selectedDate, "d 'de' MMM yyyy", es) ?? "Sin fecha";
  }, [selectedDate]);

  const { print, PrintContainer } = usePrintDailyClose();
  const printPayload = React.useMemo(
    () => ({
      title: "Cuadre del día",
      description:
        "Consolidado del dinero recibido por transferencia, recibido en efectivo y gastado durante el día seleccionado.",
      dateLabel,
      branchLabel,
      currency: report.currency,
      summary: report.summary,
      cashIncomeRows: report.cashIncomeRows,
      transferIncomeRows: report.transferIncomeRows,
      expenseRows: report.expenseRows,
      movementRows: report.movementRows,
    }),
    [branchLabel, dateLabel, report],
  );

  const isLoading = isBranchesLoading || isIncomesLoading || isExpensesLoading;
  const isError = isBranchesError || isIncomesError || isExpensesError;
  // Settle-once flag: matches the payables page so both sibling surfaces share
  // one coherent entrance vocabulary (motion-polish R3/R4). Flips true the first
  // time loading completes and never resets, so the entrance plays once per mount.
  const [isLoaded, setIsLoaded] = React.useState(false);
  React.useEffect(() => {
    if (!isLoading) setIsLoaded(true);
  }, [isLoading]);
  const settleClass = isLoaded
    ? "motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-2 motion-safe:duration-200"
    : "";
  // First truthy error in the spec's listed hook order (branches → incomes → expenses).
  const firstError = branchesError ?? incomesError ?? expensesError;
  const retryAll = () => {
    refetchBranches();
    refetchIncomes();
    refetchExpenses();
  };

  return (
    <div className="dashboard-grid w-full">
      <DashboardPageHeader
        eyebrow="Reportes"
        title="Cuadre del día"
        description="Consolidado por sucursal del dinero recibido y gastado en el día seleccionado."
        stats={[
          { label: "Transferencia", value: formatMoney(report.currency, report.summary.transferIncome), tone: "positive" },
          { label: "Efectivo", value: formatMoney(report.currency, report.summary.cashIncome), tone: "warning" },
          { label: "Gastos", value: formatMoney(report.currency, report.summary.expenses), tone: "warning" },
          { label: "Neto", value: formatMoney(report.currency, report.summary.net), tone: report.summary.net >= 0 ? "positive" : "warning" },
        ]}
        actions={
          <Button variant="outline" className="rounded-2xl" onClick={() => print()} disabled={!selectedBranchId}>
            <Printer className="mr-2 h-4 w-4" />
            Imprimir
          </Button>
        }
      />

      <Card className="overflow-hidden rounded-2xl border-border/70">
        <CardContent
          className={`grid gap-4 p-5 ${
            availableCurrencies.length > 1
              ? "md:grid-cols-[1fr_1fr_auto_auto]"
              : "md:grid-cols-[1fr_1fr_auto]"
          }`}
        >
          <div className="space-y-2">
            <label className="text-sm font-medium">Fecha</label>
            <input
              type="date"
              value={getDateInputValue(selectedDate)}
              onChange={(event) => setSelectedDate(event.target.value)}
              className="h-11 w-full rounded-2xl border border-input bg-background px-3"
            />
          </div>
          <div className="space-y-2">
            <label className="text-sm font-medium">Sucursal</label>
            <Select value={selectedBranchId} onValueChange={setSelectedBranchId}>
              <SelectTrigger className="h-11 w-full rounded-2xl border-border/70 bg-background data-[size=default]:h-11">
                <SelectValue placeholder="Selecciona sucursal" />
              </SelectTrigger>
              <SelectContent>
                {branches.map((branch) => (
                  <SelectItem key={branch.id} value={branch.id}>
                    {branch.name} ({branch.code})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {availableCurrencies.length > 1 ? (
            <div className="space-y-2">
              <label className="text-sm font-medium">Moneda</label>
              <Select
                value={selectedCurrency}
                onValueChange={(value) => setSelectedCurrency(value as Currency)}
              >
                <SelectTrigger className="h-11 w-full rounded-2xl border-border/70 bg-background data-[size=default]:h-11">
                  <SelectValue placeholder="Moneda" />
                </SelectTrigger>
                <SelectContent>
                  {availableCurrencies.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          ) : null}
          <div className="flex items-end">
            <Button variant="outline" className="h-11 rounded-2xl" onClick={() => setSelectedDate(getTodayDateKey())}>
              <RefreshCcw className="mr-2 h-4 w-4" />
              Hoy
            </Button>
          </div>
        </CardContent>
      </Card>

      {!isLoading && !isError && !branches.length ? (
        <Card>
          <CardContent className="py-10">
            <EmptyState
              icon={Building2}
              title="Sin sucursales"
              description="No hay sucursales disponibles para generar el cuadre del día."
            />
          </CardContent>
        </Card>
      ) : null}

      {isError ? (
        <ErrorState
          title="Algo salió mal"
          description={mapError(firstError)}
          onRetry={retryAll}
        />
      ) : (
      <Card className={`overflow-hidden rounded-2xl border-border/70 ${settleClass}`}>
        <CardHeader>
          <CardTitle>Movimientos del día</CardTitle>
          <CardDescription>
            Solo incluye ingresos y gastos de la sucursal y la fecha seleccionadas.
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Hora</TableHead>
                <TableHead>Tipo</TableHead>
                <TableHead>Descripción</TableHead>
                <TableHead>Cuenta / origen</TableHead>
                <TableHead className="text-right">Monto</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading ? (
                <TableSkeleton rows={8} columns={5} />
              ) : report.movementRows.length ? (
                report.movementRows.map((movement) => (
                  <TableRow key={movement.id}>
                    <TableCell>
                      {format(movement.date, "hh:mm a", { locale: es })}
                    </TableCell>
                    <TableCell>
                      <span
                        className={`inline-flex rounded-full border px-2 py-1 text-xs font-medium ${movementPillClass(
                          movement,
                        )}`}
                      >
                        {movementTypeLabel(movement)}
                      </span>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {movement.description}
                    </TableCell>
                    <TableCell>{accountLabel(movement)}</TableCell>
                    <TableCell
                      className={`text-right font-semibold ${
                        movement.kind === "expense" ? "text-red-700" : "text-emerald-700"
                      }`}
                    >
                      {formatMoney(report.currency, movement.amount)}
                    </TableCell>
                  </TableRow>
                ))
              ) : (
                <TableRow>
                  <TableCell colSpan={5}>
                    <EmptyState
                      icon={Inbox}
                      title="Sin movimientos"
                      description="No hay ingresos ni gastos para la fecha y sucursal seleccionadas."
                    />
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
      )}

      {!isError ? (
        <Card className={`overflow-hidden rounded-2xl border-border/70 ${settleClass}`}>
          <CardHeader>
            <CardTitle>Efectivo en caja</CardTitle>
            <CardDescription>
              Efectivo recibido, menos gastos en efectivo, más o menos los
              movimientos de caja chica que no son ingresos ni gastos.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4 overflow-x-auto">
            <div className="grid gap-3 sm:grid-cols-4">
              {(
                [
                  ["Efectivo recibido", report.summary.cashIncome],
                  ["Gastos en efectivo", -report.summary.cashExpenses],
                  ["Movimientos de caja", report.summary.cashMovementsNet],
                  ["Efectivo esperado", report.summary.expectedCash],
                ] as const
              ).map(([label, value]) => (
                <div key={label} className="rounded-2xl border border-border/60 p-3">
                  <p className="text-xs text-muted-foreground">{label}</p>
                  <p className="mt-1 text-sm font-semibold">
                    {formatMoney(report.currency, value)}
                  </p>
                </div>
              ))}
            </div>
            {report.cashMovementRows.length ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Hora</TableHead>
                    <TableHead>Tipo</TableHead>
                    <TableHead>Descripción</TableHead>
                    <TableHead>Cuenta</TableHead>
                    <TableHead className="text-right">Monto</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {report.cashMovementRows.map((movement) => (
                    <TableRow key={movement.id}>
                      <TableCell>
                        {format(movement.date, "hh:mm a", { locale: es })}
                      </TableCell>
                      <TableCell>{cashMovementTypeLabel[movement.type]}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {movement.description}
                      </TableCell>
                      <TableCell>{movement.bankAccountName ?? "Caja"}</TableCell>
                      <TableCell
                        className={`text-right font-semibold ${
                          movement.amount < 0 ? "text-red-700" : "text-emerald-700"
                        }`}
                      >
                        {formatMoney(report.currency, movement.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : null}
          </CardContent>
        </Card>
      ) : null}

      <PrintContainer {...printPayload} />
    </div>
  );
}
