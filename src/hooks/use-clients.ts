import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Client } from "@/types/client.types";

const EMPTY: Client[] = [];

export function useClients(userId: string) {
  const queryResult = useQuery({
    queryKey: ["clients", userId],
    queryFn: async (): Promise<Client[]> => {
      const rows = await fetchRows<Client>("clients");
      return rows.map((row) => ({ ...row, po_box: row.id }));
    },
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
