import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { can } from "@/lib/auth/can";
import { DATA_RESOURCES, type DataResource, type DataResourceName } from "@/lib/data/resources";
import { branchFilter, toolResult, type McpContext } from "@/lib/mcp/context";

const READ_ONLY = { readOnlyHint: true };
const SUMMARY_PAGE_SIZE = 1000;
const SUMMARY_MAX_ROWS = 20000;

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usa el formato YYYY-MM-DD");
const paging = {
  limit: z.number().int().min(1).max(200).default(50).describe("Filas a devolver (máx. 200)"),
  offset: z.number().int().min(0).default(0).describe("Filas a saltar, para paginar"),
};
const branchId = z.string().min(1).optional().describe("Id de la sucursal (ver list_branches)");

// Movement dates are stored as UTC midnight of the business date.
const dayStart = (date: string) => `${date}T00:00:00.000Z`;
const dayEnd = (date: string) => `${date}T23:59:59.999Z`;
// created_at is a real instant: bound it by the business day (UTC-4, no DST).
const instantStart = (date: string) => `${date}T00:00:00.000-04:00`;
const instantEnd = (date: string) => `${date}T23:59:59.999-04:00`;

/** Reads a dashboard resource with the same permission and branch rules. */
async function readResource(
  context: McpContext,
  name: DataResourceName,
  params: Record<string, string | undefined>,
  page: { limit: number; offset: number },
) {
  const { permission, load }: DataResource = DATA_RESOURCES[name];
  if (permission && !can(context.session.user.role, permission)) {
    throw new Error("No tienes permiso para ver estos datos.");
  }

  const defined = Object.entries(params).filter((entry): entry is [string, string] => !!entry[1]);
  return load({
    supabase: context.supabase,
    role: context.session.user.role,
    branchIds: context.branchScope,
    params: new URLSearchParams(defined),
    from: page.offset,
    to: page.offset + page.limit - 1,
  });
}

interface MovementArgs {
  branch_id?: string;
  start?: string;
  end?: string;
  type_id?: string;
  search?: string;
  limit: number;
  offset: number;
}

async function listMovements(context: McpContext, kind: "income" | "expense", args: MovementArgs) {
  const table = kind === "income" ? "incomes" : "expenses";
  const typeColumn = `${kind}_type_id`;

  let query = context.supabase
    .from(table)
    .select(
      `id, friendly_id, branch_id, ${typeColumn}, amount, description, date, payment_method, bank_account_id, type:${kind}_types(name)`,
      { count: "exact" },
    );

  const branches = branchFilter(context, args.branch_id);
  if (branches) query = query.in("branch_id", branches);
  if (args.start) query = query.gte("date", dayStart(args.start));
  if (args.end) query = query.lte("date", dayEnd(args.end));
  if (args.type_id) query = query.eq(typeColumn, args.type_id);
  if (args.search) query = query.ilike("description", `%${args.search}%`);

  const { data, error, count } = await query
    .order("date", { ascending: false })
    .order("id", { ascending: false })
    .range(args.offset, args.offset + args.limit - 1);
  if (error) throw error;

  return { rows: data ?? [], total: count ?? 0 };
}

interface DebtArgs {
  branch_id?: string;
  status?: string;
  only_open?: boolean;
  limit: number;
  offset: number;
}

async function listDebts(context: McpContext, table: "receivables" | "payables", args: DebtArgs) {
  const columns = "id, friendly_id, branch_id, name, amount, paid_amount, due_date, description, status";
  let query = context.supabase
    .from(table)
    .select(table === "receivables" ? `${columns}, client_id, client:clients(name)` : columns, { count: "exact" });

  const branches = branchFilter(context, args.branch_id);
  if (branches) query = query.in("branch_id", branches);
  if (args.status) query = query.eq("status", args.status);
  if (args.only_open) query = query.neq("status", "pagado");

  const { data, error, count } = await query
    .order("due_date", { ascending: true })
    .order("id", { ascending: true })
    .range(args.offset, args.offset + args.limit - 1);
  if (error) throw error;

  const rows = ((data ?? []) as unknown as { amount: number; paid_amount: number }[]).map((row) => ({
    ...row,
    pending_amount: Number(row.amount) - Number(row.paid_amount),
  }));
  return { rows, total: count ?? 0 };
}

interface SummaryRow {
  amount: number;
  payment_method: string;
  type: { name: string } | null;
}

async function summarize(
  context: McpContext,
  kind: "income" | "expense",
  args: { start: string; end: string; branch_id?: string },
) {
  const branches = branchFilter(context, args.branch_id);
  const rows: SummaryRow[] = [];

  for (let from = 0; from < SUMMARY_MAX_ROWS; from += SUMMARY_PAGE_SIZE) {
    let query = context.supabase
      .from(kind === "income" ? "incomes" : "expenses")
      .select(`amount, payment_method, type:${kind}_types(name)`)
      .gte("date", dayStart(args.start))
      .lte("date", dayEnd(args.end));
    if (branches) query = query.in("branch_id", branches);

    const { data, error } = await query.order("id").range(from, from + SUMMARY_PAGE_SIZE - 1);
    if (error) throw error;

    rows.push(...((data ?? []) as unknown as SummaryRow[]));
    if ((data ?? []).length < SUMMARY_PAGE_SIZE) break;
  }

  const byType: Record<string, number> = {};
  const byPaymentMethod: Record<string, number> = {};
  let total = 0;
  for (const row of rows) {
    const amount = Number(row.amount);
    const type = row.type?.name ?? "Sin tipo";
    total += amount;
    byType[type] = (byType[type] ?? 0) + amount;
    byPaymentMethod[row.payment_method] = (byPaymentMethod[row.payment_method] ?? 0) + amount;
  }

  return { total, count: rows.length, by_type: byType, by_payment_method: byPaymentMethod };
}

export function registerReadTools(server: McpServer, context: McpContext) {
  const movementInput = {
    branch_id: branchId,
    start: dateKey.optional().describe("Desde esta fecha (YYYY-MM-DD), inclusive"),
    end: dateKey.optional().describe("Hasta esta fecha (YYYY-MM-DD), inclusive"),
    type_id: z.string().uuid().optional().describe("Id del tipo (ver list_catalogs)"),
    search: z.string().min(1).optional().describe("Texto a buscar en la descripción"),
    ...paging,
  };
  const debtInput = {
    branch_id: branchId,
    status: z.enum(["pendiente", "parcial", "pagado", "atrasado"]).optional(),
    only_open: z.boolean().optional().describe("Solo las que no están pagadas"),
    ...paging,
  };

  server.registerTool(
    "list_branches",
    {
      title: "Sucursales",
      description: "Lista las sucursales que el usuario puede ver. Sus ids se usan en los demás tools.",
      annotations: READ_ONLY,
    },
    () => toolResult(() => readResource(context, "branches", {}, { limit: 200, offset: 0 })),
  );

  server.registerTool(
    "list_catalogs",
    {
      title: "Tipos de ingreso y gasto",
      description: "Lista los tipos de ingreso y de gasto con sus ids, necesarios para filtrar o registrar movimientos.",
      annotations: READ_ONLY,
    },
    () =>
      toolResult(async () => {
        const page = { limit: 200, offset: 0 };
        const [incomeTypes, expenseTypes] = await Promise.all([
          readResource(context, "income-types", {}, page),
          readResource(context, "expense-types", {}, page),
        ]);
        return { income_types: incomeTypes.rows, expense_types: expenseTypes.rows };
      }),
  );

  server.registerTool(
    "list_bank_accounts",
    {
      title: "Cuentas financieras",
      description:
        "Lista las cuentas bancarias y cajas chicas con su saldo actual, moneda (DOP o USD) y sucursales. Nunca sumes saldos de monedas distintas.",
      annotations: READ_ONLY,
    },
    () => toolResult(() => readResource(context, "bank-accounts", {}, { limit: 200, offset: 0 })),
  );

  server.registerTool(
    "list_bank_transactions",
    {
      title: "Movimientos de una cuenta",
      description:
        "Lista los movimientos de una cuenta financiera (depósitos, retiros, transferencias, comisiones) con el saldo resultante, del más reciente al más antiguo.",
      inputSchema: {
        account_id: z.string().uuid().describe("Id de la cuenta (ver list_bank_accounts)"),
        start: dateKey.optional(),
        end: dateKey.optional(),
        ...paging,
      },
      annotations: READ_ONLY,
    },
    ({ account_id, start, end, limit, offset }) =>
      toolResult(() =>
        readResource(
          context,
          "bank-transactions",
          { account: account_id, start: start && dayStart(start), end: end && dayEnd(end) },
          { limit, offset },
        ),
      ),
  );

  server.registerTool(
    "list_incomes",
    {
      title: "Ingresos",
      description: "Lista ingresos, del más reciente al más antiguo, con filtros por sucursal, fechas, tipo y descripción.",
      inputSchema: movementInput,
      annotations: READ_ONLY,
    },
    (args) => toolResult(() => listMovements(context, "income", args)),
  );

  server.registerTool(
    "list_expenses",
    {
      title: "Gastos",
      description: "Lista gastos, del más reciente al más antiguo, con filtros por sucursal, fechas, tipo y descripción.",
      inputSchema: movementInput,
      annotations: READ_ONLY,
    },
    (args) => toolResult(() => listMovements(context, "expense", args)),
  );

  server.registerTool(
    "get_period_summary",
    {
      title: "Resumen de ingresos y gastos",
      description:
        "Totales de ingresos y gastos de un período, agrupados por tipo y por método de pago (cash / bank). Es un resumen de movimientos, no el cuadre del día del dashboard.",
      inputSchema: { start: dateKey, end: dateKey, branch_id: branchId },
      annotations: READ_ONLY,
    },
    (args) =>
      toolResult(async () => {
        const [incomes, expenses] = await Promise.all([
          summarize(context, "income", args),
          summarize(context, "expense", args),
        ]);
        return { start: args.start, end: args.end, incomes, expenses, net: incomes.total - expenses.total };
      }),
  );

  server.registerTool(
    "list_receivables",
    {
      title: "Cuentas por cobrar",
      description: "Lista cuentas por cobrar ordenadas por vencimiento, con el monto pendiente de cada una.",
      inputSchema: debtInput,
      annotations: READ_ONLY,
    },
    (args) => toolResult(() => listDebts(context, "receivables", args)),
  );

  server.registerTool(
    "list_payables",
    {
      title: "Cuentas por pagar",
      description: "Lista cuentas por pagar ordenadas por vencimiento, con el monto pendiente de cada una.",
      inputSchema: debtInput,
      annotations: READ_ONLY,
    },
    (args) => toolResult(() => listDebts(context, "payables", args)),
  );

  server.registerTool(
    "list_invoices",
    {
      title: "Facturas",
      description: "Lista facturas con su NCF, cliente y montos (exento, gravado, ITBIS), de la más reciente a la más antigua.",
      inputSchema: {
        start: dateKey.optional().describe("Emitidas desde esta fecha"),
        end: dateKey.optional().describe("Emitidas hasta esta fecha"),
        ...paging,
      },
      annotations: READ_ONLY,
    },
    ({ start, end, limit, offset }) =>
      toolResult(async () => {
        let query = context.supabase
          .from("invoices")
          .select(
            "id, invoice_type, ncf, client_id, description, amount, monto_exento, monto_gravado, itbis, created_at, client:clients(name)",
            { count: "exact" },
          );
        if (start) query = query.gte("created_at", instantStart(start));
        if (end) query = query.lte("created_at", instantEnd(end));

        const { data, error, count } = await query
          .order("created_at", { ascending: false })
          .order("id", { ascending: false })
          .range(offset, offset + limit - 1);
        if (error) throw error;
        return { rows: data ?? [], total: count ?? 0 };
      }),
  );

  server.registerTool(
    "search_clients",
    {
      title: "Buscar clientes",
      description: "Busca clientes por nombre o por su id (casillero).",
      inputSchema: {
        query: z.string().min(1).describe("Nombre o id del cliente"),
        limit: paging.limit,
      },
      annotations: READ_ONLY,
    },
    ({ query, limit }) =>
      toolResult(async () => {
        const term = query.replace(/[,()%]/g, " ").trim();
        const { data, error } = await context.supabase
          .from("clients")
          .select("id, name, email, phone")
          .or(`name.ilike.%${term}%,id.ilike.%${term}%`)
          .order("name")
          .limit(limit);
        if (error) throw error;
        return { rows: data ?? [] };
      }),
  );
}
