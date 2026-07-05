/**
 * Centralized environment access for the WhatsApp bot.
 *
 * Phone numbers use the Twilio WhatsApp format everywhere:
 * "whatsapp:+18095551234". WA_ALLOWED_NUMBERS is comma-separated;
 * WA_PARTNER_USERS is a JSON object mapping phone -> users.id (UUID).
 */

export interface WaEnv {
  anthropicApiKey: string;
  anthropicModel: string;
  twilioAccountSid: string;
  twilioAuthToken: string;
  twilioWaFrom: string;
  templateSummarySid: string | null;
  templateUnclassifiedSid: string | null;
  templateErrorSid: string | null;
  internalApiKey: string;
  allowedNumbers: string[];
  partnerUsers: Record<string, string>;
  defaultBranchId: string;
  storageBucket: string;
  phashThreshold: number;
  cronSecret: string | null;
  /** Fixed public base URL (https://…) used to validate Twilio signatures. */
  publicUrl: string | null;
}

const REQUIRED = [
  "ANTHROPIC_API_KEY",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_AUTH_TOKEN",
  "TWILIO_WA_FROM",
  "WA_INTERNAL_API_KEY",
  "WA_ALLOWED_NUMBERS",
  "WA_DEFAULT_BRANCH_ID",
] as const;

/** Returns the names of required env vars that are missing (for /health). */
export function missingWaEnv(): string[] {
  return REQUIRED.filter((name) => !process.env[name]);
}

export function getWaEnv(): WaEnv {
  const missing = missingWaEnv();
  if (missing.length > 0) {
    throw new Error(`[wa] Missing environment variables: ${missing.join(", ")}`);
  }

  let partnerUsers: Record<string, string> = {};
  if (process.env.WA_PARTNER_USERS) {
    try {
      partnerUsers = JSON.parse(process.env.WA_PARTNER_USERS) as Record<string, string>;
    } catch {
      throw new Error("[wa] WA_PARTNER_USERS is not valid JSON");
    }
  }

  return {
    anthropicApiKey: process.env.ANTHROPIC_API_KEY!,
    anthropicModel: process.env.WA_ANTHROPIC_MODEL ?? "claude-sonnet-5",
    twilioAccountSid: process.env.TWILIO_ACCOUNT_SID!,
    twilioAuthToken: process.env.TWILIO_AUTH_TOKEN!,
    twilioWaFrom: process.env.TWILIO_WA_FROM!,
    templateSummarySid: process.env.TWILIO_TEMPLATE_SUMMARY_SID || null,
    templateUnclassifiedSid: process.env.TWILIO_TEMPLATE_UNCLASSIFIED_SID || null,
    templateErrorSid: process.env.TWILIO_TEMPLATE_ERROR_SID || null,
    internalApiKey: process.env.WA_INTERNAL_API_KEY!,
    allowedNumbers: process.env.WA_ALLOWED_NUMBERS!.split(",").map((n) => n.trim()).filter(Boolean),
    partnerUsers,
    defaultBranchId: process.env.WA_DEFAULT_BRANCH_ID!,
    storageBucket: process.env.WA_STORAGE_BUCKET ?? "wa-receipts",
    phashThreshold: Number(process.env.WA_PHASH_THRESHOLD ?? 6),
    cronSecret: process.env.CRON_SECRET || null,
    publicUrl: process.env.WA_PUBLIC_URL?.replace(/\/$/, "") || null,
  };
}
