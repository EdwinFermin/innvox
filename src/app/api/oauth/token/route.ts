import { NextResponse } from "next/server";

import { exchangeCode, OAUTH_CORS_HEADERS, OAuthError, refreshTokens } from "@/lib/mcp/oauth";

const HEADERS = { ...OAUTH_CORS_HEADERS, "Cache-Control": "no-store" };

export async function POST(request: Request) {
  try {
    const form = await request.formData().catch(() => null);
    const field = (name: string) => {
      const value = form?.get(name);
      if (typeof value !== "string" || !value) {
        throw new OAuthError("invalid_request", `Missing parameter: ${name}`);
      }
      return value;
    };

    const grantType = field("grant_type");
    if (grantType === "authorization_code") {
      const tokens = await exchangeCode({
        code: field("code"),
        codeVerifier: field("code_verifier"),
        clientId: field("client_id"),
        redirectUri: field("redirect_uri"),
      });
      return NextResponse.json(tokens, { headers: HEADERS });
    }

    if (grantType === "refresh_token") {
      const tokens = await refreshTokens({
        refreshToken: field("refresh_token"),
        clientId: field("client_id"),
      });
      return NextResponse.json(tokens, { headers: HEADERS });
    }

    throw new OAuthError("unsupported_grant_type", "Unsupported grant_type");
  } catch (error) {
    if (!(error instanceof OAuthError)) throw error;
    if (error.status >= 500) console.error("[oauth] token", error);
    return NextResponse.json(
      { error: error.code, error_description: error.status >= 500 ? undefined : error.message },
      { status: error.status, headers: HEADERS },
    );
  }
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
