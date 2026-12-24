import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import type { CuadreSync } from "@/types/cuadre.types";

const EMPTY: CuadreSync[] = [];

export function useCuadreSyncs(userId: string) {
  const queryResult = useQuery({
    queryKey: ["cuadre_syncs", userId],
    queryFn: () => fetchRows<CuadreSync>("cuadre-syncs"),
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
