import type { SupabaseClient } from "@supabase/supabase-js";

import { can } from "@/lib/auth/can";
import { PERMISSIONS, type Permission } from "@/lib/auth/permissions";

// Matches PostgREST's own row limit per request.
export const DATA_PAGE_SIZE = 1000;

type Row = Record<string, unknown>;

interface LoadContext {
  supabase: SupabaseClient;
  role: unknown;
  params: URLSearchParams;
  from: number;
  to: number;
}

export interface DataResource {
  /** Omitted when every signed-in user may read it. */
  permission?: Permission;
  load: (context: LoadContext) => Promise<{ rows: Row[]; total: number }>;
}

interface TableOptions {
  select?: string;
  orderBy?: string[];
  ascending?: boolean;
  /** Unique column that keeps pages from overlapping when the order ties. */
  key?: string;
  /** Query param -> column it must equal. The param becomes mandatory. */
  match?: Record<string, string>;
  /** Column filtered by the optional `start` / `end` params. */
  dateColumn?: string;
}

function table(name: string, options: TableOptions = {}): DataResource["load"] {
  const { select = "*", orderBy = [], ascending = false, key = "id", match = {}, dateColumn } = options;

  return async ({ supabase, params, from, to }) => {
    let query = supabase.from(name).select(select, { count: "exact" });

    for (const [param, column] of Object.entries(match)) {
      const value = params.get(param);
      if (!value) throw new Error(`Missing param: ${param}`);
      query = query.eq(column, value);
    }

    const start = params.get("start");
    const end = params.get("end");
    if (dateColumn && start) query = query.gte(dateColumn, start);
    if (dateColumn && end) query = query.lte(dateColumn, end);

    for (const column of orderBy) query = query.order(column, { ascending });
    const { data, error, count } = await query.order(key, { ascending }).range(from, to);
    if (error) throw error;

    return { rows: (data ?? []) as unknown as Row[], total: count ?? 0 };
  };
}

// PostgREST rejects very long URLs (Bad Request) when `id=in.(...)` lists
// hundreds of UUIDs. Chunk lookups to keep each request under safe limits.
const IN_LOOKUP_CHUNK = 100;

async function lookupByIds(supabase: SupabaseClient, name: string, select: string, values: unknown[]) {
  const ids = Array.from(new Set(values.filter((value): value is string => !!value)));
  const chunks = Array.from({ length: Math.ceil(ids.length / IN_LOOKUP_CHUNK) }, (_, index) =>
    ids.slice(index * IN_LOOKUP_CHUNK, (index + 1) * IN_LOOKUP_CHUNK),
  );

  const results = await Promise.all(
    chunks.map((chunk) => supabase.from(name).select(select).in("id", chunk)),
  );

  const byId = new Map<unknown, Row>();
  for (const { data, error } of results) {
    if (error) throw error;
    for (const row of (data ?? []) as unknown as Row[]) byId.set(row.id, row);
  }
  return byId;
}

async function withBranchIds(supabase: SupabaseClient, rows: Row[], junction: string, ownerColumn: string) {
  const { data, error } = await supabase.from(junction).select(`${ownerColumn}, branch_id`);
  if (error) throw error;

  const branchIds = new Map<unknown, unknown[]>();
  for (const row of (data ?? []) as unknown as Row[]) {
    branchIds.set(row[ownerColumn], [...(branchIds.get(row[ownerColumn]) ?? []), row.branch_id]);
  }
  return rows.map((row) => ({ ...row, branch_ids: branchIds.get(row.id) ?? [] }));
}

function bankAccounts(options?: TableOptions): DataResource["load"] {
  const load = table("bank_accounts", { ascending: true, ...options });
  return async (context) => {
    const { rows, total } = await load(context);
    return { rows: await withBranchIds(context.supabase, rows, "bank_account_branches", "bank_account_id"), total };
  };
}

export const DATA_RESOURCES = {
  incomes: { load: table("incomes", { orderBy: ["date"], dateColumn: "date" }) },
  expenses: { load: table("expenses", { orderBy: ["date"] }) },
  receivables: { load: table("receivables", { orderBy: ["due_date"] }) },
  payables: { load: table("payables", { orderBy: ["due_date"] }) },
  "receivable-payments": {
    load: table("receivable_payments", {
      select: "id, amount, date, bank_account_id",
      orderBy: ["date"],
      match: { receivable: "receivable_id" },
    }),
  },
  "payable-payments": {
    load: table("payable_payments", {
      select: "id, amount, date, bank_account_id",
      orderBy: ["date"],
      match: { payable: "payable_id" },
    }),
  },
  "income-types": { load: table("income_types", { ascending: true }) },
  "expense-types": { load: table("expense_types", { ascending: true }) },
  "link-payments": { load: table("link_payments", { orderBy: ["created_at"] }) },
  "cuadre-syncs": { load: table("cuadre_syncs", { orderBy: ["synced_at"] }) },
  branches: { load: table("branches", { ascending: true }) },
  configs: { load: table("configs", { ascending: true, key: "key" }) },
  clients: { load: table("clients", { ascending: true }) },
  client: { load: table("clients", { match: { id: "id" } }) },
  "loyalty-clients": {
    permission: PERMISSIONS.loyaltyAccess,
    load: table("clients", { orderBy: ["name"], ascending: true }),
  },
  "token-events": {
    permission: PERMISSIONS.loyaltyAccess,
    load: table("token_events", { orderBy: ["created_at"], match: { client: "client_id" } }),
  },
  "operating-costs": {
    permission: PERMISSIONS.treasuryView,
    load: table("operating_costs", { orderBy: ["created_at"] }),
  },
  "bank-accounts": { load: bankAccounts() },
  "bank-account": {
    permission: PERMISSIONS.treasuryView,
    load: bankAccounts({ match: { id: "id" } }),
  },

  invoices: {
    load: async (context) => {
      const { rows, total } = await table("invoices", {
        select: "*, clients(name), users:users!invoices_user_id_fkey(name)",
        orderBy: ["created_at"],
      })(context);
      return {
        rows: rows.map(({ clients, users, ...rest }) => ({
          ...rest,
          client_name: (clients as { name: string } | null)?.name ?? "",
          user_name: (users as { name: string } | null)?.name ?? "",
        })),
        total,
      };
    },
  },

  "operating-cost-alerts": {
    load: async (context) => {
      const { rows, total } = await table("operating_cost_alerts", {
        orderBy: ["due_date"],
        ascending: true,
      })(context);
      const costs = await lookupByIds(
        context.supabase,
        "operating_costs",
        "id, name, expense_type_id, allows_custom_amount, currency",
        rows.map((row) => row.operating_cost_id),
      );
      return {
        rows: rows.map((row) => {
          const cost = costs.get(row.operating_cost_id);
          return {
            ...row,
            operating_cost_name: cost?.name ?? null,
            expense_type_id: cost?.expense_type_id ?? null,
            allows_custom_amount: cost?.allows_custom_amount ?? false,
            currency: cost?.currency ?? "DOP",
          };
        }),
        total,
      };
    },
  },

  "bank-transactions": {
    permission: PERMISSIONS.treasuryView,
    load: async (context) => {
      const { rows, total } = await table("bank_transactions", {
        orderBy: ["date", "created_at"],
        match: { account: "bank_account_id" },
        dateColumn: "date",
      })(context);
      const { supabase } = context;
      const [incomes, expenses, accounts] = await Promise.all([
        lookupByIds(supabase, "incomes", "id, friendly_id, branch_id", rows.map((row) => row.linked_income_id)),
        lookupByIds(supabase, "expenses", "id, friendly_id, branch_id", rows.map((row) => row.linked_expense_id)),
        lookupByIds(supabase, "bank_accounts", "id, account_name, account_number", rows.map((row) => row.related_account_id)),
      ]);
      return {
        rows: rows.map((row) => {
          const income = incomes.get(row.linked_income_id);
          const expense = expenses.get(row.linked_expense_id);
          const account = accounts.get(row.related_account_id);
          return {
            ...row,
            linked_branch_id: (row.linked_income_id ? income : expense)?.branch_id ?? null,
            linked_income_friendly_id: income?.friendly_id ?? null,
            linked_expense_friendly_id: expense?.friendly_id ?? null,
            related_account_name: account?.account_name ?? null,
            related_account_number_last4: account?.account_number
              ? String(account.account_number).replace(/\s+/g, "").slice(-4)
              : null,
          };
        }),
        total,
      };
    },
  },

  // Petty-cash movements with no income or expense behind them, for the daily
  // close. Limited to petty cash so it does not need treasury.view.
  "cash-movements": {
    load: async ({ supabase, params, from, to }) => {
      const start = params.get("start");
      const end = params.get("end");
      if (!start || !end) throw new Error("Missing param: start / end");

      const { data: accounts, error: accountsError } = await supabase
        .from("bank_accounts")
        .select("id")
        .eq("account_type", "petty_cash");
      if (accountsError) throw accountsError;

      const accountIds = (accounts ?? []).map((account) => account.id);
      if (accountIds.length === 0) return { rows: [], total: 0 };

      const { data, error, count } = await supabase
        .from("bank_transactions")
        .select("id, bank_account_id, type, amount, description, date", { count: "exact" })
        .in("bank_account_id", accountIds)
        .in("type", ["transfer_in", "transfer_out", "deposit", "withdrawal"])
        .is("linked_income_id", null)
        .is("linked_expense_id", null)
        .gte("date", start)
        .lt("date", end)
        .order("date", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
      if (error) throw error;

      return { rows: (data ?? []) as Row[], total: count ?? 0 };
    },
  },

  // Everyone needs names to show who recorded something; emails, roles and
  // branches are only for whoever manages users.
  users: {
    load: async (context) => {
      const isManager = can(context.role, PERMISSIONS.usersManage);
      const { rows, total } = await table("users", {
        select: isManager ? "*" : "id, friendly_id, name",
        ascending: true,
      })(context);
      return {
        rows: isManager ? await withBranchIds(context.supabase, rows, "user_branches", "user_id") : rows,
        total,
      };
    },
  },
} satisfies Record<string, DataResource>;

export type DataResourceName = keyof typeof DATA_RESOURCES;

export function isDataResource(value: string): value is DataResourceName {
  return Object.hasOwn(DATA_RESOURCES, value);
}
