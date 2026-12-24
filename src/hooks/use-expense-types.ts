import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { ExpenseType } from "@/types/expense-type.types";

const EMPTY: ExpenseType[] = [];

export function useExpenseTypes(userId: string) {
  const queryResult = useQuery({
    queryKey: ["expenseTypes", userId],
    queryFn: () => fetchRows<ExpenseType>("expense-types"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
