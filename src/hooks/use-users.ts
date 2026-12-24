import { useQuery } from "@tanstack/react-query";

import { fetchRows } from "@/lib/data/fetch-rows";
import { User } from "@/types/auth.types";

const EMPTY: User[] = [];

export function useUsers() {
  const queryResult = useQuery({
    queryKey: ["users"],
    queryFn: () => fetchRows<User>("users"),
  });

  return {
    ...queryResult,
    data: queryResult.data ?? EMPTY,
  };
}
