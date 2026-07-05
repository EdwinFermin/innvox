/**
 * Bank-name normalization for matching extracted receipt text against
 * bank_accounts.bank_name. Matching is ONLY bank + last digits — never by
 * account-holder name.
 *
 * The canonical side (keys) must match the real bank_name values in
 * production; verify with `SELECT DISTINCT bank_name FROM bank_accounts`
 * and extend the alias lists as new receipt formats appear.
 */

const BANK_ALIASES: Record<string, string[]> = {
  "Banco Popular": ["POPULAR", "BPD", "POPULAR DOMINICANO"],
  "Banco BHD": ["BHD", "BHD LEON"],
  Banreservas: ["BANRESERVAS", "RESERVAS", "DE RESERVAS", "BANRESERVAS PERSONAL"],
  "Banco Santa Cruz": ["SANTA CRUZ", "BSC"],
  Scotiabank: ["SCOTIABANK", "SCOTIA"],
  "Banco Caribe": ["CARIBE"],
  "Banco Vimenca": ["VIMENCA"],
  "Asociación Popular": ["APAP", "ASOCIACION POPULAR", "ASOCIACION POPULAR DE AHORROS Y PRESTAMOS"],
  "Banco Promerica": ["PROMERICA"],
  "Banco Lafise": ["LAFISE"],
};

/** Uppercase, strip accents, drop generic words, collapse whitespace. */
function normalizeToken(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toUpperCase()
    .replace(/\b(BANCO|MULTIPLE|S\.?A\.?|DOMINICANA?O?)\b/g, " ")
    .replace(/[^A-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Returns a canonical key for a bank name, or null if unrecognized.
 * Both extracted names ("POPULAR", "Banco BHD León") and stored
 * bank_accounts.bank_name values go through the same normalization,
 * so both sides land on the same canonical key.
 */
export function normalizeBankName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const token = normalizeToken(raw);
  if (!token) return null;

  for (const [canonical, aliases] of Object.entries(BANK_ALIASES)) {
    const canonicalToken = normalizeToken(canonical);
    if (token === canonicalToken) return canonical;
    for (const alias of aliases) {
      const aliasToken = normalizeToken(alias);
      if (token === aliasToken || token.includes(aliasToken) || aliasToken.includes(token)) {
        return canonical;
      }
    }
  }
  return null;
}

/** True when both names resolve to the same canonical bank. */
export function sameBank(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeBankName(a);
  const nb = normalizeBankName(b);
  return na !== null && nb !== null && na === nb;
}
