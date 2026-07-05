import type { Extraction } from "./types";

/** Pure message builders — Spanish copy, deterministic, easy to unit test. */

export const KIND_LABEL: Record<"income" | "expense" | "transfer", string> = {
  income: "ingreso",
  expense: "gasto",
  transfer: "transferencia",
};

export function formatMoney(amount: number, currency: "DOP" | "USD" | null): string {
  const prefix = currency === "USD" ? "US$" : "RD$";
  return `${prefix}${new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount)}`;
}

/** ISO YYYY-MM-DD → DD/MM/YYYY (message display). */
export function formatDate(isoDate: string): string {
  const [y, m, d] = isoDate.split("-");
  return `${d}/${m}/${y}`;
}

export function sideLabel(
  bank: string | null,
  lastDigits: string | null,
  nameOrPhone: string | null = null,
): string {
  const bankPart = bank ? bank.replace(/^Banco\s+/i, "") : null;
  if (bankPart && lastDigits) return `${bankPart} ••${lastDigits}`;
  if (bankPart && nameOrPhone) return `${bankPart} (${nameOrPhone})`;
  if (bankPart) return bankPart;
  if (nameOrPhone) return nameOrPhone;
  return "¿?";
}

export interface SummaryInput {
  kind: "income" | "expense" | "transfer";
  amount: number;
  currency: "DOP" | "USD" | null;
  originLabel: string;
  destLabel: string;
  date: string; // ISO
  concept: string | null;
  reference: string | null;
  movementFriendlyId: string | null;
  dupeWarning: string | null;
}

export function buildSummary(input: SummaryInput): { body: string; templateVariables: Record<string, string> } {
  const tipo = KIND_LABEL[input.kind];
  const monto = formatMoney(input.amount, input.currency);
  const ruta = `${input.originLabel} → ${input.destLabel}`;
  const fecha = formatDate(input.date);
  const conceptoRef = [
    input.concept ? `«${input.concept}»` : null,
    input.reference ? `(REF ${input.reference})` : null,
    input.movementFriendlyId ? `[${input.movementFriendlyId}]` : null,
  ]
    .filter(Boolean)
    .join(" ");

  let body = `✅ Registrado: ${tipo} de ${monto} — ${ruta} — ${fecha}`;
  if (conceptoRef) body += ` — ${conceptoRef}`;
  if (input.dupeWarning) body += `\n${input.dupeWarning}`;

  return {
    body,
    templateVariables: {
      "1": tipo,
      "2": monto,
      "3": ruta,
      "4": fecha,
      "5": conceptoRef || "—",
    },
  };
}

const UNCLASSIFIED_REASON_LABEL: Record<string, string> = {
  no_account_match: "ninguna cuenta del negocio coincide con el comprobante",
  ambiguous_account_suffix: "más de una cuenta del negocio coincide con esos dígitos",
  transfer_direction_uncertain: "no está claro cuál cuenta envía y cuál recibe",
  direction_uncertain: "no está clara la dirección del dinero",
  currency_mismatch: "la moneda del comprobante no coincide con la de la cuenta",
  same_account_both_sides: "origen y destino parecen la misma cuenta",
  missing_minimums: "no se pudo leer el monto o la fecha",
};

export function buildUnclassifiedNotice(extraction: Extraction, reason: string): {
  body: string;
  templateVariables: Record<string, string>;
} {
  const monto = extraction.amount !== null ? formatMoney(extraction.amount, extraction.currency) : "monto ilegible";
  const fecha = extraction.date ? formatDate(extraction.date) : "fecha ilegible";
  const origen = sideLabel(extraction.origin_bank ?? extraction.issuing_bank, extraction.origin_last_digits);
  const destino = sideLabel(
    extraction.destination_bank,
    extraction.destination_last_digits,
    extraction.destination_name_or_phone,
  );
  const motivo = UNCLASSIFIED_REASON_LABEL[reason] ?? reason;

  const body =
    `🟡 Sin clasificar: ${monto} — ${origen} → ${destino} — ${fecha}.\n` +
    `Motivo: ${motivo}.\n` +
    `Responde a ESTE mensaje indicando si es ingreso, gasto o transferencia y la cuenta (ej: "gasto desde Popular 6789").`;

  return {
    body,
    templateVariables: { "1": monto, "2": `${origen} → ${destino}`, "3": fecha, "4": motivo, "5": "—" },
  };
}

export function buildErrorNotice(detail: string): { body: string; templateVariables: Record<string, string> } {
  const body = `⚠️ ${detail}`;
  return { body, templateVariables: { "1": detail, "2": "—", "3": "—", "4": "—", "5": "—" } };
}

export function buildDupeWarning(dupeDate: string | null): string {
  const cuando = dupeDate ? `el ${formatDate(dupeDate.slice(0, 10))}` : "hace poco";
  return `⚠️ Ojo: parece igual a una transacción registrada ${cuando}. Si es duplicado, responde "elimínalo" al resumen de una de las dos.`;
}

/** Deterministic affirmative check for the clarification flow — no model call. */
export function isAffirmative(text: string): boolean {
  const normalized = text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
  return ["si", "sí", "ok", "okay", "dale", "correcto", "confirmo", "de acuerdo", "aplicalo", "aplica"].includes(normalized);
}

export const HELP_MESSAGE =
  "🤖 Envíame la captura del comprobante bancario y lo registro automáticamente. " +
  "Para corregir un registro, responde (cita) su mensaje de resumen con el cambio, " +
  'por ejemplo: "el monto es 14,500" o "elimínalo".';
