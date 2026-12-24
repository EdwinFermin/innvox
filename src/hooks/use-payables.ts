import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Payable } from "@/types/payable.types";

const EMPTY: Payable[] = [];

export function usePayables(userId: string) {
  const queryResult = useQuery({
    queryKey: ["payables", userId],
    queryFn: () => fetchRows<Payable>("payables"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
