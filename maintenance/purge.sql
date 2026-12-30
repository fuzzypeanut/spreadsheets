-- Apply once, as Spreadsheets' migration role. The platform's data-owner worker (components/deploy/data-owner/purge.sh) signs
-- the Registry receipt only after this operation has committed. See README.md in this directory.
BEGIN;
CREATE SCHEMA fp_retained;
REVOKE ALL ON SCHEMA fp_retained FROM PUBLIC;

CREATE TABLE fp_retained.spreadsheets_scope (
    organization text NOT NULL CHECK (organization <> ''),
    scope_id text NOT NULL,
    held boolean NOT NULL DEFAULT false,
    retired_at timestamptz,
    PRIMARY KEY (organization, scope_id)
);
CREATE UNIQUE INDEX spreadsheets_one_live_scope ON fp_retained.spreadsheets_scope (organization) WHERE retired_at IS NULL;

CREATE TABLE fp_retained.spreadsheets_purge_grant (
    plan_hash text PRIMARY KEY CHECK (plan_hash ~ '^[A-Za-z0-9_-]{43}$'),
    organization text NOT NULL,
    scope_id text NOT NULL,
    approved_by name NOT NULL DEFAULT session_user,
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    completed_at timestamptz,
    completed_by name,
    FOREIGN KEY (organization, scope_id) REFERENCES fp_retained.spreadsheets_scope
);
REVOKE ALL ON ALL TABLES IN SCHEMA fp_retained FROM PUBLIC;

CREATE OR REPLACE FUNCTION fp_retained.purge(plan text, org text, plugin text, scope text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    -- Every table of Spreadsheets is in exactly one of these lists. A migration that adds a table adds it here too.
    -- Rows that name their organization, in an order that the foreign keys allow.
    purged CONSTANT text[] := ARRAY[
        'workbook_revision', 'workbook_grant', 'workbook_group_grant', 'workbook_star', 'workbook_edit',
        'workbook_edit_archive', 'workbook_reply', 'workbook_thread', 'workbook_presence', 'workbook_reading', 'workbook_content',
        'workbook', 'workbook_mutation', 'workbook_upload_chunk', 'workbook_upload', 'office_import_chunk',
        'office_import', 'office_create', 'office_export', 'editor_settings', 'editor_setting_receipt',
        'editor_setting_audit'];
    -- Rows of the whole installation: the key of the drafts in the browsers, and the applied migrations.
    kept CONSTANT text[] := ARRAY['draft_key', '_sqlx_migrations'];
    known CONSTANT text[] := purged || kept;
    approved fp_retained.spreadsheets_purge_grant%ROWTYPE;
    target fp_retained.spreadsheets_scope%ROWTYPE;
    present text[];
    different text;
    relation text;
    remains boolean;
    undelivered bigint;
BEGIN
    IF plugin IS DISTINCT FROM 'org.fuzzypeanut.spreadsheets' THEN
        RAISE EXCEPTION 'purge application denied';
    END IF;
    -- The empty organization is the server's own level in the tables of the settings.
    IF org IS NULL OR org = '' THEN
        RAISE EXCEPTION 'purge organization must not be empty';
    END IF;

    SELECT * INTO approved FROM fp_retained.spreadsheets_purge_grant WHERE plan_hash = plan FOR UPDATE;
    IF NOT FOUND OR (approved.organization, approved.scope_id) IS DISTINCT FROM (org, scope) THEN
        RAISE EXCEPTION 'purge scope or owner authorization denied';
    END IF;

    SELECT * INTO STRICT target FROM fp_retained.spreadsheets_scope WHERE organization = org AND scope_id = scope FOR UPDATE;
    IF approved.completed_at IS NOT NULL THEN
        -- A receipt lost after the commit can be had again, without touching data of a later scope.
        RETURN 'fp.retained-purge.v1/deleted/' || plan;
    END IF;
    IF target.held OR target.retired_at IS NOT NULL THEN
        RAISE EXCEPTION 'scope held or already retired';
    END IF;

    SELECT coalesce(array_agg(c.relname::text), '{}') INTO present FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'f', 'm');
    SELECT string_agg(name, ', ' ORDER BY name) INTO different FROM unnest(present) name WHERE name <> ALL (known);
    IF different IS NOT NULL THEN
        RAISE EXCEPTION 'purge does not know these tables: %', different;
    END IF;
    SELECT string_agg(name, ', ' ORDER BY name) INTO different FROM unnest(known) name WHERE name <> ALL (present);
    IF different IS NOT NULL THEN
        RAISE EXCEPTION 'purge misses these tables: %', different;
    END IF;

    -- The Registry's withdrawal and cleanup come before the owner's authorization. Fail, to be tried again, when another
    -- transaction is writing. The locks are held through the commit.
    FOREACH relation IN ARRAY purged LOOP
        EXECUTE format('LOCK TABLE public.%I IN SHARE ROW EXCLUSIVE MODE NOWAIT', relation);
    END LOOP;

    SELECT count(*) INTO undelivered FROM public.workbook_mutation WHERE organization = org AND audit_delivered_at IS NULL;
    IF undelivered > 0 THEN
        RAISE WARNING 'the platform''s audit never received % of the deleted records', undelivered;
    END IF;

    -- The stored answers to writes of the server's settings name no organization, only the administrator. The audit says
    -- who wrote them as a member of this organization. One who is a member of another organization too loses only the exact
    -- retry of such a write.
    DELETE FROM public.editor_setting_receipt WHERE organization = ''
        AND actor IN (SELECT actor FROM public.editor_setting_audit WHERE organization = org AND operation = 'server');
    FOREACH relation IN ARRAY purged LOOP
        EXECUTE format('DELETE FROM public.%I WHERE organization = $1', relation) USING org;
    END LOOP;
    FOREACH relation IN ARRAY purged LOOP
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE organization = $1)', relation) INTO remains USING org;
        IF remains THEN RAISE EXCEPTION 'purge did not remove the complete scope: %', relation; END IF;
    END LOOP;

    UPDATE fp_retained.spreadsheets_scope SET retired_at = clock_timestamp() WHERE organization = org AND scope_id = scope;
    UPDATE fp_retained.spreadsheets_purge_grant SET completed_at = clock_timestamp(), completed_by = session_user WHERE plan_hash = plan;
    RETURN 'fp.retained-purge.v1/deleted/' || plan;
END;
$$;
REVOKE ALL ON FUNCTION fp_retained.purge(text, text, text, text) FROM PUBLIC;
COMMIT;
