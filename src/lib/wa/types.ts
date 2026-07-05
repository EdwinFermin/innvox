import { z } from "zod";

/** Strips masking characters the model may echo from the receipt ("****6789"). */
const lastDigits = z.preprocess(
  (v) => (typeof v === "string" ? v.replace(/\D/g, "") : v),
  z.string().regex(/^\d{2,6}$/).nullable(),
);

/**
 * Business validation of the report_receipt tool output. The tool call is
 * already schema-guaranteed by strict tool use; this layer enforces the rules
 * strict mode cannot (positive amount, plausible date, digit-only suffixes).
 */
export const extractionSchema = z.object({
  is_bank_receipt: z.boolean(),
  is_legible: z.boolean(),
  amount: z.number().positive().nullable(),
  currency: z.enum(["DOP", "USD"]).nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  tax: z.number().nonnegative().nullable(),
  issuing_bank: z.string().nullable(),
  origin_bank: z.string().nullable(),
  origin_last_digits: lastDigits,
  destination_bank: z.string().nullable(),
  destination_last_digits: lastDigits,
  destination_name_or_phone: z.string().nullable(),
  concept: z.string().nullable(),
  reference_number: z.string().nullable(),
  direction_confidence: z.enum(["high", "medium", "low"]),
  notes: z.string().nullable(),
});

export type Extraction = z.infer<typeof extractionSchema>;

export const PATCH_FIELDS = [
  "amount",
  "date",
  "concept",
  "classification",
  "account_last_digits",
  "dest_account_last_digits",
  "income_or_expense_type",
  "delete_movement",
  "retry_registration",
] as const;

export const patchOperationSchema = z.object({
  field: z.enum(PATCH_FIELDS),
  new_value: z.union([z.string(), z.number(), z.null()]),
  confidence: z.enum(["high", "low"]),
});

export const patchSchema = z.object({
  operations: z.array(patchOperationSchema).min(1),
});

export type PatchOperation = z.infer<typeof patchOperationSchema>;
export type Patch = z.infer<typeof patchSchema>;

/** Own business account, normalized for matching. */
export interface OwnAccount {
  id: string;
  bankName: string;
  /** account_number with every non-digit stripped. */
  accountDigits: string;
  currency: "DOP" | "USD";
  branchIds: string[];
}

export type Classification =
  | {
      kind: "income" | "expense";
      accountId: string;
    }
  | {
      kind: "transfer";
      accountId: string;
      destAccountId: string;
    }
  | {
      kind: "unclassified";
      reason: string;
    };

export interface InboundPayload {
  MessageSid: string;
  From: string;
  Body?: string;
  NumMedia?: string;
  MediaUrl0?: string;
  MediaContentType0?: string;
  OriginalRepliedMessageSid?: string;
}
