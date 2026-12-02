ALTER TABLE dime.members ADD COLUMN auth_epoch bigint NOT NULL DEFAULT 0;
ALTER TABLE dime.sessions ADD COLUMN auth_epoch bigint NOT NULL DEFAULT 0;
-- Previous Android builds could retain a general bearer for deferred logout.
UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE client_type='android' AND revoked_at IS NULL;
