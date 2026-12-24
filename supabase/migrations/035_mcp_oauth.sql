-- Migration 035: MCP connector (OAuth 2.1 + write confirmations).
--
-- Claude connects to /api/mcp as an OAuth client acting for one Innvox user.
-- Codes and tokens are stored hashed (SHA-256); the plain values only exist
-- in the response that hands them out. Every table here is server only.

-- 1. Clients registered through dynamic client registration (public, PKCE).
CREATE TABLE IF NOT EXISTS oauth_clients (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_name   TEXT,
  redirect_uris TEXT[] NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Authorization codes: single use, short lived.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      UUID NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at     TIMESTAMPTZ NOT NULL,
  used_at        TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. One row per grant; refreshing rotates both hashes in place.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id          UUID NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_hash        TEXT NOT NULL UNIQUE,
  refresh_hash       TEXT NOT NULL UNIQUE,
  access_expires_at  TIMESTAMPTZ NOT NULL,
  refresh_expires_at TIMESTAMPTZ NOT NULL,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at       TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS oauth_tokens_user_id_idx ON oauth_tokens (user_id);

-- 4. Writes requested through MCP: a preview creates the row, the commit
--    claims it once. Doubles as the audit trail of what Claude recorded.
CREATE TABLE IF NOT EXISTS mcp_confirmations (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool       TEXT NOT NULL,
  args       JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  error      TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS mcp_confirmations_user_id_idx ON mcp_confirmations (user_id, created_at DESC);

REVOKE ALL ON oauth_clients, oauth_codes, oauth_tokens, mcp_confirmations FROM PUBLIC, anon, authenticated;
GRANT ALL ON oauth_clients, oauth_codes, oauth_tokens, mcp_confirmations TO service_role;
