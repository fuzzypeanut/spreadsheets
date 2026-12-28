-- The master key of the encrypted recovery drafts that editors keep in the browser. Each installation makes its own
-- here, so recovery works without an operator-provisioned `draftKey` and survives restarts, workload fences and a
-- database restore. It protects copies of content which this database already holds.
-- Two version 4 UUIDs carry 244 bits from the server's cryptographic random source.
CREATE TABLE draft_key (
    only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
    secret bytea NOT NULL CHECK (octet_length(secret) = 32)
);
INSERT INTO draft_key (secret)
VALUES (sha256(uuid_send(gen_random_uuid()) || uuid_send(gen_random_uuid())));

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON draft_key FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT ON draft_key TO %1$I', runtime);
END $$;
