import { NextResponse } from "next/server";

import { auth } from "@/auth";
import { getBranchScope } from "@/lib/auth/branch-scope";
import { can } from "@/lib/auth/can";
import {
  DATA_PAGE_SIZE,
  DATA_RESOURCES,
  isDataResource,
  type DataResource,
} from "@/lib/data/resources";
import { getSupabaseServerClient } from "@/lib/supabase/server";

const NO_STORE = { "Cache-Control": "private, no-store" };

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

// Only way for the browser to read the database: the public key has no access.
export async function GET(
  request: Request,
  { params }: { params: Promise<{ resource: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) return fail(401, "unauthenticated");

  const { resource } = await params;
  if (!isDataResource(resource)) return fail(404, "unknown resource");

  const { permission, load }: DataResource = DATA_RESOURCES[resource];
  if (permission && !can(session.user.role, permission)) return fail(403, "forbidden");

  const searchParams = new URL(request.url).searchParams;
  const page = Number(searchParams.get("page") ?? 0);
  if (!Number.isInteger(page) || page < 0) return fail(400, "invalid page");

  try {
    const supabase = await getSupabaseServerClient();
    const { rows, total } = await load({
      supabase,
      role: session.user.role,
      branchIds: await getBranchScope(session, supabase),
      params: searchParams,
      from: page * DATA_PAGE_SIZE,
      to: (page + 1) * DATA_PAGE_SIZE - 1,
    });
    return NextResponse.json({ rows, total }, { headers: NO_STORE });
  } catch (error) {
    console.error(`[data] ${resource}`, error);
    return fail(500, "query failed");
  }
}
