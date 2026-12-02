-- Owner-only recovery completion after out-of-band member identity verification
-- and a successful provider password reset. Never expose this through the API.
-- Run begin-password-reset.sql BEFORE resetting the provider password.
-- psql -v ON_ERROR_STOP=1 -v member_id=<verified UUID> -f db/finish-password-reset.sql
-- TOTP is not a member requirement. This does not revive old sessions or devices.
UPDATE dime.members SET enabled=true, auth_epoch=auth_epoch+1, mfa_factor_id=NULL
WHERE id=:'member_id'::uuid
RETURNING handle;
-- Require exactly the intended handle in the returned row.
