import { sameBank } from "./banks";

import type { Classification, Extraction, OwnAccount } from "./types";

/**
 * Classification rules (fixed decision D4): match ONLY by bank + visible
 * last digits against own accounts. Never guess — any ambiguity lands in
 * 'unclassified' and the partners decide.
 */

/** Own accounts whose normalized bank matches and whose digits end with the visible suffix. */
export function matchOwnAccounts(
  accounts: OwnAccount[],
  bank: string | null,
  lastDigits: string | null,
): OwnAccount[] {
  if (!bank || !lastDigits || lastDigits.length < 2) return [];
  return accounts.filter(
    (account) => sameBank(account.bankName, bank) && account.accountDigits.endsWith(lastDigits),
  );
}

export function classifyReceipt(extraction: Extraction, accounts: OwnAccount[]): Classification {
  // Receipts are usually issued by the origin bank; when the origin bank is
  // not printed separately, the issuing bank identifies the origin side.
  const originBank = extraction.origin_bank ?? extraction.issuing_bank;
  const destBank = extraction.destination_bank;

  const originMatches = matchOwnAccounts(accounts, originBank, extraction.origin_last_digits);
  const destMatches = matchOwnAccounts(accounts, destBank, extraction.destination_last_digits);

  if (originMatches.length > 1 || destMatches.length > 1) {
    return { kind: "unclassified", reason: "ambiguous_account_suffix" };
  }

  const origin = originMatches[0] ?? null;
  const dest = destMatches[0] ?? null;

  if (!origin && !dest) {
    return { kind: "unclassified", reason: "no_account_match" };
  }

  // Currency on the receipt must agree with the matched account's currency.
  // (Conservative extension of "never guess" — DECISION PROPUESTA in the plan.)
  if (extraction.currency) {
    for (const account of [origin, dest]) {
      if (account && account.currency !== extraction.currency) {
        return { kind: "unclassified", reason: "currency_mismatch" };
      }
    }
  }

  if (origin && dest) {
    if (origin.id === dest.id) {
      return { kind: "unclassified", reason: "same_account_both_sides" };
    }
    // A swapped transfer corrupts two balances: require explicit side labels.
    if (extraction.direction_confidence !== "high") {
      return { kind: "unclassified", reason: "transfer_direction_uncertain" };
    }
    return { kind: "transfer", accountId: origin.id, destAccountId: dest.id };
  }

  // One own side: income/expense tolerate medium direction confidence.
  if (extraction.direction_confidence === "low") {
    return { kind: "unclassified", reason: "direction_uncertain" };
  }

  if (origin) {
    return { kind: "expense", accountId: origin.id };
  }
  return { kind: "income", accountId: dest!.id };
}
