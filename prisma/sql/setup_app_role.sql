-- Least-privilege runtime role setup for PostgreSQL (zip_dev, zip_test, production).
-- Grants DML on current AND future migration-created tables/sequences to zip_app,
-- while forbidding UPDATE, DELETE, and TRUNCATE on append-only audit_logs.
--
-- Note: Pass the password via psql variable `-v app_password=...` (never commit real passwords).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zip_app') THEN
    EXECUTE format('CREATE ROLE zip_app WITH LOGIN PASSWORD %L', :'app_password');
  ELSE
    EXECUTE format('ALTER ROLE zip_app WITH LOGIN PASSWORD %L', :'app_password');
  END IF;
END $$;

GRANT USAGE ON SCHEMA public TO zip_app;

-- Existing tables & sequences
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zip_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zip_app;

-- Future tables & sequences created by migrations run as current admin role (e.g. postgres)
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zip_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO zip_app;

-- Append-only audit logs: explicitly forbid UPDATE, DELETE, and TRUNCATE
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE audit_logs FROM zip_app;
GRANT SELECT, INSERT ON TABLE audit_logs TO zip_app;
GRANT USAGE, SELECT ON SEQUENCE audit_logs_id_seq TO zip_app;
