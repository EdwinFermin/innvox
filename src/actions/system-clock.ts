"use server";

import { requireAuth } from "@/lib/auth/guards";
import { getSystemClockSnapshot } from "@/lib/system-clock";

export async function getSystemClock() {
  await requireAuth();

  return getSystemClockSnapshot();
}
