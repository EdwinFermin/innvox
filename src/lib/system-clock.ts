import { getSupabaseServerClient } from "@/lib/supabase/server";
import {
  BUSINESS_TIME_ZONE,
  extractDateOnlyKey,
  getTodayDateKey,
  isValidTimeZone,
} from "@/utils/dates";

export const SYSTEM_CLOCK_CONFIG_KEY = "SYSTEM_CLOCK";

export async function getConfiguredTimeZone() {
  try {
    const supabase = await getSupabaseServerClient();
    const { data } = await supabase
      .from("configs")
      .select("value")
      .eq("key", SYSTEM_CLOCK_CONFIG_KEY)
      .maybeSingle();

    const value = data?.value;
    const timeZone =
      value && typeof value === "object" && !Array.isArray(value)
        ? value.timezone
        : null;

    return isValidTimeZone(timeZone) ? timeZone : BUSINESS_TIME_ZONE;
  } catch {
    return BUSINESS_TIME_ZONE;
  }
}

export async function getSystemClockSnapshot() {
  const timeZone = await getConfiguredTimeZone();

  return { now: Date.now(), timeZone };
}

export async function getSystemTodayKey() {
  return getTodayDateKey(await getConfiguredTimeZone());
}

export async function assertNotFutureDate(value: string | null | undefined) {
  const dateKey = extractDateOnlyKey(value);

  if (!dateKey) {
    throw new Error("La fecha no es válida.");
  }

  if (dateKey > (await getSystemTodayKey())) {
    throw new Error("La fecha no puede estar en el futuro.");
  }
}
