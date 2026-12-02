-- Only for the disposable compose stack. GoTrue migrations expect this conventional role.
CREATE SCHEMA IF NOT EXISTS auth;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='postgres') THEN CREATE ROLE postgres NOLOGIN; END IF;
END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='dime_local_auth') THEN
    CREATE ROLE dime_local_auth LOGIN;
  END IF;
END $$;
ALTER ROLE dime_local_auth PASSWORD '__GENERATED_AUTH_PASSWORD__';
ALTER SCHEMA auth OWNER TO dime_local_auth;
-- Earlier disposable stacks created auth objects under the migration superuser.
DO $$ DECLARE obj record; BEGIN
  FOR obj IN SELECT relname, relkind FROM pg_class WHERE relnamespace='auth'::regnamespace
      AND relkind IN ('r','p','S','v') ORDER BY (relkind='S') LOOP
    EXECUTE format('ALTER %s auth.%I OWNER TO dime_local_auth',
      CASE obj.relkind WHEN 'S' THEN 'SEQUENCE' WHEN 'v' THEN 'VIEW' ELSE 'TABLE' END, obj.relname);
  END LOOP;
  FOR obj IN SELECT typname FROM pg_type WHERE typnamespace='auth'::regnamespace AND typtype='e' LOOP
    EXECUTE format('ALTER TYPE auth.%I OWNER TO dime_local_auth',obj.typname);
  END LOOP;
END $$;
