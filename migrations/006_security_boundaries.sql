-- No existing password session or device is silently promoted to MFA assurance.
ALTER TABLE dime.members ADD COLUMN mfa_factor_id uuid;
ALTER TABLE dime.sessions ADD COLUMN mfa_verified boolean NOT NULL DEFAULT false;
ALTER TABLE dime.devices ADD COLUMN mfa_verified boolean NOT NULL DEFAULT false;

CREATE FUNCTION dime.invalidate_changed_factor() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,dime AS $$
BEGIN
  IF NEW.mfa_factor_id IS DISTINCT FROM OLD.mfa_factor_id THEN
    NEW.auth_epoch := greatest(NEW.auth_epoch, OLD.auth_epoch + 1);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION dime.invalidate_changed_factor() FROM PUBLIC;
CREATE TRIGGER invalidate_changed_factor BEFORE UPDATE ON dime.members
FOR EACH ROW EXECUTE FUNCTION dime.invalidate_changed_factor();

-- Schema is private to the API. RLS denies accidental Data API grants; app access
-- remains deliberately shared and authorization is enforced by the API.
DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['members','ledger_entries','ledger_revisions','write_requests',
    'sessions','auth_rate_limits','devices','device_challenges'] LOOP
    EXECUTE format('ALTER TABLE dime.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY app_access ON dime.%I USING (current_user = ''dime_app'') WITH CHECK (current_user = ''dime_app'')', t);
  END LOOP;
END $$;
ALTER VIEW dime.signed_entries SET (security_invoker=true);
REVOKE ALL ON SCHEMA dime FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA dime FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA dime FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA dime REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA dime REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES IN SCHEMA dime REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
CREATE INDEX device_challenges_expiry ON dime.device_challenges(expires_at);
CREATE INDEX device_challenges_device ON dime.device_challenges(device_id);
CREATE INDEX sessions_device ON dime.sessions(device_id);
