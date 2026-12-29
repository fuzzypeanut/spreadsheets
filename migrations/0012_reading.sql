-- The encoded form of a workbook that one member reads in parts. All parts come from the same revision, and the service
-- does not build the workbook again for each part. A row is made only for content which that member may read, and every
-- part checks the member's access again.
CREATE TABLE workbook_reading (
    organization text NOT NULL,
    actor uuid NOT NULL,
    workbook_id uuid NOT NULL,
    revision bigint NOT NULL,
    body bytea NOT NULL CHECK (octet_length(body) BETWEEN 1 AND 33554432),
    expires_at timestamptz NOT NULL DEFAULT now() + interval '10 minutes',
    PRIMARY KEY (organization,actor,workbook_id,revision),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id)
);
-- Stored without compression, so that a part is read without the rest.
ALTER TABLE workbook_reading ALTER COLUMN body SET STORAGE EXTERNAL;
CREATE INDEX workbook_reading_expiration ON workbook_reading (expires_at);
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_reading FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (expires_at), DELETE ON workbook_reading TO %1$I', runtime);
END $$;
