CREATE SCHEMA dime;
REVOKE ALL ON SCHEMA dime FROM PUBLIC;

CREATE TABLE dime.members (
  id uuid PRIMARY KEY,
  handle text NOT NULL UNIQUE CHECK (handle IN ('MemberOne', 'MemberTwo')),
  display_name text NOT NULL CHECK (length(btrim(display_name)) > 0),
  enabled boolean NOT NULL DEFAULT true
);

CREATE TABLE dime.ledger_entries (
  id uuid PRIMARY KEY,
  sequence bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  effective_date date NOT NULL CHECK (isfinite(effective_date)),
  payer_id uuid NOT NULL REFERENCES dime.members(id),
  amount_paisa bigint NOT NULL CHECK (amount_paisa > 0),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  reporter_id uuid NOT NULL REFERENCES dime.members(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0)
);
CREATE INDEX ledger_entries_date_sequence ON dime.ledger_entries(effective_date, sequence);

CREATE TABLE dime.ledger_revisions (
  entry_id uuid NOT NULL REFERENCES dime.ledger_entries(id),
  revision integer NOT NULL CHECK (revision > 0),
  editor_id uuid NOT NULL REFERENCES dime.members(id),
  edited_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  changed_fields text[] NOT NULL,
  before_values jsonb,
  after_values jsonb NOT NULL,
  PRIMARY KEY (entry_id, revision)
);

CREATE TABLE dime.write_requests (
  member_id uuid NOT NULL REFERENCES dime.members(id),
  operation text NOT NULL CHECK (operation IN ('create', 'edit')),
  request_id uuid NOT NULL,
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (member_id, operation, request_id)
);

-- The API sets the authenticated actor locally for each write transaction.
-- Clients must never receive database credentials or choose this actor themselves.
CREATE FUNCTION dime.guard_entry() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, dime AS $$
DECLARE actor uuid := nullif(current_setting('dime.actor_id', true), '')::uuid;
BEGIN
  IF actor IS NULL OR NOT EXISTS (SELECT 1 FROM dime.members WHERE id = actor AND enabled) THEN
    RAISE EXCEPTION 'Enabled member required' USING ERRCODE = '42501';
  END IF;
  IF NEW.effective_date > (clock_timestamp() AT TIME ZONE 'Asia/Karachi')::date THEN
    RAISE EXCEPTION 'Future effective date' USING ERRCODE = '22007';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM dime.members WHERE id = NEW.payer_id AND enabled) THEN
    RAISE EXCEPTION 'Enabled payer required' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.reporter_id IS DISTINCT FROM actor OR NEW.version <> 1 THEN
      RAISE EXCEPTION 'Invalid original reporter or version' USING ERRCODE = '23514';
    END IF;
    NEW.created_at := clock_timestamp();
    NEW.updated_at := NEW.created_at;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.sequence IS DISTINCT FROM OLD.sequence
       OR NEW.reporter_id IS DISTINCT FROM OLD.reporter_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Original reporting metadata is immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.version <> OLD.version + 1 THEN
      RAISE EXCEPTION 'Version must advance by one' USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := clock_timestamp();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_entry BEFORE INSERT OR UPDATE ON dime.ledger_entries
FOR EACH ROW EXECUTE FUNCTION dime.guard_entry();

-- Definer rights let the application append history only through this trigger.
CREATE FUNCTION dime.audit_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, dime AS $$
DECLARE previous jsonb := NULL; current_values jsonb; changes text[];
BEGIN
  IF TG_OP = 'UPDATE' THEN previous := dime.entry_json(OLD); END IF;
  current_values := dime.entry_json(NEW);
  SELECT coalesce(array_agg(key ORDER BY key), ARRAY[]::text[]) INTO changes
  FROM jsonb_each(current_values)
  WHERE key IN ('effective_date', 'payer_id', 'amount_paisa', 'description')
    AND (previous IS NULL OR value IS DISTINCT FROM previous -> key);
  INSERT INTO dime.ledger_revisions(entry_id, revision, editor_id, changed_fields, before_values, after_values)
  VALUES (NEW.id, NEW.version, current_setting('dime.actor_id')::uuid, changes, previous, current_values);
  RETURN NEW;
END $$;
CREATE TRIGGER audit_entry AFTER INSERT OR UPDATE ON dime.ledger_entries
FOR EACH ROW EXECUTE FUNCTION dime.audit_entry();

-- Keep bigint values as decimal strings in JSON, including audit snapshots.
CREATE FUNCTION dime.entry_json(e dime.ledger_entries) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, dime AS $$
  SELECT to_jsonb(e) || jsonb_build_object('amount_paisa', e.amount_paisa::text, 'sequence', e.sequence::text)
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA dime FROM PUBLIC;
