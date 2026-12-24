import { NextResponse } from "next/server";

import { getOrigin, getResourceUrl, MCP_SCOPE, OAUTH_CORS_HEADERS } from "@/lib/mcp/oauth";

// Clients look for this document at the root and under the resource path.
export async function GET(request: Request) {
  const origin = getOrigin(request);
  return NextResponse.json(
    {
      resource: getResourceUrl(origin),
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: [MCP_SCOPE],
    },
    { headers: OAUTH_CORS_HEADERS },
  );
}

export function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: OAUTH_CORS_HEADERS });
}
