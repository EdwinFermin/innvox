import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { LinkPayment } from "@/types/link-payment.types";

const EMPTY: LinkPayment[] = [];

export function useLinkPayments(userId: string) {
  const queryResult = useQuery({
    queryKey: ["linkPayments", userId],
    queryFn: () => fetchRows<LinkPayment>("link-payments"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
