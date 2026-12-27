-- One row per layer. Empty organization denotes the server, and empty member denotes an administrative layer.
CREATE TABLE editor_settings (
    organization text NOT NULL,
    member text NOT NULL,
    revision bigint NOT NULL DEFAULT 0 CHECK (revision BETWEEN 0 AND 9007199254740991),
    choices jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(choices) = 'object'),
    PRIMARY KEY (organization, member)
);
INSERT INTO editor_settings (organization, member) VALUES ('','');

CREATE TABLE editor_setting_receipt (
    organization text NOT NULL,
    member text NOT NULL,
    actor uuid NOT NULL,
    request_id uuid NOT NULL,
    payload jsonb NOT NULL,
    response jsonb NOT NULL,
    PRIMARY KEY (organization, member, actor, request_id)
);

CREATE TABLE editor_setting_audit (
    id uuid PRIMARY KEY,
    organization text NOT NULL,
    actor uuid NOT NULL,
    subject uuid,
    operation text NOT NULL CHECK (operation IN ('personal','server','organization','diagnosis')),
    occurred_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    -- The application cannot change or remove a receipt or an audit row it has written.
    EXECUTE format('REVOKE ALL ON editor_settings, editor_setting_receipt, editor_setting_audit FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (revision, choices) ON editor_settings TO %1$I', runtime);
    EXECUTE format('GRANT SELECT, INSERT ON editor_setting_receipt, editor_setting_audit TO %1$I', runtime);
END $$;
