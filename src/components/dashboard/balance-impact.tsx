import { CurrencyCode, formatMoney } from "@/lib/format-currency";
import { cn } from "@/lib/utils";

interface BalanceImpactAccount {
  account_name: string;
  current_balance: number;
  currency: CurrencyCode;
}

interface BalanceImpactLine {
  label: string;
  /** Signed: positive adds to the balance, negative takes from it. */
  amount: number;
}

interface BalanceImpactProps {
  account: BalanceImpactAccount | null | undefined;
  lines: BalanceImpactLine[];
  /** Shown while no account is selected. */
  emptyHint?: string;
  className?: string;
}

/** What an operation does to an account balance, before it is saved. */
export function BalanceImpact({
  account,
  lines,
  emptyHint = "Selecciona una cuenta para ver cómo quedará su saldo.",
  className,
}: BalanceImpactProps) {
  if (!account) {
    return (
      <p className={cn("dashboard-info-surface dashboard-field-hint", className)}>{emptyHint}</p>
    );
  }

  const visibleLines = lines.filter((line) => line.amount !== 0);
  const current = Number(account.current_balance) || 0;
  const result = visibleLines.reduce((total, line) => total + line.amount, current);
  const isShort = result < 0;

  return (
    <dl
      aria-live="polite"
      className={cn("dashboard-info-surface space-y-1.5 text-sm tabular-nums", className)}
    >
      <div className="flex items-baseline justify-between gap-4 text-muted-foreground">
        <dt className="min-w-0 truncate">Saldo actual de {account.account_name}</dt>
        <dd className="shrink-0">{formatMoney(current, account.currency)}</dd>
      </div>
      {visibleLines.map((line) => (
        <div key={line.label} className="flex items-baseline justify-between gap-4 text-muted-foreground">
          <dt>{line.label}</dt>
          <dd className="shrink-0">
            {line.amount > 0 ? "+" : "−"}
            {formatMoney(Math.abs(line.amount), account.currency)}
          </dd>
        </div>
      ))}
      <div className="flex items-baseline justify-between gap-4 border-t border-border pt-1.5 font-semibold">
        <dt>Saldo después</dt>
        <dd className={cn("shrink-0", isShort && "text-destructive")}>
          {formatMoney(result, account.currency)}
        </dd>
      </div>
      {isShort ? (
        <p className="dashboard-field-error">La cuenta no tiene fondos suficientes.</p>
      ) : null}
    </dl>
  );
}
