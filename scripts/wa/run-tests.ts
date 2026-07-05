/**
 * Unit tests for the WhatsApp bot's pure logic. No DB, no network.
 * Run: npx tsx scripts/wa/run-tests.ts
 */
import { normalizeBankName, sameBank } from "../../src/lib/wa/banks";
import { classifyReceipt, matchOwnAccounts } from "../../src/lib/wa/classify";
import { buildSummary, formatDate, formatMoney, isAffirmative } from "../../src/lib/wa/messages";
import { binaryToHex, hammingDistance } from "../../src/lib/wa/phash";
import { extractionSchema, patchSchema, type Extraction, type OwnAccount } from "../../src/lib/wa/types";

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
  const okValue = JSON.stringify(actual) === JSON.stringify(expected);
  if (!okValue) {
    failures++;
    console.error(`✗ ${name}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
  } else {
    console.log(`✓ ${name}`);
  }
}

// --- banks -------------------------------------------------------------------
check("POPULAR → Banco Popular", normalizeBankName("POPULAR"), "Banco Popular");
check("Banco Popular Dominicano → Banco Popular", normalizeBankName("Banco Popular Dominicano"), "Banco Popular");
check("BPD → Banco Popular", normalizeBankName("BPD"), "Banco Popular");
check("BHD León → Banco BHD", normalizeBankName("BHD León"), "Banco BHD");
check("Banreservas variants", normalizeBankName("BANCO DE RESERVAS"), "Banreservas");
check("unknown bank → null", normalizeBankName("Banco Ficticio XYZ"), null);
check("sameBank Popular/BPD", sameBank("Popular", "BPD"), true);
check("sameBank Popular/BHD", sameBank("Popular", "BHD"), false);

// --- classification fixtures --------------------------------------------------
const accounts: OwnAccount[] = [
  { id: "acc-popular", bankName: "Banco Popular", accountDigits: "78401236789", currency: "DOP", branchIds: ["b1"] },
  { id: "acc-bhd", bankName: "Banco BHD", accountDigits: "9004321", currency: "DOP", branchIds: ["b1"] },
  { id: "acc-usd", bankName: "Banco Popular", accountDigits: "555999", currency: "USD", branchIds: [] },
];

const base: Extraction = {
  is_bank_receipt: true,
  is_legible: true,
  amount: 14500,
  currency: "DOP",
  date: "2026-07-03",
  tax: null,
  issuing_bank: "Banco Popular",
  origin_bank: "Banco Popular",
  origin_last_digits: "6789",
  destination_bank: null,
  destination_last_digits: null,
  destination_name_or_phone: "Juan Perez",
  concept: "pago suplidor",
  reference_number: "123456",
  direction_confidence: "medium",
  notes: null,
};

check("matchOwnAccounts by suffix", matchOwnAccounts(accounts, "POPULAR", "6789").map((a) => a.id), ["acc-popular"]);
check("matchOwnAccounts no digits → none", matchOwnAccounts(accounts, "POPULAR", null), []);

check("own origin, external dest → expense", classifyReceipt(base, accounts), {
  kind: "expense",
  accountId: "acc-popular",
});

check(
  "external origin, own dest → income",
  classifyReceipt(
    { ...base, origin_bank: "Scotiabank", origin_last_digits: "1111", destination_bank: "BHD", destination_last_digits: "4321" },
    accounts,
  ),
  { kind: "income", accountId: "acc-bhd" },
);

check(
  "both own + high → transfer",
  classifyReceipt(
    { ...base, destination_bank: "BHD", destination_last_digits: "4321", direction_confidence: "high" },
    accounts,
  ),
  { kind: "transfer", accountId: "acc-popular", destAccountId: "acc-bhd" },
);

check(
  "both own + medium → unclassified (never guess transfer direction)",
  classifyReceipt({ ...base, destination_bank: "BHD", destination_last_digits: "4321" }, accounts),
  { kind: "unclassified", reason: "transfer_direction_uncertain" },
);

check(
  "low direction confidence → unclassified",
  classifyReceipt({ ...base, direction_confidence: "low" }, accounts),
  { kind: "unclassified", reason: "direction_uncertain" },
);

check(
  "phone destination, no own match → unclassified",
  classifyReceipt(
    { ...base, origin_bank: "Scotiabank", origin_last_digits: "1111", destination_name_or_phone: "+18095551234" },
    accounts,
  ),
  { kind: "unclassified", reason: "no_account_match" },
);

check(
  "currency mismatch → unclassified",
  classifyReceipt({ ...base, currency: "USD" }, accounts),
  { kind: "unclassified", reason: "currency_mismatch" },
);

check(
  "ambiguous suffix → unclassified",
  classifyReceipt(
    { ...base, origin_last_digits: "9" },
    [...accounts, { id: "acc-popular-2", bankName: "Banco Popular", accountDigits: "119", currency: "DOP", branchIds: [] }],
  ),
  // "9" is shorter than the 2-digit minimum → no match at all
  { kind: "unclassified", reason: "no_account_match" },
);

check(
  "ambiguous 4-digit suffix on two accounts → unclassified",
  classifyReceipt(
    { ...base, origin_last_digits: "6789" },
    [...accounts, { id: "acc-popular-2", bankName: "Banco Popular", accountDigits: "556789", currency: "DOP", branchIds: [] }],
  ),
  { kind: "unclassified", reason: "ambiguous_account_suffix" },
);

// --- phash --------------------------------------------------------------------
const bits = "1010".repeat(16);
check("binaryToHex", binaryToHex(bits), "aaaaaaaaaaaaaaaa");
check("hamming identical", hammingDistance("aaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaa"), 0);
check("hamming one nibble a→b (1 bit)", hammingDistance("aaaaaaaaaaaaaaab", "aaaaaaaaaaaaaaaa"), 1);
check("hamming a vs 5 per nibble", hammingDistance("aaaaaaaaaaaaaaaa", "5555555555555555"), 64);

// --- extraction schema ---------------------------------------------------------
check(
  "schema strips masked digits",
  extractionSchema.parse({ ...base, origin_last_digits: "****6789" }).origin_last_digits,
  "6789",
);
check("schema rejects negative amount", extractionSchema.safeParse({ ...base, amount: -5 }).success, false);
check("schema rejects bad date", extractionSchema.safeParse({ ...base, date: "03/07/2026" }).success, false);
check(
  "patch schema per-operation confidence",
  patchSchema.safeParse({ operations: [{ field: "amount", new_value: 14500, confidence: "high" }] }).success,
  true,
);
check(
  "patch schema rejects unknown field",
  patchSchema.safeParse({ operations: [{ field: "hack", new_value: 1, confidence: "high" }] }).success,
  false,
);

// --- messages -------------------------------------------------------------------
check("formatMoney DOP", formatMoney(14500, "DOP"), "RD$14,500.00");
check("formatMoney USD", formatMoney(1450.5, "USD"), "US$1,450.50");
check("formatDate", formatDate("2026-07-03"), "03/07/2026");
check("isAffirmative sí", isAffirmative(" Sí "), true);
check("isAffirmative ok", isAffirmative("OK"), true);
check("isAffirmative free text", isAffirmative("el monto es 500"), false);

const summary = buildSummary({
  kind: "expense",
  amount: 14500,
  currency: "DOP",
  originLabel: "Popular ••6789",
  destLabel: "BHD ••4321",
  date: "2026-07-03",
  concept: "pago suplidor",
  reference: "123456",
  movementFriendlyId: "EXP-000123",
  dupeWarning: null,
});
check(
  "summary body",
  summary.body,
  "✅ Registrado: gasto de RD$14,500.00 — Popular ••6789 → BHD ••4321 — 03/07/2026 — «pago suplidor» (REF 123456) [EXP-000123]",
);

if (failures > 0) {
  console.error(`\n${failures} test(s) failed`);
  process.exit(1);
}
console.log("\nAll tests passed");
