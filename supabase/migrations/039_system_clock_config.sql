-- System clock: the time zone the app uses to resolve "today".
-- The clock itself is always the server's; only the zone is configurable.
INSERT INTO configs (key, value)
VALUES ('SYSTEM_CLOCK', '{"timezone": "America/Santo_Domingo"}'::jsonb)
ON CONFLICT (key) DO NOTHING;
