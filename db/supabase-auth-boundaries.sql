-- Hosting prerequisite: install as the migration owner in the SAME Supabase
-- database that contains auth.users, auth.mfa_factors and dime.members.
-- This is intentionally separate from portable migrations for split local fixtures.
BEGIN;
CREATE OR REPLACE FUNCTION dime.invalidate_provider_password() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,dime AS $$
BEGIN
  IF OLD.encrypted_password IS DISTINCT FROM NEW.encrypted_password THEN
    UPDATE dime.members SET enabled=false,auth_epoch=auth_epoch+1,mfa_factor_id=NULL WHERE id=NEW.id;
    UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE member_id=NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION dime.invalidate_provider_factor() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,dime AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW.status::text <> 'verified' THEN
    UPDATE dime.members SET enabled=false,auth_epoch=auth_epoch+1,mfa_factor_id=NULL
      WHERE id=OLD.user_id AND mfa_factor_id=OLD.id;
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION dime.invalidate_provider_password(),dime.invalidate_provider_factor() FROM PUBLIC;
DROP TRIGGER IF EXISTS dime_password_changed ON auth.users;
CREATE TRIGGER dime_password_changed AFTER UPDATE OF encrypted_password ON auth.users
FOR EACH ROW EXECUTE FUNCTION dime.invalidate_provider_password();
DROP TRIGGER IF EXISTS dime_factor_changed ON auth.mfa_factors;
CREATE TRIGGER dime_factor_changed AFTER UPDATE OF status OR DELETE ON auth.mfa_factors
FOR EACH ROW EXECUTE FUNCTION dime.invalidate_provider_factor();
COMMIT;
