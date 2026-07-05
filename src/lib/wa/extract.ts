import Anthropic from "@anthropic-ai/sdk";

import { getWaEnv } from "./env";
import { extractionSchema, patchSchema, type Extraction, type Patch } from "./types";

/**
 * Vision extraction of Dominican bank receipts via forced, strict tool use.
 * The model is pinned via WA_ANTHROPIC_MODEL (claude-sonnet-5 — this generation
 * has no date-suffixed snapshot; the ID is exact, not a floating alias). It is
 * a dedicated var so the bot's model is independent of ANTHROPIC_MODEL, which
 * the expense-receipts feature also reads.
 */

let client: Anthropic | null = null;

function getClient(): Anthropic {
  if (!client) {
    client = new Anthropic({ apiKey: getWaEnv().anthropicApiKey });
  }
  return client;
}

const REPORT_RECEIPT_TOOL: Anthropic.Tool = {
  name: "report_receipt",
  description:
    "Report the structured data extracted from a Dominican bank transfer/payment receipt screenshot. " +
    "If the image is not a bank receipt or is unreadable, set the gate fields accordingly and leave data fields null.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: [
      "is_bank_receipt", "is_legible", "amount", "currency", "date", "tax",
      "issuing_bank", "origin_bank", "origin_last_digits",
      "destination_bank", "destination_last_digits", "destination_name_or_phone",
      "concept", "reference_number", "direction_confidence", "notes",
    ],
    properties: {
      is_bank_receipt: {
        type: "boolean",
        description: "True only if the image is a bank transaction receipt/confirmation (Banco Popular, BHD, Banreservas, etc.).",
      },
      is_legible: {
        type: "boolean",
        description: "True if the amount and at least one account are readable.",
      },
      amount: {
        type: ["number", "null"],
        description:
          "Transaction amount as a decimal number. Dominican receipts use the 1,450.00 format (comma = thousands, dot = decimals). Never guess.",
      },
      // Nullable enum must use anyOf under strict tool use — Anthropic rejects
      // enum combined with a ["string","null"] union type.
      currency: { anyOf: [{ type: "string", enum: ["DOP", "USD"] }, { type: "null" }] },
      date: {
        type: ["string", "null"],
        description: "Transaction date in ISO 8601 (YYYY-MM-DD). Dominican receipts use DD/MM/YYYY unless labeled otherwise.",
      },
      tax: {
        type: ["number", "null"],
        description: "Tax or fee shown on the receipt (0.15% impuesto, ITBIS, comision LBTR), null if not shown.",
      },
      issuing_bank: { type: ["string", "null"], description: "Bank that produced the receipt, as printed." },
      origin_bank: { type: ["string", "null"] },
      origin_last_digits: {
        type: ["string", "null"],
        description: "Visible trailing digits of the origin account, digits only (e.g. '6789' from '****6789').",
      },
      destination_bank: { type: ["string", "null"] },
      destination_last_digits: { type: ["string", "null"] },
      destination_name_or_phone: {
        type: ["string", "null"],
        description: "Beneficiary name or phone number when no destination account number is visible.",
      },
      concept: { type: ["string", "null"] },
      reference_number: { type: ["string", "null"], description: "Reference / confirmation / transaction number if shown." },
      direction_confidence: {
        type: "string",
        enum: ["high", "medium", "low"],
        description:
          "Confidence that origin/destination are NOT swapped. Independent of identifying the accounts: a receipt can show " +
          "both accounts clearly and still be ambiguous about which side sends the money. 'high' only when the receipt labels " +
          "the sides explicitly (Cuenta origen/destino, Desde/Hacia, Beneficiario).",
      },
      notes: {
        type: ["string", "null"],
        description: "Anything anomalous: cropped edges, two receipts in one image, edited-looking text.",
      },
    },
  },
};

const EXTRACTION_INSTRUCTIONS =
  "Extract the transaction data from this Dominican bank receipt screenshot using the report_receipt tool. " +
  "Amounts use the 1,450.00 convention (comma thousands, dot decimals). Dates are DD/MM/YYYY unless labeled otherwise; " +
  "output them as YYYY-MM-DD. Report account digits exactly as visible; do not infer hidden digits. " +
  "If any field is not visible, use null — never guess.";

export class TransientExtractionError extends Error {}

type ImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function toMediaType(contentType: string): ImageMediaType {
  const base = contentType.split(";")[0].trim().toLowerCase();
  if (base === "image/png" || base === "image/gif" || base === "image/webp") return base;
  return "image/jpeg";
}

function toolInputFromResponse(response: Anthropic.Message, toolName: string): unknown {
  for (const block of response.content) {
    if (block.type === "tool_use" && block.name === toolName) return block.input;
  }
  throw new Error(`[wa] model response missing forced tool call ${toolName}`);
}

function isTransient(error: unknown): boolean {
  if (error instanceof Anthropic.APIConnectionError) return true;
  if (error instanceof Anthropic.APIError) {
    const status = error.status ?? 0;
    return status === 429 || status === 408 || status >= 500;
  }
  return false;
}

/**
 * Runs the vision extraction. Throws TransientExtractionError on 429/5xx/
 * network failures (after SDK retries) so the pipeline can mark the receipt
 * extraction_failed_transient and ask the partner to resend later.
 */
export async function extractReceipt(image: Buffer, contentType: string): Promise<Extraction> {
  const env = getWaEnv();
  let response: Anthropic.Message;
  try {
    response = await getClient().messages.create({
      model: env.anthropicModel,
      max_tokens: 2048,
      thinking: { type: "disabled" },
      tools: [REPORT_RECEIPT_TOOL],
      tool_choice: { type: "tool", name: "report_receipt" },
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: toMediaType(contentType), data: image.toString("base64") },
            },
            { type: "text", text: EXTRACTION_INSTRUCTIONS },
          ],
        },
      ],
    });
  } catch (error) {
    if (isTransient(error)) {
      throw new TransientExtractionError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }

  const parsed = extractionSchema.safeParse(toolInputFromResponse(response, "report_receipt"));
  if (!parsed.success) {
    throw new Error(`[wa] extraction failed business validation: ${parsed.error.message}`);
  }
  return parsed.data;
}

const APPLY_PATCH_TOOL: Anthropic.Tool = {
  name: "apply_patch",
  description:
    "Report the corrections a business partner requested over an existing accounting record. " +
    "Each operation carries its own confidence: 'high' only when the requested change is unambiguous.",
  strict: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["operations"],
    properties: {
      operations: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["field", "new_value", "confidence"],
          properties: {
            field: {
              type: "string",
              enum: [
                "amount", "date", "concept", "classification",
                "account_last_digits", "dest_account_last_digits",
                "income_or_expense_type", "delete_movement", "retry_registration",
              ],
              description:
                "delete_movement: the partner wants the record removed (new_value null). " +
                "retry_registration: the partner wants a failed registration retried as-is (new_value null). " +
                "classification: new_value is 'income' | 'expense' | 'transfer'.",
            },
            new_value: { type: ["string", "number", "null"] },
            confidence: { type: "string", enum: ["high", "low"] },
          },
        },
      },
    },
  },
};

/**
 * Interprets a free-text correction against the current record. Low-confidence
 * operations are NOT applied by the caller — the bot asks for confirmation.
 */
export async function interpretCorrection(currentRecord: Record<string, unknown>, message: string): Promise<Patch> {
  const env = getWaEnv();
  let response: Anthropic.Message;
  try {
    response = await getClient().messages.create({
      model: env.anthropicModel,
      max_tokens: 1024,
      thinking: { type: "disabled" },
      tools: [APPLY_PATCH_TOOL],
      tool_choice: { type: "tool", name: "apply_patch" },
      messages: [
        {
          role: "user",
          content:
            "Registro contable actual (JSON):\n" +
            JSON.stringify(currentRecord, null, 2) +
            "\n\nMensaje del socio corrigiendo el registro:\n" +
            JSON.stringify(message) +
            "\n\nReporta las operaciones de corrección con apply_patch. Montos en formato dominicano (14,500 = catorce mil quinientos). " +
            "Usa confidence 'low' si el mensaje es ambiguo o no estás seguro del valor exacto.",
        },
      ],
    });
  } catch (error) {
    if (isTransient(error)) {
      throw new TransientExtractionError(error instanceof Error ? error.message : String(error));
    }
    throw error;
  }

  const parsed = patchSchema.safeParse(toolInputFromResponse(response, "apply_patch"));
  if (!parsed.success) {
    throw new Error(`[wa] patch failed validation: ${parsed.error.message}`);
  }
  return parsed.data;
}
