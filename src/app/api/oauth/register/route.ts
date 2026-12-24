import { NextResponse } from "next/server";

import { OAUTH_CORS_HEADERS, OAuthError, registerClient } from "@/lib/mcp/oauth";

// Dynamic client registration: clients are public and prove themselves with PKCE.
export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") {
      throw new OAuthError("invalid_client_metadata", "Body must be a JSON object");
    }

    const client = await registerClient(body);
    return NextResponse.json(
      {
        client_id: client.id,
        client_name: client.client_name ?? undefined,
        redirect_uris: client.redirect_uris,
        client_id_issued_at: Math.floor(new Date(client.created_at).getTime() / 1000),
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      { status: 201, headers: OAUTH_CORS_HEADERS },
    );
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    if (error.status >= 500) console.error("[oauth] register", error);
    return NextResponse.json(
      { error: error.code, error_description: error.status >= 500 ? undefined : error.message },
      { status: error.status, headers: OAUTH_CORS_HEADERS },
    );
  }
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
