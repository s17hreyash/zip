-- Least-privilege runtime role setup for PostgreSQL (zip_dev, zip_test, production).
-- Safe to run on an EMPTY database AND repeatable after every migration.
-- Grants DML on current AND future migration-created tables/sequences to zip_app,
-- while forbidding UPDATE, DELETE, and TRUNCATE on append-only audit_logs whenever it exists.
--
-- Repeatable command (run as database admin role, e.g. postgres):
--   psql -v ON_ERROR_STOP=1 -v app_password="YOUR_STRONG_PASSWORD" -d "$MIGRATION_DATABASE_URL" -f prisma/sql/setup_app_role.sql
--
-- Note: psql does NOT substitute :'var' inside DO $$ blocks, so role creation/update
-- uses top-level SELECT format(...) \gexec instead. Never commit real passwords.

\if :{?app_password}
\else
  \echo 'ERROR: Missing required psql variable app_password (-v app_password=...)'
  \quit 1
\endif

SELECT format('CREATE ROLE zip_app WITH LOGIN PASSWORD %L', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zip_app')\gexec

SELECT format('ALTER ROLE zip_app WITH LOGIN PASSWORD %L', :'app_password')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zip_app')\gexec

GRANT USAGE ON SCHEMA public TO zip_app;

-- Existing tables & sequences (no-op on an empty database)
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zip_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zip_app;

-- Future tables & sequences created by migrations run as current admin role (e.g. postgres)
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO zip_app;

-- Append-only audit logs: explicitly forbid UPDATE, DELETE, and TRUNCATE when table exists
DO $$
BEGIN
  IF to_regclass('public.audit_logs') IS NOT NULL THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM zip_app;
    GRANT SELECT, INSERT ON TABLE public.audit_logs TO zip_app;
    IF to_regclass('public.audit_logs_id_seq') IS NOT NULL THEN
      GRANT USAGE, SELECT ON SEQUENCE public.audit_logs_id_seq TO zip_app;
    END IF;
  END IF;
END $$;
