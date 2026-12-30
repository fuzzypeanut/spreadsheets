-- What other applications show of a workbook (PRD 0101). The service has no calculator, so the editor of a member stores the
-- finished table or picture.
CREATE TABLE workbook_content (
    organization text NOT NULL,
    workbook_id uuid NOT NULL,
    id uuid NOT NULL,
    -- Who chose it, and who stored it last.
    actor uuid NOT NULL,
    stored_by uuid NOT NULL,
    shared boolean NOT NULL,
    -- A range or a chart, and the revision at which its place was last known to be right. An editor that does not know every
    -- change since then leaves the result as it is. It then stays older than the workbook until a person chooses the place again.
    source jsonb NOT NULL,
    place_revision bigint NOT NULL CHECK (place_revision > 0),
    -- The revision that the values belong to.
    revision bigint NOT NULL CHECK (revision > 0),
    state text NOT NULL CHECK (state IN ('ready','large','gone')),
    kind text NOT NULL CHECK (kind IN ('table','picture')),
    name text NOT NULL,
    alt text NOT NULL,
    -- A PNG file, or the table as JSON.
    body bytea CHECK (octet_length(body) BETWEEN 1 AND 2097152),
    bytes integer NOT NULL GENERATED ALWAYS AS (coalesce(octet_length(body),0)) STORED,
    scale double precision NOT NULL DEFAULT 1 CHECK (scale BETWEEN 1 AND 4),
    -- Made by the editor from what it stored, to see whether the same values must be sent again.
    mark text NOT NULL CHECK (length(mark) <= 64),
    taken_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    PRIMARY KEY (organization,id),
    FOREIGN KEY (organization,workbook_id) REFERENCES workbook (organization,id),
    CHECK ((state = 'ready') = (body IS NOT NULL)),
    CHECK (shared = (expires_at IS NULL))
);
CREATE INDEX workbook_content_workbook ON workbook_content (organization,workbook_id);
CREATE INDEX workbook_content_actor ON workbook_content (organization,actor);
CREATE INDEX workbook_content_expires ON workbook_content (expires_at) WHERE expires_at IS NOT NULL;
DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_content FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON workbook_content TO %1$I', runtime);
END $$;
