import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import type { Json } from "@/lib/supabase/types";

export type ConfigDocument = Record<string, unknown>;

export type ConfigsMap = Record<string, ConfigDocument>;

const EMPTY_CONFIGS: ConfigsMap = {};

export function useConfigs() {
  const queryResult = useQuery<ConfigsMap>({
    queryKey: ["configs"],
    queryFn: async () => {
      const rows = await fetchRows<{ key: string; value: Json }>("configs");

      const result: ConfigsMap = {};
      for (const row of rows) {
        const value = row.value as Record<string, Json> | null;
        result[row.key] = (value ?? {}) as ConfigDocument;
      }
      return result;
    },
  });

  return {
    ...queryResult,
    data: (queryResult.data ?? EMPTY_CONFIGS) as ConfigsMap,
  };
}
