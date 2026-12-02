CREATE TABLE dime.sessions (
  id uuid PRIMARY KEY,
  member_id uuid NOT NULL REFERENCES dime.members(id),
  client_type text NOT NULL CHECK (client_type IN ('web', 'android')),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  revoked_at timestamptz
);
CREATE INDEX sessions_member_created ON dime.sessions(member_id, created_at DESC);
CREATE INDEX sessions_expiry ON dime.sessions(expires_at);

CREATE TABLE dime.auth_rate_limits (
  throttle_key text PRIMARY KEY CHECK (throttle_key ~ '^[0-9a-f]{64}$'),
  attempts integer NOT NULL CHECK (attempts > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_rate_limits_expiry ON dime.auth_rate_limits(expires_at);
REVOKE ALL ON dime.sessions, dime.auth_rate_limits FROM PUBLIC;
