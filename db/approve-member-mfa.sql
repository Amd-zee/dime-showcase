-- LEGACY ONLY: superseded by the password-only member decision on 27 November 2026.
-- Do not run for member provisioning/recovery; use finish-password-reset.sql.
-- Owner-supervised bootstrap/recovery ONLY, after the member has verified their
-- TOTP factor in Supabase. psql variables are UUIDs, never passwords or TOTP seeds.
-- Install supabase-auth-boundaries.sql first. Repeating with the same factor is safe.
-- psql -v ON_ERROR_STOP=1 -v member_id=<UUID> -v factor_id=<UUID> -f db/approve-member-mfa.sql
BEGIN;
WITH verified AS (
  SELECT id FROM auth.mfa_factors WHERE id=:'factor_id'::uuid
    AND user_id=:'member_id'::uuid AND status::text='verified' AND factor_type='totp'
)
UPDATE dime.members SET mfa_factor_id=(SELECT id FROM verified),enabled=true
WHERE id=:'member_id'::uuid AND EXISTS(SELECT 1 FROM verified)
RETURNING handle;
-- Require exactly the intended handle in the returned row before proceeding.
-- A new factor pin advances auth_epoch; previous device enrollment must be renewed.
COMMIT;
