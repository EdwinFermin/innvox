export type CurrencyCode = "DOP" | "USD";

const formatters: Record<CurrencyCode, Intl.NumberFormat> = {
  DOP: new Intl.NumberFormat("es-DO", { style: "currency", currency: "DOP" }),
  USD: new Intl.NumberFormat("es-DO", { style: "currency", currency: "USD" }),
};

const compactFormatter = new Intl.NumberFormat("es-DO", {
  notation: "compact",
  maximumFractionDigits: 1,
});

export function formatMoney(amount: number, currency: CurrencyCode = "DOP") {
  return formatters[currency].format(amount);
}

// Axis labels only: the exact amount is always available in the tooltip.
export function formatCompact(amount: number) {
  return compactFormatter.format(amount);
}
