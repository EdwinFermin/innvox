import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Client } from "@/types/client.types";
import { TokenEvent } from "@/types/loyalty.types";

const EMPTY_CLIENTS: Client[] = [];
const EMPTY_EVENTS: TokenEvent[] = [];

export function useLoyaltyClients(userId: string) {
  const queryResult = useQuery({
    queryKey: ["loyalty-clients", userId],
    queryFn: async (): Promise<Client[]> => {
      const rows = await fetchRows<Client>("loyalty-clients");
      return rows.map((row) => ({ ...row, po_box: row.id }));
    },
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_CLIENTS,
  };
}

export function useTokenHistory(clientId: string) {
  const queryResult = useQuery({
    queryKey: ["token-history", clientId],
    queryFn: async (): Promise<TokenEvent[]> => {
      const rows = await fetchRows<TokenEvent>("token-events", { client: clientId });
      return rows.slice(0, 50);
    },
    enabled: !!clientId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_EVENTS,
  };
}
