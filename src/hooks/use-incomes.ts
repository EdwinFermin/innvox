import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Income } from "@/types/income.types";
import { dateOnlyToISOString } from "@/utils/dates";

const EMPTY: Income[] = [];

interface UseIncomesOptions {
  startDate?: string;
  endDate?: string;
}

export function useIncomes(userId: string, options?: UseIncomesOptions) {
  const { startDate, endDate } = options ?? {};
  const queryResult = useQuery({
    queryKey: ["incomes", userId, startDate ?? null, endDate ?? null],
    queryFn: () =>
      fetchRows<Income>("incomes", {
        start: startDate && dateOnlyToISOString(startDate),
        end: endDate && dateOnlyToISOString(endDate),
      }),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
