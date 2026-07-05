import type { SupabaseClient } from "@supabase/supabase-js";

import type { Database, WaReceiptStatus } from "@/lib/supabase/types";

type Db = SupabaseClient<Database>;

/**
 * Optimistic-guard state transition for wa_receipts:
 * UPDATE ... WHERE id = $1 AND status IN (from) RETURNING id.
 * Returns false when the row was not in `from` (someone else moved it) —
 * the caller must treat that as "not mine to do".
 */
export async function transition(
  db: Db,
  receiptId: string,
  from: WaReceiptStatus[],
  to: WaReceiptStatus,
  fields: Partial<Database["public"]["Tables"]["wa_receipts"]["Update"]> = {},
): Promise<boolean> {
  const { data, error } = await db
    .from("wa_receipts")
    .update({ ...fields, status: to, updated_at: new Date().toISOString() })
    .eq("id", receiptId)
    .in("status", from)
    .select("id");
  if (error) throw new Error(`[wa] transition to ${to} failed: ${error.message}`);
  return (data ?? []).length > 0;
}
