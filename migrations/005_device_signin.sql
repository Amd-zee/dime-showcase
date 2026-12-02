ALTER TABLE dime.sessions ADD COLUMN authentication_method text NOT NULL DEFAULT 'password'
  CHECK (authentication_method IN ('password','device'));
CREATE TABLE dime.devices (
  id uuid PRIMARY KEY, member_id uuid NOT NULL REFERENCES dime.members(id),
  public_key text NOT NULL, auth_epoch bigint NOT NULL,
  label text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz
);
ALTER TABLE dime.sessions ADD COLUMN device_id uuid REFERENCES dime.devices(id);
CREATE TABLE dime.device_challenges (
  id uuid PRIMARY KEY, device_id uuid NOT NULL REFERENCES dime.devices(id) ON DELETE CASCADE,
  nonce text NOT NULL, expires_at timestamptz NOT NULL, used_at timestamptz
);
REVOKE ALL ON dime.devices,dime.device_challenges FROM PUBLIC;

CREATE FUNCTION dime.disable_member_devices() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,dime AS $$
BEGIN
  IF (OLD.enabled AND NOT NEW.enabled) OR OLD.auth_epoch <> NEW.auth_epoch THEN
    UPDATE dime.devices SET revoked_at=clock_timestamp() WHERE member_id=NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION dime.disable_member_devices() FROM PUBLIC;
CREATE TRIGGER disable_member_devices AFTER UPDATE ON dime.members FOR EACH ROW EXECUTE FUNCTION dime.disable_member_devices();

CREATE FUNCTION dime.lock_device_member(device uuid) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,dime AS $$
  SELECT m.id FROM dime.members m JOIN dime.devices d ON d.member_id=m.id WHERE d.id=device FOR UPDATE OF m;
$$;
REVOKE ALL ON FUNCTION dime.lock_device_member(uuid) FROM PUBLIC;
