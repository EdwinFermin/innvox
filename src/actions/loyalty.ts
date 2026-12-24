"use server";

import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { getBranchScope } from "@/lib/auth/branch-scope";
import { requireAuth } from "@/lib/auth/guards";
import { resolveSessionUserId } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";
import { getSupabaseAdminClient } from "@/lib/supabase/admin";
import { updateGoogleWalletTokens } from "@/lib/wallet/google";
import { sendApplePassUpdateNotification, getApplePassTypeId } from "@/lib/wallet/apple";

export async function adjustTokens(
  clientId: string,
  delta: number,
  eventType: string = "manual",
  note?: string,
) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const userId = await resolveSessionUserId(session, supabase);

  const { data, error } = await supabase.rpc("adjust_tokens", {
    p_client_id: clientId,
    p_delta: delta,
    p_event_type: eventType,
    p_note: note ?? null,
    p_user_id: userId,
  });

  if (error) {
    throw new Error(`Error al ajustar tokens: ${error.message}`);
  }

  revalidatePath("/dashboard/loyalty");

  const result = Array.isArray(data) ? data[0] : data;
  const newTokens = result?.new_tokens ?? 0;

  after(async () => {
    const [g, a] = await Promise.allSettled([
      updateGoogleWalletTokens(clientId, newTokens),
      notifyAppleWalletDevices(clientId),
    ]);
    if (g.status === "rejected") {
      console.error(
        `[wallet] Google update failed for ${clientId} (tokens=${newTokens}):`,
        g.reason,
      );
    }
    if (a.status === "rejected") {
      console.error(
        `[wallet] Apple push failed for ${clientId}:`,
        a.reason,
      );
    }
  });

  return {
    new_tokens: newTokens,
    was_reset: result?.was_reset ?? false,
  };
}

interface CompleteLoyaltyRewardData {
  clientId: string;
  amount: number;
  bankAccountId: string;
  note?: string;
}

export async function completeLoyaltyReward(data: CompleteLoyaltyRewardData) {
  const session = await requireAuth();

  const supabase = await getSupabaseServerClient();
  const userId = await resolveSessionUserId(session, supabase);

  // The RPC checks the account against the user's branches, but skips the check
  // when they have none.
  const scope = await getBranchScope(session, supabase);
  if (scope?.length === 0) {
    throw new Error("No tienes una sucursal asignada.");
  }

  const { data: rpcData, error } = await supabase.rpc("complete_loyalty_reward", {
    p_client_id: data.clientId,
    p_amount: data.amount,
    p_bank_account_id: data.bankAccountId,
    p_user_id: userId,
    p_note: data.note ?? null,
  });

  if (error) {
    throw new Error(`Error al completar la recompensa: ${error.message}`);
  }

  revalidatePath("/dashboard/loyalty");
  revalidatePath("/dashboard/transactions/expenses");

  const result = Array.isArray(rpcData) ? rpcData[0] : rpcData;
  const newTokens = result?.new_tokens ?? 0;

  after(async () => {
    const [g, a] = await Promise.allSettled([
      updateGoogleWalletTokens(data.clientId, newTokens),
      notifyAppleWalletDevices(data.clientId),
    ]);
    if (g.status === "rejected") {
      console.error(
        `[wallet] Google update failed for ${data.clientId} (tokens=${newTokens}):`,
        g.reason,
      );
    }
    if (a.status === "rejected") {
      console.error(
        `[wallet] Apple push failed for ${data.clientId}:`,
        a.reason,
      );
    }
  });

  return {
    new_tokens: newTokens,
    was_reset: result?.was_reset ?? false,
    expense_id: result?.expense_id ?? null,
  };
}

interface RegisterLoyaltyClientData {
  name: string;
  phone: string;
  email?: string;
  po_box?: string;
}

export async function registerLoyaltyClient(data: RegisterLoyaltyClientData) {
  const supabase = getSupabaseAdminClient();

  if (data.po_box) {
    const { data: existing } = await supabase
      .from("clients")
      .select("id")
      .eq("id", data.po_box)
      .maybeSingle();

    if (existing) {
      const { error } = await supabase
        .from("clients")
        .update({
          name: data.name,
          phone: data.phone,
          email: data.email ?? null,
        })
        .eq("id", data.po_box);

      if (error) {
        throw new Error(`Error al actualizar el cliente: ${error.message}`);
      }

      return { clientId: data.po_box, isNew: false };
    }
  }

  const clientId = data.po_box || `LY-${Date.now().toString(36).toUpperCase()}`;

  const { error } = await supabase.from("clients").insert({
    id: clientId,
    name: data.name,
    phone: data.phone,
    email: data.email ?? null,
  });

  if (error) {
    throw new Error(`Error al registrar el cliente: ${error.message}`);
  }

  return { clientId, isNew: true };
}

async function notifyAppleWalletDevices(clientId: string) {
  const passTypeId = getApplePassTypeId();
  if (!passTypeId) return;

  const supabase = getSupabaseAdminClient();
  const serialNumber = `loyalty-${clientId}`;

  // Find all devices registered for this pass
  const { data: devices } = await supabase
    .from("apple_wallet_devices")
    .select("push_token")
    .eq("pass_type_id", passTypeId)
    .eq("serial_number", serialNumber);

  if (!devices || devices.length === 0) return;

  // Update the updated_at so the device knows the pass changed
  await supabase
    .from("apple_wallet_devices")
    .update({ updated_at: new Date().toISOString() })
    .eq("pass_type_id", passTypeId)
    .eq("serial_number", serialNumber);

  // Send push notification to each device
  for (const device of devices) {
    await sendApplePassUpdateNotification(device.push_token).catch(() => {});
  }
}
