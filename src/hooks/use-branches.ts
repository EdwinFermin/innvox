import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { Branch } from "@/types/branch.types";

const EMPTY_BRANCHES: Branch[] = [];

export function useBranches(userId: string, allowedBranchIds?: string[]) {
  const queryResult = useQuery({
    queryKey: [
      "branches",
      userId,
      [...(allowedBranchIds ?? [])].sort().join(","),
    ],
    queryFn: async (): Promise<Branch[]> => {
      const rows = await fetchRows<Branch>("branches");
      const visible = allowedBranchIds?.length
        ? rows.filter((row) => allowedBranchIds.includes(row.id))
        : rows;

      // In the DB, the branch `id` IS the code (e.g. "SDQ-01").
      // Populate the `code` field so the UI can display it.
      return visible.map((row) => ({ ...row, code: row.id }));
    },
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY_BRANCHES,
  };
}
