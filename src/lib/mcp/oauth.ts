import { createHash, randomBytes } from "node:crypto";

import { isUuid } from "@/lib/auth/session-user";
import { getSupabaseServerClient } from "@/lib/supabase/server";

export const MCP_SCOPE = "innvox";

const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 30;
const CODE_TTL_SECONDS = 5 * 60;
const MAX_REDIRECT_URIS = 10;

/** An error the OAuth endpoints report to the client as `{ error }`. */
export class OAuthError extends Error {
  constructor(
    public code: string,
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

const hash = (value: string) => createHash("sha256").update(value).digest("base64url");
const randomToken = () => randomBytes(32).toString("base64url");
const fromNow = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();

/** Public origin of the app, as the client reached it. */
export function getOrigin(request: Request) {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? url.host;
  const protocol = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
  return `${protocol}://${host}`;
}

export const getResourceUrl = (origin: string) => `${origin}/api/mcp`;

export const OAUTH_CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};

function isAllowedRedirectUri(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    if (url.hash) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
  } catch {
    return false;
  }
}

export async function registerClient(input: { client_name?: unknown; redirect_uris?: unknown }) {
  const redirectUris = input.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.length > MAX_REDIRECT_URIS ||
    !redirectUris.every(isAllowedRedirectUri)
  ) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must be https (or localhost) URLs");
  }

  const supabase = await getSupabaseServerClient();
  const { data, error } = await supabase
    .from("oauth_clients")
    .insert({
      client_name: typeof input.client_name === "string" ? input.client_name.slice(0, 120) : null,
      redirect_uris: redirectUris,
    })
    .select("id, client_name, redirect_uris, created_at")
    .single();

  if (error) throw new OAuthError("server_error", error.message, 500);
  return data;
}

export interface AuthorizeRequest {
  clientId: string;
  clientName: string | null;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
}

type AuthorizeParams = Record<string, string | null | undefined>;

/**
 * Checks an authorization request. Throws while the redirect URI cannot be
 * trusted yet, because then the error must be shown here and not sent back.
 */
export async function parseAuthorizeRequest(params: AuthorizeParams): Promise<AuthorizeRequest> {
  const clientId = params.client_id;
  if (!isUuid(clientId)) throw new OAuthError("invalid_client", "Cliente desconocido.");

  const supabase = await getSupabaseServerClient();
  const { data: client, error } = await supabase
    .from("oauth_clients")
    .select("id, client_name, redirect_uris")
    .eq("id", clientId)
    .maybeSingle();

  if (error) throw new OAuthError("server_error", error.message, 500);
  if (!client) throw new OAuthError("invalid_client", "Cliente desconocido.");

  const redirectUri = params.redirect_uri;
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    throw new OAuthError("invalid_request", "La dirección de retorno no está registrada para este cliente.");
  }

  const codeChallenge = params.code_challenge ?? "";
  if (
    params.response_type !== "code" ||
    params.code_challenge_method !== "S256" ||
    !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)
  ) {
    throw new OAuthError("invalid_request", "La solicitud debe usar response_type=code con PKCE S256.");
  }

  return {
    clientId: client.id,
    clientName: client.client_name,
    redirectUri,
    codeChallenge,
    state: params.state ?? null,
  };
}

export function buildRedirect(request: AuthorizeRequest, result: Record<string, string>) {
  const url = new URL(request.redirectUri);
  for (const [key, value] of Object.entries(result)) url.searchParams.set(key, value);
  if (request.state) url.searchParams.set("state", request.state);
  return url.toString();
}

export async function issueCode(request: AuthorizeRequest, userId: string) {
  const code = randomToken();
  const supabase = await getSupabaseServerClient();
  const { error } = await supabase.from("oauth_codes").insert({
    code_hash: hash(code),
    client_id: request.clientId,
    user_id: userId,
    redirect_uri: request.redirectUri,
    code_challenge: request.codeChallenge,
    expires_at: fromNow(CODE_TTL_SECONDS),
  });

  if (error) throw new OAuthError("server_error", error.message, 500);
  return code;
}

function newTokens() {
  const accessToken = randomToken();
  const refreshToken = randomToken();
  return {
    row: {
      access_hash: hash(accessToken),
      refresh_hash: hash(refreshToken),
      access_expires_at: fromNow(ACCESS_TTL_SECONDS),
      refresh_expires_at: fromNow(REFRESH_TTL_SECONDS),
    },
    response: {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_SECONDS,
      refresh_token: refreshToken,
      scope: MCP_SCOPE,
    },
  };
}

export async function exchangeCode(input: {
  code: string;
  codeVerifier: string;
  clientId: string;
  redirectUri: string;
}) {
  const supabase = await getSupabaseServerClient();
  const now = new Date().toISOString();

  // Claiming the code is the single-use check: only one request can set used_at.
  const { data: code, error } = await supabase
    .from("oauth_codes")
    .update({ used_at: now })
    .eq("code_hash", hash(input.code))
    .is("used_at", null)
    .gt("expires_at", now)
    .select("client_id, user_id, redirect_uri, code_challenge")
    .maybeSingle();

  if (error) throw new OAuthError("server_error", error.message, 500);
  if (
    !code ||
    code.client_id !== input.clientId ||
    code.redirect_uri !== input.redirectUri ||
    hash(input.codeVerifier) !== code.code_challenge
  ) {
    throw new OAuthError("invalid_grant", "Authorization code is invalid or expired");
  }

  const tokens = newTokens();
  const { error: insertError } = await supabase
    .from("oauth_tokens")
    .insert({ client_id: code.client_id, user_id: code.user_id, ...tokens.row });

  if (insertError) throw new OAuthError("server_error", insertError.message, 500);
  return tokens.response;
}

/** Rotates the grant: the old access and refresh tokens stop working. */
export async function refreshTokens(input: { refreshToken: string; clientId: string }) {
  const supabase = await getSupabaseServerClient();
  const tokens = newTokens();

  const { data, error } = await supabase
    .from("oauth_tokens")
    .update(tokens.row)
    .eq("refresh_hash", hash(input.refreshToken))
    .eq("client_id", input.clientId)
    .gt("refresh_expires_at", new Date().toISOString())
    .select("id")
    .maybeSingle();

  if (error) throw new OAuthError("server_error", error.message, 500);
  if (!data) throw new OAuthError("invalid_grant", "Refresh token is invalid or expired");
  return tokens.response;
}

/** The user behind a live access token, or null. */
export async function verifyAccessToken(accessToken: string) {
  const supabase = await getSupabaseServerClient();
  const now = new Date().toISOString();

  const { data, error } = await supabase
    .from("oauth_tokens")
    .update({ last_used_at: now })
    .eq("access_hash", hash(accessToken))
    .gt("access_expires_at", now)
    .select("user_id")
    .maybeSingle();

  if (error) throw new Error(`Error al validar el token: ${error.message}`);
  return data?.user_id ?? null;
}
