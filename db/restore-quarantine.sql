-- Run as the migration owner immediately after restoring a backup, BEFORE any API
-- traffic. Rotate SESSION_HMAC_SECRET separately before starting any API instance.
BEGIN;
UPDATE dime.members SET enabled=false, auth_epoch=auth_epoch+1, mfa_factor_id=NULL;
UPDATE dime.sessions SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
UPDATE dime.devices SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL;
DELETE FROM dime.device_challenges;
COMMIT;
-- Validate ledger/revisions, verify each member out of band and complete owner
-- password recovery before enabling them. Never restore old session keys or
-- automatically re-enable users. Member TOTP is not required.
