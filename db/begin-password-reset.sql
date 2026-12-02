-- Run with psql -v ON_ERROR_STOP=1 -v member_id=<verified UUID> as the owner.
WITH resetting AS (
  UPDATE dime.members SET enabled=false, auth_epoch=auth_epoch+1, mfa_factor_id=NULL
  WHERE id=:'member_id'::uuid RETURNING id
)
UPDATE dime.sessions SET revoked_at=clock_timestamp()
WHERE member_id IN (SELECT id FROM resetting) AND revoked_at IS NULL;
