import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Expense } from "@/types/expense.types";

const EMPTY: Expense[] = [];

export function useExpenses(userId: string) {
  const queryResult = useQuery({
    queryKey: ["expenses", userId],
    queryFn: () => fetchRows<Expense>("expenses"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
