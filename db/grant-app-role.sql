-- Run as migration owner after provisioning a LOGIN role named dime_app separately.
-- Passwords belong in the secret manager, never in this script.
GRANT USAGE ON SCHEMA dime TO dime_app;
GRANT SELECT ON dime.members, dime.ledger_entries, dime.ledger_revisions, dime.write_requests, dime.signed_entries TO dime_app;
GRANT INSERT (id, effective_date, payer_id, amount_paisa, description, reporter_id)
  ON dime.ledger_entries TO dime_app;
GRANT UPDATE (effective_date, payer_id, amount_paisa, description, version)
  ON dime.ledger_entries TO dime_app;
GRANT USAGE ON SEQUENCE dime.ledger_entries_sequence_seq TO dime_app;
GRANT INSERT (member_id, operation, request_id, payload_hash), UPDATE (response)
  ON dime.write_requests TO dime_app;
GRANT EXECUTE ON FUNCTION dime.entry_json(dime.ledger_entries) TO dime_app;
GRANT SELECT ON dime.sessions, dime.auth_rate_limits TO dime_app;
GRANT INSERT (id, member_id, client_type, token_hash, expires_at), UPDATE (revoked_at)
  ON dime.sessions TO dime_app;
GRANT INSERT, UPDATE, DELETE ON dime.auth_rate_limits TO dime_app;
GRANT INSERT (auth_epoch, created_at) ON dime.sessions TO dime_app;
REVOKE INSERT, UPDATE ON dime.devices,dime.device_challenges FROM dime_app;
GRANT SELECT ON dime.devices,dime.device_challenges TO dime_app;
GRANT INSERT (id,member_id,public_key,auth_epoch,label,mfa_verified), UPDATE (revoked_at) ON dime.devices TO dime_app;
GRANT INSERT (id,device_id,nonce,expires_at), UPDATE (used_at) ON dime.device_challenges TO dime_app;
GRANT INSERT (authentication_method, device_id) ON dime.sessions TO dime_app;
GRANT INSERT (mfa_verified) ON dime.sessions TO dime_app;

GRANT EXECUTE ON FUNCTION dime.lock_device_member(uuid) TO dime_app;
