import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { BankTransaction } from "@/types/bank-transaction.types";

const EMPTY_TRANSACTIONS: BankTransaction[] = [];

export function useBankTransactions(
  userId: string,
  bankAccountId: string,
  options?: {
    startDate?: Date;
    endDate?: Date;
    limit?: number;
    enabled?: boolean;
  },
) {
  const { startDate, endDate, enabled = true } = options ?? {};

  const queryResult = useQuery({
    queryKey: [
      "bankTransactions",
      userId,
      bankAccountId,
      startDate?.toISOString(),
      endDate?.toISOString(),
    ],
    queryFn: async (): Promise<BankTransaction[]> => {
      const transactions = await fetchRows<BankTransaction>("bank-transactions", {
        account: bankAccountId,
        start: startDate?.toISOString(),
        end: endDate?.toISOString(),
      });

      const friendlyIdById = new Map(
        transactions.map((transaction) => [transaction.id, transaction.friendly_id]),
      );

      return transactions.map((transaction) => ({
        ...transaction,
        related_transfer_friendly_id: transaction.related_transfer_id
          ? friendlyIdById.get(transaction.related_transfer_id) ?? null
          : null,
      }));
    },
    enabled: enabled && !!userId && !!bankAccountId,
    staleTime: 30_000,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_TRANSACTIONS,
  };
}
