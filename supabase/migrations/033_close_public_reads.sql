-- Migration 033: the public API key can no longer read anything.
--
-- Completes 032. The dashboard now reads through /api/data, which checks the
-- session and the role, and the public payment pages through server actions
-- that return only what they show. Both use the service_role key.
--
-- Deploy that app version BEFORE applying this.

REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
