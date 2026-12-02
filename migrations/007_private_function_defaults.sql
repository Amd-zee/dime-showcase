-- PUBLIC EXECUTE is a global built-in function default. A schema-local REVOKE
-- cannot subtract that global grant. Apply this under the actual migration owner.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
