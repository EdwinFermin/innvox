import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { OperatingCost } from "@/types/operating-cost.types";

const EMPTY: OperatingCost[] = [];

export function useOperatingCosts(userId: string) {
  const queryResult = useQuery({
    queryKey: ["operatingCosts", userId],
    queryFn: () => fetchRows<OperatingCost>("operating-costs"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
