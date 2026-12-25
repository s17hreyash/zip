-- Run this script as PostgreSQL superuser (e.g. postgres) against each database
-- (zip_dev, zip_test, production) to create the least-privilege application role.
--
-- Replace CHANGE_ME_APP_PASSWORD before running (never commit real passwords).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zip_app') THEN
    CREATE ROLE zip_app WITH LOGIN PASSWORD 'CHANGE_ME_APP_PASSWORD';
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO zip_app;

-- Normal application tables: read/write
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zip_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zip_app;

-- Append-only audit logs: explicitly forbid UPDATE, DELETE, and TRUNCATE
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM zip_app;
GRANT SELECT, INSERT ON TABLE audit_logs TO zip_app;
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO zip_app;
