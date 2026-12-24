import * as React from "react";

import type { BankAccount, Currency, PaymentMethod } from "@/types/bank-account.types";
import type { Expense } from "@/types/expense.types";
import type { Income } from "@/types/income.types";
import {
  extractDateOnlyKey,
  getTimestampDateKey,
  parseDate,
  parseDateOnly,
} from "@/utils/dates";

export type DailyCloseIncomeMethod = Extract<PaymentMethod, "cash" | "bank">;

export type DailyCloseSummary = {
  cashIncome: number;
  transferIncome: number;
  expenses: number;
  net: number;
  /** Expenses paid in cash (subset of `expenses`). */
  cashExpenses: number;
  /** Net of cash-box movements that are neither income nor expense. */
  cashMovementsNet: number;
  /** cashIncome - cashExpenses + cashMovementsNet. */
  expectedCash: number;
};

/** A petty-cash bank movement that is not linked to an income or an expense. */
export type DailyCloseCashMovementInput = {
  id: string;
  bank_account_id: string;
  type: string;
  amount: number;
  description: string | null;
  date: string;
};

export type DailyCloseCashMovementRow = {
  id: string;
  type: "transfer_in" | "transfer_out" | "deposit" | "withdrawal";
  /** Signed: positive adds cash to the box, negative takes it out. */
  amount: number;
  description: string;
  date: Date;
  bankAccountName: string | null;
};

export type DailyCloseIncomeRow = {
  id: string;
  kind: "income";
  method: DailyCloseIncomeMethod;
  amount: number;
  description: string;
  date: Date;
  branchId: string;
  bankAccountName: string | null;
};

export type DailyCloseExpenseRow = {
  id: string;
  kind: "expense";
  amount: number;
  description: string;
  date: Date;
  branchId: string;
  paymentMethod: PaymentMethod;
  bankAccountName: string | null;
};

export type DailyCloseMovementRow = DailyCloseIncomeRow | DailyCloseExpenseRow;

function getDateKey(value: string | Date | null | undefined) {
  return extractDateOnlyKey(value);
}

function sortRows(a: DailyCloseMovementRow, b: DailyCloseMovementRow) {
  return b.date.getTime() - a.date.getTime() || b.id.localeCompare(a.id);
}

function resolveAccountName(
  accountId: string | null | undefined,
  accountMap: Map<string, BankAccount>,
) {
  if (!accountId) return null;
  return accountMap.get(accountId)?.account_name ?? null;
}

const MIDNIGHT_UTC_PATTERN = /T00:00:00(\.0+)?(Z|\+00:00)$/;

// Movements written with a business date are stored at midnight UTC; the rest
// carry the real instant and belong to the business-time-zone day.
function getMovementDateKey(value: string) {
  return MIDNIGHT_UTC_PATTERN.test(value)
    ? extractDateOnlyKey(value)
    : getTimestampDateKey(value);
}

function resolveCurrency(
  accountId: string | null | undefined,
  accountMap: Map<string, BankAccount>,
): Currency {
  if (!accountId) return "DOP";
  return accountMap.get(accountId)?.currency ?? "DOP";
}

const EMPTY_SUMMARY: DailyCloseSummary = {
  cashIncome: 0,
  transferIncome: 0,
  expenses: 0,
  net: 0,
  cashExpenses: 0,
  cashMovementsNet: 0,
  expectedCash: 0,
};

export function useDailyCloseReport(params: {
  incomes: Income[];
  expenses: Expense[];
  accounts: BankAccount[];
  selectedDate: string;
  selectedBranchId: string;
  currency: Currency;
  cashMovements: DailyCloseCashMovementInput[];
}) {
  const {
    incomes,
    expenses,
    accounts,
    selectedDate,
    selectedBranchId,
    currency,
    cashMovements,
  } = params;

  return React.useMemo(() => {
    const accountMap = new Map(accounts.map((account) => [account.id, account]));

    if (!selectedDate || !selectedBranchId) {
      return {
        currency,
        summary: EMPTY_SUMMARY,
        cashIncomeRows: [] as DailyCloseIncomeRow[],
        transferIncomeRows: [] as DailyCloseIncomeRow[],
        expenseRows: [] as DailyCloseExpenseRow[],
        movementRows: [] as DailyCloseMovementRow[],
        cashMovementRows: [] as DailyCloseCashMovementRow[],
      };
    }

    const cashIncomeRows: DailyCloseIncomeRow[] = [];
    const transferIncomeRows: DailyCloseIncomeRow[] = [];
    const expenseRows: DailyCloseExpenseRow[] = [];

    incomes.forEach((income) => {
      if (income.branch_id !== selectedBranchId) return;
      if (getDateKey(income.date) !== selectedDate) return;
      if (resolveCurrency(income.bank_account_id, accountMap) !== currency) return;

      const parsedDate = parseDate(income.created_at) ?? parseDateOnly(income.date);
      if (!parsedDate) return;

      const row: DailyCloseIncomeRow = {
        id: income.id,
        kind: "income",
        method: income.payment_method,
        amount: Number(income.amount || 0),
        description: income.description?.trim() || "Sin descripción",
        date: parsedDate,
        branchId: income.branch_id,
        bankAccountName: resolveAccountName(income.bank_account_id, accountMap),
      };

      if (income.payment_method === "cash") {
        cashIncomeRows.push(row);
      } else {
        transferIncomeRows.push(row);
      }
    });

    expenses.forEach((expense) => {
      if (expense.branch_id !== selectedBranchId) return;
      if (getDateKey(expense.date) !== selectedDate) return;
      if (resolveCurrency(expense.bank_account_id, accountMap) !== currency) return;

      const parsedDate = parseDate(expense.created_at) ?? parseDateOnly(expense.date);
      if (!parsedDate) return;

      expenseRows.push({
        id: expense.id,
        kind: "expense",
        amount: Number(expense.amount || 0),
        description: expense.description?.trim() || "Sin descripción",
        date: parsedDate,
        branchId: expense.branch_id,
        paymentMethod: expense.payment_method,
        bankAccountName: resolveAccountName(expense.bank_account_id, accountMap),
      });
    });

    cashIncomeRows.sort(sortRows);
    transferIncomeRows.sort(sortRows);
    expenseRows.sort(sortRows);

    const cashMovementRows: DailyCloseCashMovementRow[] = [];

    cashMovements.forEach((movement) => {
      const account = accountMap.get(movement.bank_account_id);
      if (!account || account.account_type !== "petty_cash") return;
      if (account.currency !== currency) return;
      if (getMovementDateKey(movement.date) !== selectedDate) return;

      const parsedDate = parseDate(movement.date);
      if (!parsedDate) return;

      const magnitude = Math.abs(Number(movement.amount || 0));
      let signed: number;
      if (movement.type === "transfer_in" || movement.type === "deposit") {
        signed = magnitude;
      } else if (movement.type === "transfer_out" || movement.type === "withdrawal") {
        signed = -magnitude;
      } else {
        return;
      }

      cashMovementRows.push({
        id: movement.id,
        type: movement.type,
        amount: signed,
        description: movement.description?.trim() || "Sin descripción",
        date: parsedDate,
        bankAccountName: account.account_name,
      });
    });

    cashMovementRows.sort(
      (a, b) => b.date.getTime() - a.date.getTime() || b.id.localeCompare(a.id),
    );

    const summary: DailyCloseSummary = {
      ...EMPTY_SUMMARY,
      cashIncome: cashIncomeRows.reduce((sum, row) => sum + row.amount, 0),
      transferIncome: transferIncomeRows.reduce((sum, row) => sum + row.amount, 0),
      expenses: expenseRows.reduce((sum, row) => sum + row.amount, 0),
      cashExpenses: expenseRows
        .filter((row) => row.paymentMethod === "cash")
        .reduce((sum, row) => sum + row.amount, 0),
      cashMovementsNet: cashMovementRows.reduce((sum, row) => sum + row.amount, 0),
    };

    summary.net = summary.cashIncome + summary.transferIncome - summary.expenses;
    summary.expectedCash =
      summary.cashIncome - summary.cashExpenses + summary.cashMovementsNet;

    const movementRows = [
      ...cashIncomeRows,
      ...transferIncomeRows,
      ...expenseRows,
    ].sort(sortRows);

    return {
      currency,
      summary,
      cashIncomeRows,
      transferIncomeRows,
      expenseRows,
      movementRows,
      cashMovementRows,
    };
  }, [
    accounts,
    cashMovements,
    currency,
    expenses,
    incomes,
    selectedBranchId,
    selectedDate,
  ]);
}
