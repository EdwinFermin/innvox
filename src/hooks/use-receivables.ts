import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Receivable } from "@/types/receivable.types";

const EMPTY: Receivable[] = [];

export function useReceivables(userId: string) {
  const queryResult = useQuery({
    queryKey: ["receivables", userId],
    queryFn: () => fetchRows<Receivable>("receivables"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
