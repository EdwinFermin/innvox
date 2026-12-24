import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

import { loadMcpContext } from "@/lib/mcp/context";
import { getOrigin, verifyAccessToken } from "@/lib/mcp/oauth";
import { createMcpServer } from "@/lib/mcp/server";

export const maxDuration = 60;

// The 401 points the client at the OAuth metadata so it can start the flow.
function unauthorized(request: Request) {
  const metadata = `${getOrigin(request)}/.well-known/oauth-protected-resource`;
  return Response.json(
    { error: "invalid_token" },
    { status: 401, headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadata}"` } },
  );
}

export async function POST(request: Request) {
  const [scheme, token] = (request.headers.get("authorization") ?? "").split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) return unauthorized(request);

  const userId = await verifyAccessToken(token);
  const context = userId ? await loadMcpContext(userId) : null;
  if (!context) return unauthorized(request);

  // Stateless: every request gets its own server, so nothing is shared between users.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await createMcpServer(context).connect(transport);
  return transport.handleRequest(request);
}

const methodNotAllowed = () => new Response(null, { status: 405, headers: { Allow: "POST" } });

export { methodNotAllowed as GET, methodNotAllowed as DELETE };
