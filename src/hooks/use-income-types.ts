import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { IncomeType } from "@/types/income-type.types";

const EMPTY: IncomeType[] = [];

export function useIncomeTypes(userId: string) {
  const queryResult = useQuery({
    queryKey: ["incomeTypes", userId],
    queryFn: () => fetchRows<IncomeType>("income-types"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
