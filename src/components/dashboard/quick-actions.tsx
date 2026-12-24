"use client";

import * as React from "react";
import Link from "next/link";
import {
  ArrowLeftRight,
  BanknoteArrowDown,
  BanknoteArrowUp,
  CalendarDays,
  FileSpreadsheet,
  HandCoins,
  Plus,
  ReceiptText,
  type LucideIcon,
} from "lucide-react";

import { TransferFundsDialog } from "@/app/dashboard/bank-accounts/components/transfer-funds-dialog";
import { NewInvoiceDialog } from "@/app/dashboard/invoices/components/new-invoice-dialog";
import { NewPayableDialog } from "@/app/dashboard/payables/components/new-payable-dialog";
import { NewReceivableDialog } from "@/app/dashboard/receivables/components/new-receivable-dialog";
import { NewExpenseDialog } from "@/app/dashboard/transactions/expenses/components/new-expense-dialog";
import { NewIncomeDialog } from "@/app/dashboard/transactions/incomes/components/new-income-dialog";
import { BankAccountOptionContent } from "@/components/bank-account-option-content";
import { Button } from "@/components/ui/button";
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useBankAccounts } from "@/hooks/use-bank-accounts";
import { useBranches } from "@/hooks/use-branches";
import { useExpenseTypes } from "@/hooks/use-expense-types";
import { useIncomeTypes } from "@/hooks/use-income-types";
import { usePrintInvoice } from "@/hooks/use-print-invoice";
import { can } from "@/lib/auth/can";
import { PERMISSIONS, type Permission } from "@/lib/auth/permissions";
import { formatMoney } from "@/lib/format-currency";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/store/auth";
import { BankAccount } from "@/types/bank-account.types";
import { Invoice } from "@/types/invoice.types";

type QuickActionId = "income" | "expense" | "invoice" | "receivable" | "payable" | "transfer";

interface QuickAction {
  id: QuickActionId;
  /** Full name, used in menus and as the accessible name. */
  label: string;
  /** Contained in `label`, for the compact buttons on the home page. */
  shortLabel: string;
  icon: LucideIcon;
  permission?: Permission;
}

// Ordered by how often each one is used; the first two get the large buttons.
const QUICK_ACTIONS: QuickAction[] = [
  { id: "income", label: "Registrar ingreso", shortLabel: "Ingreso", icon: BanknoteArrowUp },
  { id: "expense", label: "Registrar gasto", shortLabel: "Gasto", icon: BanknoteArrowDown },
  { id: "invoice", label: "Nueva factura", shortLabel: "Factura", icon: FileSpreadsheet },
  { id: "receivable", label: "Nueva cuenta por cobrar", shortLabel: "Por cobrar", icon: HandCoins },
  { id: "payable", label: "Nueva cuenta por pagar", shortLabel: "Por pagar", icon: ReceiptText },
  {
    id: "transfer",
    label: "Transferir entre cuentas",
    shortLabel: "Transferir",
    icon: ArrowLeftRight,
    // Same permission the transferFunds action requires.
    permission: PERMISSIONS.settingsManage,
  },
];

const PRIMARY_COUNT = 2;

// The menu, the home bar and the command palette are mounted apart from the
// dialogs, so they share the requested action through a module-scoped store
// (same approach as the command palette).
type QuickActionState = { id: QuickActionId | null; open: boolean; openings: number };

const INITIAL_STATE: QuickActionState = { id: null, open: false, openings: 0 };

const quickActionStore = (() => {
  let state = INITIAL_STATE;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state,
    set(next: QuickActionState) {
      state = next;
      listeners.forEach((listener) => listener());
    },
  };
})();

export function openQuickAction(id: QuickActionId) {
  const { openings } = quickActionStore.getSnapshot();
  quickActionStore.set({ id, open: true, openings: openings + 1 });
}

function setQuickActionOpen(open: boolean) {
  quickActionStore.set({ ...quickActionStore.getSnapshot(), open });
}

export function useQuickActions() {
  const { user } = useAuthStore();
  return React.useMemo(
    () => QUICK_ACTIONS.filter((action) => !action.permission || can(user?.type, action.permission)),
    [user?.type],
  );
}

export function QuickActionDialogs() {
  const { id, open, openings } = React.useSyncExternalStore(
    quickActionStore.subscribe,
    quickActionStore.getSnapshot,
    () => INITIAL_STATE,
  );
  const { user } = useAuthStore();
  const { print, PrintContainer } = usePrintInvoice();
  const [invoiceToPrint, setInvoiceToPrint] = React.useState<Invoice | null>(null);

  // Keeps the form catalogs cached. The dialogs reset themselves when a catalog
  // arrives, which would wipe what the user typed in the meantime.
  useBranches(user?.id || "", user?.type === "USER" ? user?.branch_ids : undefined);
  useIncomeTypes(user?.id || "");
  useExpenseTypes(user?.id || "");

  const handleInvoiceSaved = ({ invoice }: { invoice: Invoice | null }) => {
    if (!invoice) return;
    setInvoiceToPrint(invoice);
    // Wait for the hidden receipt to render before printing it.
    setTimeout(() => print(), 200);
  };

  // A new key per opening always starts from an empty form.
  const dialogProps = { open, onOpenChange: setQuickActionOpen, trigger: null };

  return (
    <>
      {id === "income" ? <NewIncomeDialog key={openings} {...dialogProps} /> : null}
      {id === "expense" ? <NewExpenseDialog key={openings} {...dialogProps} /> : null}
      {id === "invoice" ? (
        <NewInvoiceDialog key={openings} {...dialogProps} onSuccess={handleInvoiceSaved} />
      ) : null}
      {id === "receivable" ? <NewReceivableDialog key={openings} {...dialogProps} /> : null}
      {id === "payable" ? <NewPayableDialog key={openings} {...dialogProps} /> : null}
      {id === "transfer" ? (
        <QuickTransfer key={openings} open={open} onOpenChange={setQuickActionOpen} />
      ) : null}
      {invoiceToPrint ? <PrintContainer invoice={invoiceToPrint} /> : null}
    </>
  );
}

// A transfer always starts from an account, so ask for it first and then hand
// over to the same dialog the account page uses.
function QuickTransfer({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { user } = useAuthStore();
  const { data: accounts, isLoading } = useBankAccounts(user?.id || "");
  const [source, setSource] = React.useState<BankAccount | null>(null);

  if (source) {
    return <TransferFundsDialog account={source} open={open} onOpenChange={onOpenChange} />;
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Transferir entre cuentas"
      description="Elige la cuenta de origen"
    >
      <CommandInput placeholder="¿Desde qué cuenta sale el dinero?" />
      <CommandList>
        <CommandEmpty>{isLoading ? "Cargando cuentas…" : "No hay cuentas con ese nombre"}</CommandEmpty>
        <CommandGroup heading="Cuenta de origen">
          {accounts.map((account) => (
            <CommandItem
              key={account.id}
              value={`${account.account_name} ${account.bank_name ?? ""} ${account.id}`}
              onSelect={() => setSource(account)}
            >
              <BankAccountOptionContent account={account} />
              <span className="shrink-0 font-medium tabular-nums">
                {formatMoney(Number(account.current_balance || 0), account.currency)}
              </span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}

export function QuickActionMenu({ placement }: { placement: "header" | "floating" }) {
  const actions = useQuickActions();
  const floating = placement === "floating";
  const triggerRef = React.useRef<HTMLButtonElement>(null);
  const selectedRef = React.useRef<QuickActionId | null>(null);

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          // Outlined in the header: each page already has its own primary button there.
          variant={floating ? "default" : "outline"}
          className={cn(
            floating
              ? "fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-4 z-30 h-12 rounded-full px-5 shadow-lg md:hidden print:hidden"
              : "hidden md:inline-flex",
          )}
        >
          <Plus aria-hidden="true" />
          Registrar
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side={floating ? "top" : "bottom"}
        sideOffset={8}
        className="w-60"
        // Open the dialog once the menu is gone and focus is back on the button,
        // so closing the dialog returns there.
        onCloseAutoFocus={(event) => {
          const selected = selectedRef.current;
          if (!selected) return;
          event.preventDefault();
          selectedRef.current = null;
          triggerRef.current?.focus();
          openQuickAction(selected);
        }}
      >
        {actions.map((action, index) => (
          <React.Fragment key={action.id}>
            {index === PRIMARY_COUNT ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              className="min-h-11 md:min-h-9"
              onSelect={() => {
                selectedRef.current = action.id;
              }}
            >
              <action.icon aria-hidden="true" />
              {action.label}
            </DropdownMenuItem>
          </React.Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const SECONDARY_CLASS =
  "h-auto min-h-14 flex-col gap-1.5 px-1 py-2 text-xs has-[>svg]:px-1 @2xl/main:min-h-11 @2xl/main:flex-row @2xl/main:gap-2 @2xl/main:text-sm @2xl/main:has-[>svg]:px-2.5";

export function QuickActionBar() {
  const actions = useQuickActions();
  const primary = actions.slice(0, PRIMARY_COUNT);
  const secondary = actions.slice(PRIMARY_COUNT);

  return (
    <section
      aria-label="Accesos directos"
      className="flex flex-col gap-2 @min-[57rem]/main:flex-row @min-[57rem]/main:items-center @min-[57rem]/main:justify-between"
    >
      <div className="grid grid-cols-2 gap-2 @min-[57rem]/main:flex">
        {primary.map((action, index) => (
          <Button
            key={action.id}
            variant={index === 0 ? "default" : "outline"}
            className="h-12 @min-[57rem]/main:px-5"
            onClick={() => openQuickAction(action.id)}
          >
            <action.icon className="size-5" aria-hidden="true" />
            {action.label}
          </Button>
        ))}
      </div>
      <div className="grid auto-cols-fr grid-flow-col gap-1 @min-[57rem]/main:flex">
        {secondary.map((action) => (
          <Button
            key={action.id}
            variant="ghost"
            className={SECONDARY_CLASS}
            aria-label={action.label}
            onClick={() => openQuickAction(action.id)}
          >
            <action.icon aria-hidden="true" />
            {action.shortLabel}
          </Button>
        ))}
        <Button asChild variant="ghost" className={SECONDARY_CLASS}>
          <Link href="/dashboard/reports/cuadre-del-dia" aria-label="Cuadre del día">
            <CalendarDays aria-hidden="true" />
            Cuadre
          </Link>
        </Button>
      </div>
    </section>
  );
}
