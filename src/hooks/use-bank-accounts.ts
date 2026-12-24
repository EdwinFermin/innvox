import { useQuery } from "@tanstack/react-query";

import { accountSupportsBranch, normalizeBankAccount } from "@/lib/bank-accounts";
import { fetchRows } from "@/lib/data/fetch-rows";
import { AccountType, BankAccount } from "@/types/bank-account.types";

const EMPTY_ACCOUNTS: BankAccount[] = [];

async function fetchAccountsWithBranches(): Promise<BankAccount[]> {
  const rows = await fetchRows<BankAccount>("bank-accounts");
  return rows.map((row) => normalizeBankAccount(row));
}

export function useBankAccounts(
  userId: string,
  options?: {
    branchId?: string;
    allowedBranchIds?: string[];
    accountType?: AccountType;
    activeOnly?: boolean;
  },
) {
  const { branchId, allowedBranchIds, accountType, activeOnly = true } = options ?? {};

  const queryResult = useQuery({
    queryKey: ["bankAccounts", userId, branchId, allowedBranchIds?.join(","), accountType, activeOnly],
    queryFn: async (): Promise<BankAccount[]> => {
      let accounts = await fetchAccountsWithBranches();

      if (branchId) {
        accounts = accounts.filter((a) => accountSupportsBranch(a, branchId));
      }

      if (allowedBranchIds && allowedBranchIds.length > 0) {
        accounts = accounts.filter((account) =>
          account.branch_ids.some((id) => allowedBranchIds.includes(id)),
        );
      }

      if (accountType) {
        accounts = accounts.filter((a) => a.account_type === accountType);
      }

      if (activeOnly) {
        accounts = accounts.filter((a) => a.is_active);
      }

      return accounts;
    },
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_ACCOUNTS,
  };
}

/**
 * Get bank accounts (excluding petty cash) for a specific branch
 */
export function useBranchBankAccounts(userId: string, branchId: string) {
  const queryResult = useQuery({
    queryKey: ["bankAccounts", "bank", userId, branchId],
    queryFn: async (): Promise<BankAccount[]> => {
      const accounts = await fetchAccountsWithBranches();

      return accounts.filter(
        (account) =>
          account.account_type === "bank" &&
          account.is_active &&
          accountSupportsBranch(account, branchId),
      );
    },
    enabled: !!userId && !!branchId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_ACCOUNTS,
  };
}
