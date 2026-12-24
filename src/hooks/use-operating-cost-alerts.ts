import { useQuery } from "@tanstack/react-query";

import { ensureAlertsGenerated } from "@/actions/operating-costs";
import { fetchRows } from "@/lib/data/fetch-rows";
import { OperatingCostAlert } from "@/types/operating-cost.types";

const EMPTY: OperatingCostAlert[] = [];

/** Track whether we've already auto-generated alerts this session */
let generatedThisSession = false;

export function useOperatingCostAlerts(
  userId: string,
  options?: { branchIds?: string[] },
) {
  const branchIds = options?.branchIds;

  const queryResult = useQuery({
    queryKey: ["operatingCostAlerts", userId, branchIds],
    queryFn: async (): Promise<OperatingCostAlert[]> => {
      // Auto-generate alerts for the current month (once per session)
      if (!generatedThisSession) {
        generatedThisSession = true;
        try {
          await ensureAlertsGenerated();
        } catch {
          // Silently ignore — generation is best-effort
        }
      }

      const alerts = await fetchRows<OperatingCostAlert>("operating-cost-alerts");
      return branchIds?.length
        ? alerts.filter((alert) => branchIds.includes(alert.branch_id))
        : alerts;
    },
    enabled: !!userId,
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
