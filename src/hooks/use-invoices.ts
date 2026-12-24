import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Invoice } from "@/types/invoice.types";

const EMPTY: Invoice[] = [];

export function useInvoices(userId = "") {
  const queryResult = useQuery<Invoice[]>({
    queryKey: ["invoices", userId],
    queryFn: () => fetchRows<Invoice>("invoices"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
