import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { assertAccountsInBranch, assertBranchAccess } from "@/lib/auth/branch-scope";
import { can } from "@/lib/auth/can";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { isUuid } from "@/lib/auth/session-user";
import { toolResult, type McpContext, type ToolResult } from "@/lib/mcp/context";
import { dateOnlyToISOString, getTodayDateKey } from "@/utils/dates";

const CONFIRMATION_TTL_SECONDS = 10 * 60;

type Args = Record<string, unknown>;
type Details = Record<string, unknown>;

interface WriteOperation<Shape extends z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: Shape;
  /** Checks the request and describes its effect. Runs on preview and again on commit. */
  prepare: (context: McpContext, args: z.infer<z.ZodObject<Shape>>) => Promise<Details>;
  execute: (context: McpContext, args: z.infer<z.ZodObject<Shape>>) => Promise<Details>;
}

const dateKey = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Usa el formato YYYY-MM-DD");
const amount = z.number().positive().describe("Monto en la moneda de la cuenta");
const fee = z.number().min(0).optional();
const description = z.string().trim().min(1).optional();

// jsonb does not keep key order, so compare with the keys sorted.
const canonical = (args: Args) => {
  const plain = JSON.parse(JSON.stringify(args)) as Args;
  return JSON.stringify(Object.keys(plain).sort().map((key) => [key, plain[key]]));
};

function pastOrToday(date: string, label: string) {
  if (date > getTodayDateKey()) throw new Error(`La fecha ${label} no puede estar en el futuro.`);
  return dateOnlyToISOString(date);
}

async function findRow<Row>(context: McpContext, table: string, columns: string, id: string, missing: string) {
  const { data, error } = await context.supabase.from(table).select(columns).eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) throw new Error(missing);
  return data as Row;
}

async function getBranch(context: McpContext, branchId: string) {
  await assertBranchAccess(context.session, context.supabase, branchId);
  return findRow<{ id: string; name: string }>(
    context, "branches", "id, name", branchId, "La sucursal seleccionada no existe.",
  );
}

const getTypeName = async (context: McpContext, kind: "income" | "expense", id: string) =>
  (
    await findRow<{ name: string }>(
      context, `${kind}_types`, "name", id, `El tipo de ${kind === "income" ? "ingreso" : "gasto"} seleccionado no existe.`,
    )
  ).name;

interface Account {
  id: string;
  account_name: string;
  currency: string;
  current_balance: number;
  is_active: boolean;
  branch_id: string | null;
}

async function getAccount(context: McpContext, accountId: string) {
  const account = await findRow<Account>(
    context,
    "bank_accounts",
    "id, account_name, currency, current_balance, is_active, branch_id",
    accountId,
    "La cuenta financiera seleccionada no existe.",
  );
  if (!account.is_active) throw new Error(`La cuenta ${account.account_name} no está activa.`);
  return account;
}

async function assertAccountSupportsBranch(context: McpContext, account: Account, branchId: string) {
  if (account.branch_id === branchId) return;

  const { data, error } = await context.supabase
    .from("bank_account_branches")
    .select("branch_id")
    .eq("bank_account_id", account.id)
    .eq("branch_id", branchId);
  if (error) throw new Error(error.message);
  if ((data ?? []).length === 0) {
    throw new Error("La cuenta financiera no pertenece a la sucursal seleccionada.");
  }
}

/** How the account balance moves; `change` is negative for money going out. */
function balanceEffect(account: Account, change: number) {
  const before = Number(account.current_balance);
  if (before + change < 0) throw new Error(`Fondos insuficientes en la cuenta ${account.account_name}.`);
  return {
    account: account.account_name,
    currency: account.currency,
    balance_before: before,
    balance_after: before + change,
  };
}

async function friendlyId(context: McpContext, table: string, id: string | null) {
  if (!id) return null;
  const { data } = await context.supabase.from(table).select("friendly_id").eq("id", id).maybeSingle();
  return (data as { friendly_id: string } | null)?.friendly_id ?? null;
}

interface Debt {
  id: string;
  friendly_id: string;
  branch_id: string | null;
  name: string;
  amount: number;
  paid_amount: number;
}

async function getDebt(context: McpContext, table: "receivables" | "payables", id: string, accountId: string) {
  const debt = await findRow<Debt>(
    context,
    table,
    "id, friendly_id, branch_id, name, amount, paid_amount",
    id,
    table === "receivables" ? "La cuenta por cobrar no existe." : "La cuenta por pagar no existe.",
  );
  await assertBranchAccess(context.session, context.supabase, debt.branch_id);
  if (debt.branch_id) {
    await assertAccountsInBranch(context.session, context.supabase, debt.branch_id, [accountId]);
  }
  return debt;
}

function debtEffect(debt: Debt, payment: number) {
  const pending = Number(debt.amount) - Number(debt.paid_amount);
  if (payment > pending) throw new Error(`El monto excede el saldo pendiente (${pending}).`);
  return { id: debt.friendly_id, name: debt.name, pending_before: pending, pending_after: pending - payment };
}

function operation<Shape extends z.ZodRawShape>(definition: WriteOperation<Shape>) {
  return definition;
}

const recordIncome = operation({
  name: "record_income",
  title: "Registrar ingreso",
  description: "Registra un ingreso en una sucursal. Con cuenta financiera el saldo sube; sin cuenta queda como efectivo.",
  input: {
    branch_id: z.string().min(1).describe("Id de la sucursal (ver list_branches)"),
    income_type_id: z.string().uuid().describe("Id del tipo de ingreso (ver list_catalogs)"),
    amount,
    date: dateKey.describe("Fecha del ingreso (YYYY-MM-DD)"),
    description,
    bank_account_id: z.string().uuid().optional().describe("Cuenta que recibe el dinero (ver list_bank_accounts)"),
  },
  prepare: async (context, args) => {
    const branch = await getBranch(context, args.branch_id);
    const type = await getTypeName(context, "income", args.income_type_id);
    pastOrToday(args.date, "del ingreso");
    await assertAccountsInBranch(context.session, context.supabase, branch.id, [args.bank_account_id]);
    const account = args.bank_account_id ? await getAccount(context, args.bank_account_id) : null;

    return {
      action: "Registrar ingreso",
      branch: branch.name,
      income_type: type,
      amount: args.amount,
      date: args.date,
      description: args.description ?? null,
      account: account ? balanceEffect(account, args.amount) : "Efectivo, sin cuenta financiera",
    };
  },
  execute: async (context, args) => {
    const { data, error } = await context.supabase.rpc("create_income", {
      p_branch_id: args.branch_id,
      p_income_type_id: args.income_type_id,
      p_amount: args.amount,
      p_description: args.description ?? null,
      p_date: dateOnlyToISOString(args.date),
      p_bank_account_id: args.bank_account_id ?? null,
      p_created_by: context.userId,
    });
    if (error) throw new Error(`Error al registrar el ingreso: ${error.message}`);
    return { income_id: data, friendly_id: await friendlyId(context, "incomes", data) };
  },
});

const recordExpense = operation({
  name: "record_expense",
  title: "Registrar gasto",
  description:
    "Registra un gasto en una sucursal. Con cuenta financiera el saldo baja; las comisiones (LBTR, impuesto de transferencia) se registran como gastos aparte.",
  input: {
    branch_id: z.string().min(1).describe("Id de la sucursal (ver list_branches)"),
    expense_type_id: z.string().uuid().describe("Id del tipo de gasto (ver list_catalogs)"),
    amount,
    date: dateKey.describe("Fecha del gasto (YYYY-MM-DD)"),
    description,
    bank_account_id: z.string().uuid().optional().describe("Cuenta de donde sale el dinero (ver list_bank_accounts)"),
    lbtr_fee: fee.describe("Comisión LBTR, solo con cuenta financiera"),
    transfer_tax: fee.describe("Impuesto de transferencia, solo con cuenta financiera"),
  },
  prepare: async (context, args) => {
    const branch = await getBranch(context, args.branch_id);
    const type = await getTypeName(context, "expense", args.expense_type_id);
    pastOrToday(args.date, "del gasto");

    const fees = (args.lbtr_fee ?? 0) + (args.transfer_tax ?? 0);
    if (fees > 0 && !args.bank_account_id) {
      throw new Error("Las comisiones solo aplican a gastos pagados desde una cuenta financiera.");
    }

    const account = args.bank_account_id ? await getAccount(context, args.bank_account_id) : null;
    if (account) await assertAccountSupportsBranch(context, account, branch.id);

    return {
      action: "Registrar gasto",
      branch: branch.name,
      expense_type: type,
      amount: args.amount,
      lbtr_fee: args.lbtr_fee ?? 0,
      transfer_tax: args.transfer_tax ?? 0,
      date: args.date,
      description: args.description ?? null,
      account: account ? balanceEffect(account, -(args.amount + fees)) : "Efectivo, sin cuenta financiera",
    };
  },
  execute: async (context, args) => {
    const { data, error } = await context.supabase.rpc("create_expense", {
      p_branch_id: args.branch_id,
      p_expense_type_id: args.expense_type_id,
      p_amount: args.amount,
      p_description: args.description ?? null,
      p_date: dateOnlyToISOString(args.date),
      p_bank_account_id: args.bank_account_id ?? null,
      p_created_by: context.userId,
      p_lbtr_fee: args.lbtr_fee ?? 0,
      p_transfer_tax: args.transfer_tax ?? 0,
    });
    if (error) throw new Error(`Error al registrar el gasto: ${error.message}`);
    return { expense_id: data, friendly_id: await friendlyId(context, "expenses", data) };
  },
});

const transferFunds = operation({
  name: "transfer_funds",
  title: "Transferir entre cuentas",
  description:
    "Mueve dinero entre dos cuentas financieras de la misma moneda. Solo para administradores. Las comisiones salen de la cuenta origen.",
  input: {
    source_account_id: z.string().uuid().describe("Cuenta origen (ver list_bank_accounts)"),
    dest_account_id: z.string().uuid().describe("Cuenta destino (ver list_bank_accounts)"),
    amount,
    date: dateKey.optional().describe("Fecha de la transferencia; por defecto, ahora"),
    description,
    lbtr_fee: fee.describe("Comisión LBTR"),
    transfer_tax: fee.describe("Impuesto de transferencia"),
  },
  prepare: async (context, args) => {
    if (!can(context.session.user.role, PERMISSIONS.settingsManage)) {
      throw new Error("Solo un administrador puede transferir entre cuentas.");
    }
    if (args.source_account_id === args.dest_account_id) {
      throw new Error("La cuenta origen y la cuenta destino deben ser distintas.");
    }
    if (args.date) pastOrToday(args.date, "de la transferencia");

    const [source, dest] = await Promise.all([
      getAccount(context, args.source_account_id),
      getAccount(context, args.dest_account_id),
    ]);
    if (source.currency !== dest.currency) {
      throw new Error(`Las cuentas deben tener la misma moneda (${source.currency} y ${dest.currency}).`);
    }

    const fees = (args.lbtr_fee ?? 0) + (args.transfer_tax ?? 0);
    return {
      action: "Transferir entre cuentas",
      amount: args.amount,
      lbtr_fee: args.lbtr_fee ?? 0,
      transfer_tax: args.transfer_tax ?? 0,
      date: args.date ?? "ahora",
      description: args.description ?? null,
      source: balanceEffect(source, -(args.amount + fees)),
      destination: balanceEffect(dest, args.amount),
    };
  },
  execute: async (context, args) => {
    const { error } = await context.supabase.rpc("transfer_funds", {
      p_source_account_id: args.source_account_id,
      p_dest_account_id: args.dest_account_id,
      p_amount: args.amount,
      p_description: args.description ?? null,
      p_created_by: context.userId,
      p_lbtr_fee: args.lbtr_fee ?? 0,
      p_transfer_tax: args.transfer_tax ?? 0,
      ...(args.date ? { p_date: dateOnlyToISOString(args.date) } : {}),
    });
    if (error) throw new Error(`Error al transferir fondos: ${error.message}`);
    return {};
  },
});

const createReceivable = operation({
  name: "create_receivable",
  title: "Crear cuenta por cobrar",
  description: "Crea una cuenta por cobrar pendiente a nombre de un cliente. No mueve dinero.",
  input: {
    client_id: z.string().min(1).describe("Id del cliente (ver search_clients)"),
    name: z.string().trim().min(1).describe("Concepto de la cuenta por cobrar"),
    amount,
    due_date: dateKey.describe("Fecha de vencimiento (YYYY-MM-DD)"),
    branch_id: z.string().min(1).optional().describe("Id de la sucursal (ver list_branches)"),
    description,
  },
  prepare: async (context, args) => {
    await assertBranchAccess(context.session, context.supabase, args.branch_id);
    const branch = args.branch_id ? await getBranch(context, args.branch_id) : null;
    const client = await findRow<{ name: string }>(
      context, "clients", "name", args.client_id, "El cliente seleccionado no existe.",
    );

    return {
      action: "Crear cuenta por cobrar",
      client: client.name,
      name: args.name,
      amount: args.amount,
      due_date: args.due_date,
      branch: branch?.name ?? null,
      description: args.description ?? null,
    };
  },
  execute: async (context, args) => {
    const { data, error } = await context.supabase
      .from("receivables")
      .insert({
        branch_id: args.branch_id ?? null,
        client_id: args.client_id,
        name: args.name,
        amount: args.amount,
        paid_amount: 0,
        due_date: dateOnlyToISOString(args.due_date),
        description: args.description ?? null,
        status: "pendiente",
        created_by: context.userId,
      })
      .select("id, friendly_id")
      .single();
    if (error) throw new Error(`Error al crear la cuenta por cobrar: ${error.message}`);
    return { receivable_id: data.id, friendly_id: data.friendly_id };
  },
});

const createPayable = operation({
  name: "create_payable",
  title: "Crear cuenta por pagar",
  description: "Crea una cuenta por pagar pendiente. No mueve dinero.",
  input: {
    name: z.string().trim().min(1).describe("Concepto o acreedor de la cuenta por pagar"),
    amount,
    due_date: dateKey.describe("Fecha de vencimiento (YYYY-MM-DD)"),
    branch_id: z.string().min(1).optional().describe("Id de la sucursal (ver list_branches)"),
    description,
  },
  prepare: async (context, args) => {
    await assertBranchAccess(context.session, context.supabase, args.branch_id);
    const branch = args.branch_id ? await getBranch(context, args.branch_id) : null;

    return {
      action: "Crear cuenta por pagar",
      name: args.name,
      amount: args.amount,
      due_date: args.due_date,
      branch: branch?.name ?? null,
      description: args.description ?? null,
    };
  },
  execute: async (context, args) => {
    const { data, error } = await context.supabase
      .from("payables")
      .insert({
        branch_id: args.branch_id ?? null,
        name: args.name,
        amount: args.amount,
        paid_amount: 0,
        due_date: dateOnlyToISOString(args.due_date),
        description: args.description ?? null,
        status: "pendiente",
        created_by: context.userId,
      })
      .select("id, friendly_id")
      .single();
    if (error) throw new Error(`Error al crear la cuenta por pagar: ${error.message}`);
    return { payable_id: data.id, friendly_id: data.friendly_id };
  },
});

const payReceivable = operation({
  name: "pay_receivable",
  title: "Registrar cobro",
  description:
    "Registra un cobro, total o parcial, de una cuenta por cobrar: entra dinero a la cuenta financiera y baja el saldo pendiente.",
  input: {
    receivable_id: z.string().uuid().describe("Id de la cuenta por cobrar (ver list_receivables)"),
    amount,
    bank_account_id: z.string().uuid().describe("Cuenta que recibe el dinero (ver list_bank_accounts)"),
    date: dateKey.describe("Fecha del cobro (YYYY-MM-DD)"),
    income_type_id: z.string().uuid().optional().describe("Tipo de ingreso del cobro (ver list_catalogs)"),
  },
  prepare: async (context, args) => {
    const receivable = await getDebt(context, "receivables", args.receivable_id, args.bank_account_id);
    const account = await getAccount(context, args.bank_account_id);
    pastOrToday(args.date, "del cobro");

    return {
      action: "Registrar cobro",
      receivable: debtEffect(receivable, args.amount),
      amount: args.amount,
      date: args.date,
      income_type: args.income_type_id ? await getTypeName(context, "income", args.income_type_id) : null,
      account: balanceEffect(account, args.amount),
    };
  },
  execute: async (context, args) => {
    const { error } = await context.supabase.rpc("pay_receivable", {
      p_receivable_id: args.receivable_id,
      p_amount: args.amount,
      p_income_type_id: args.income_type_id ?? null,
      p_bank_account_id: args.bank_account_id,
      p_date: dateOnlyToISOString(args.date),
      p_created_by: context.userId,
    });
    if (error) throw new Error(`Error al registrar el cobro: ${error.message}`);
    return {};
  },
});

const payPayable = operation({
  name: "pay_payable",
  title: "Registrar pago",
  description:
    "Registra un pago, total o parcial, de una cuenta por pagar: sale dinero de la cuenta financiera como gasto y baja el saldo pendiente.",
  input: {
    payable_id: z.string().uuid().describe("Id de la cuenta por pagar (ver list_payables)"),
    amount,
    expense_type_id: z.string().uuid().describe("Tipo de gasto del pago (ver list_catalogs)"),
    bank_account_id: z.string().uuid().describe("Cuenta de donde sale el dinero (ver list_bank_accounts)"),
    date: dateKey.describe("Fecha del pago (YYYY-MM-DD)"),
  },
  prepare: async (context, args) => {
    const payable = await getDebt(context, "payables", args.payable_id, args.bank_account_id);
    const account = await getAccount(context, args.bank_account_id);
    pastOrToday(args.date, "del pago");

    return {
      action: "Registrar pago",
      payable: debtEffect(payable, args.amount),
      amount: args.amount,
      date: args.date,
      expense_type: await getTypeName(context, "expense", args.expense_type_id),
      account: balanceEffect(account, -args.amount),
    };
  },
  execute: async (context, args) => {
    const { error } = await context.supabase.rpc("pay_payable", {
      p_payable_id: args.payable_id,
      p_amount: args.amount,
      p_expense_type_id: args.expense_type_id,
      p_bank_account_id: args.bank_account_id,
      p_date: dateOnlyToISOString(args.date),
      p_created_by: context.userId,
    });
    if (error) throw new Error(`Error al registrar el pago: ${error.message}`);
    return {};
  },
});

async function createConfirmation(context: McpContext, tool: string, args: Args) {
  const expiresAt = new Date(Date.now() + CONFIRMATION_TTL_SECONDS * 1000).toISOString();
  const { data, error } = await context.supabase
    .from("mcp_confirmations")
    .insert({ user_id: context.userId, tool, args, expires_at: expiresAt })
    .select("id")
    .single();
  if (error) throw new Error(`Error al preparar la confirmación: ${error.message}`);
  return { confirmation_token: data.id as string, expires_at: expiresAt };
}

/** Checks that the token belongs to this exact request, without spending it. */
async function checkConfirmation(context: McpContext, tool: string, token: string, args: Args) {
  const { data, error } = isUuid(token)
    ? await context.supabase
        .from("mcp_confirmations")
        .select("args, expires_at, used_at")
        .eq("id", token)
        .eq("user_id", context.userId)
        .eq("tool", tool)
        .maybeSingle()
    : { data: null, error: null };

  if (error) throw new Error(`Error al validar la confirmación: ${error.message}`);
  if (!data) throw new Error("confirmation_invalid: el token no corresponde a un preview de este tool.");
  if (data.used_at) throw new Error("confirmation_used: este preview ya fue registrado. No lo repitas.");
  if (data.expires_at < new Date().toISOString()) {
    throw new Error("preview_stale: el preview expiró. Vuelve a llamar al preview y confirma con el usuario.");
  }
  if (canonical(data.args as Args) !== canonical(args)) {
    throw new Error("preview_mismatch: los argumentos no son idénticos a los del preview.");
  }
}

/** Spends the token. Only one commit can win, so a retry never records twice. */
async function claimConfirmation(context: McpContext, token: string) {
  const { data, error } = await context.supabase
    .from("mcp_confirmations")
    .update({ used_at: new Date().toISOString() })
    .eq("id", token)
    .is("used_at", null)
    .select("id")
    .maybeSingle();

  if (error) throw new Error(`Error al validar la confirmación: ${error.message}`);
  if (!data) throw new Error("confirmation_used: este preview ya fue registrado. No lo repitas.");
}

function registerOperation<Shape extends z.ZodRawShape>(
  server: McpServer,
  context: McpContext,
  op: WriteOperation<Shape>,
) {
  type OperationArgs = z.infer<z.ZodObject<Shape>>;
  const schema = z.object(op.input);
  // The SDK cannot infer handler arguments from a generic shape, so the
  // handlers take the raw input and parse it with the operation's schema.
  const register = server.registerTool.bind(server) as unknown as (
    name: string,
    config: object,
    handler: (input: unknown) => Promise<ToolResult>,
  ) => void;

  register(
    `preview_${op.name}`,
    {
      title: `${op.title} (vista previa)`,
      description: `${op.description} Este tool NO registra nada: valida y devuelve lo que se registraría y un confirmation_token. Muéstrale el resultado al usuario y espera su confirmación antes de llamar a commit_${op.name}.`,
      inputSchema: op.input,
      annotations: { readOnlyHint: true },
    },
    (input: unknown) =>
      toolResult(async () => {
        const args = schema.parse(input) as OperationArgs;
        const preview = await op.prepare(context, args);
        return { preview, ...(await createConfirmation(context, op.name, args as Args)) };
      }),
  );

  register(
    `commit_${op.name}`,
    {
      title: op.title,
      description: `Registra en Innvox lo que mostró preview_${op.name}. Llámalo solo después de que el usuario confirme, con el confirmation_token y exactamente los mismos argumentos del preview. El token vence a los 10 minutos y sirve una sola vez.`,
      inputSchema: { ...op.input, confirmation_token: z.string().describe("Token devuelto por el preview") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    (input: unknown) =>
      toolResult(async () => {
        const { confirmation_token: token, ...rest } = input as Args & { confirmation_token: string };
        const args = schema.parse(rest) as OperationArgs;

        await checkConfirmation(context, op.name, token, args as Args);
        await op.prepare(context, args);
        await claimConfirmation(context, token);

        try {
          return { recorded: true, ...(await op.execute(context, args)) };
        } catch (error) {
          const message = error instanceof Error ? error.message : "Error inesperado";
          await context.supabase.from("mcp_confirmations").update({ error: message }).eq("id", token);
          throw error;
        }
      }),
  );
}

export function registerWriteTools(server: McpServer, context: McpContext) {
  registerOperation(server, context, recordIncome);
  registerOperation(server, context, recordExpense);
  registerOperation(server, context, transferFunds);
  registerOperation(server, context, createReceivable);
  registerOperation(server, context, createPayable);
  registerOperation(server, context, payReceivable);
  registerOperation(server, context, payPayable);
}
