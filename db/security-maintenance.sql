-- Migration/maintenance owner only; retain ledger, revisions and idempotency data.
-- Schedule daily and monitor failures/row counts in the hosting milestone.
BEGIN;
SET LOCAL statement_timeout='30s';
DELETE FROM dime.device_challenges WHERE expires_at < clock_timestamp()-interval '1 day';
DELETE FROM dime.auth_rate_limits WHERE expires_at < clock_timestamp()-interval '1 day';
COMMIT;
