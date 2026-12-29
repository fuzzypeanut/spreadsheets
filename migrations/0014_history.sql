-- The newest state of a workbook is only in workbook and the edits after its checkpoint. workbook_revision has the earlier
-- checkpoints that the history keeps, each with the block of edits that follows it.
ALTER TABLE workbook
    -- When and by whom the checkpoint was made. NULL is a state from before these columns, which has its own copy.
    ADD COLUMN checkpoint_at timestamptz,
    ADD COLUMN checkpoint_by uuid,
    -- The members with edits since the last copy.
    ADD COLUMN unkept uuid[] NOT NULL DEFAULT '{}',
    -- The cells that edits replaced or removed since then.
    ADD COLUMN replaced integer NOT NULL DEFAULT 0,
    -- The stored bytes of its copies of each kind.
    ADD COLUMN history_bytes bigint[] NOT NULL DEFAULT '{0,0,0}';
ALTER TABLE workbook_revision
    -- 1: after an interval. 2: before a member changes the work of another one. 3: before a large change.
    ADD COLUMN kind smallint NOT NULL DEFAULT 1 CHECK (kind BETWEEN 1 AND 3),
    ADD COLUMN kept_at timestamptz NOT NULL DEFAULT now(),
    -- The stored bytes of the copy and of the edits that follow it.
    ADD COLUMN bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE workbook_edit_archive
    -- The checkpoint that a block of edits follows. Without a value it is the revision before the block.
    ADD COLUMN base bigint,
    -- A large edit is a block of its own. It is here and not in EDITS, which is then empty.
    ADD COLUMN actor uuid,
    ADD COLUMN delta jsonb,
    ADD COLUMN delta_bytes integer,
    ADD COLUMN changed_at timestamptz;
CREATE OR REPLACE VIEW workbook_edit_history AS
    SELECT organization,workbook_id,revision,actor,delta,changed_at FROM workbook_edit
    UNION ALL
    SELECT organization,workbook_id,first_revision,actor,delta,changed_at FROM workbook_edit_archive WHERE delta IS NOT NULL
    UNION ALL
    SELECT a.organization,a.workbook_id,e.revision,e.actor,e.delta,e.changed_at
    FROM workbook_edit_archive a CROSS JOIN LATERAL jsonb_to_recordset(a.edits)
        AS e(revision bigint,actor uuid,delta jsonb,changed_at timestamptz);
CREATE OR REPLACE FUNCTION workbook_edit_range(tenant text, book uuid, after_revision bigint, through_revision bigint)
RETURNS TABLE(revision bigint,actor uuid,delta jsonb,changed_at timestamptz)
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
    SELECT e.revision,e.actor,e.delta,e.changed_at FROM public.workbook_edit e
    WHERE e.organization=tenant AND e.workbook_id=book AND e.revision>after_revision AND e.revision<=through_revision
    UNION ALL
    SELECT a.first_revision,a.actor,a.delta,a.changed_at FROM public.workbook_edit_archive a
    WHERE a.organization=tenant AND a.workbook_id=book AND a.delta IS NOT NULL
      AND a.last_revision>after_revision AND a.first_revision<=through_revision
    UNION ALL
    SELECT e.revision,e.actor,e.delta,e.changed_at
    FROM public.workbook_edit_archive a CROSS JOIN LATERAL jsonb_to_recordset(a.edits)
      AS e(revision bigint,actor uuid,delta jsonb,changed_at timestamptz)
    WHERE a.organization=tenant AND a.workbook_id=book
      AND a.last_revision>after_revision AND a.first_revision<=through_revision
      AND e.revision>after_revision AND e.revision<=through_revision
$$;
UPDATE workbook_revision r SET bytes=pg_column_size(content)+(
    SELECT coalesce(sum(pg_column_size(a.edits)),0) FROM workbook_edit_archive a
    WHERE (a.organization,a.workbook_id,a.first_revision-1)=(r.organization,r.workbook_id,r.revision));
UPDATE workbook w SET history_bytes[1]=r.bytes FROM (
    SELECT organization,actor,workbook_id,sum(bytes)::bigint AS bytes
    FROM workbook_revision GROUP BY organization,actor,workbook_id
) r WHERE (w.organization,w.actor,w.id)=(r.organization,r.actor,r.workbook_id);

CREATE VIEW workbook_snapshot AS
    SELECT organization,actor,workbook_id,revision,content,content_bytes,changed_at,coalesce(changed_by,actor) AS changed_by
    FROM workbook_revision
    UNION ALL
    SELECT organization,actor,id,checkpoint_revision,content,content_bytes,coalesce(checkpoint_at,updated_at),coalesce(checkpoint_by,actor)
    FROM workbook w
    WHERE NOT EXISTS (SELECT FROM workbook_revision r
        WHERE (r.organization,r.actor,r.workbook_id,r.revision)=(w.organization,w.actor,w.id,w.checkpoint_revision));

-- The bytes for each kind of copies of a workbook: 1 GiB, or a quarter of what the copies of its owner have left of 20 GiB.
-- So no workbook takes the last part, and every one has at least 64 MiB.
CREATE FUNCTION history_share(tenant text, target uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
    SELECT greatest(67108864, least(1073741824, (21474836480 -
        (SELECT sum(o.history_bytes[1]+o.history_bytes[2]+o.history_bytes[3]) FROM workbook o
         WHERE (o.organization,o.actor)=(d.organization,d.actor))) / 4))::bigint
    FROM workbook d WHERE d.organization=tenant AND d.id=target
$$;

-- Removes the oldest copies of one kind until NEED bytes are free, and returns the bytes. Copies from before a large change
-- are removed only after 30 days. When not enough can go, all copies stay and the answer is NULL. Only the functions below
-- call it. The application itself may not delete copies.
CREATE FUNCTION remove_workbook_copies(tenant text, target uuid, reason smallint, need bigint) RETURNS bigint
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    last bigint;
    freed bigint;
BEGIN
    IF need <= 0 THEN RETURN 0; END IF;
    SELECT o.revision INTO last FROM (
        SELECT r.revision,sum(r.bytes) OVER (ORDER BY r.revision) AS total FROM workbook_revision r
        WHERE r.organization=tenant AND r.workbook_id=target AND r.kind=reason
          AND (r.kind < 3 OR r.kept_at < now() - interval '30 days')
    ) o WHERE o.total >= need ORDER BY o.revision LIMIT 1;
    IF last IS NULL THEN RETURN NULL; END IF;
    WITH gone AS (
        DELETE FROM workbook_revision r
        WHERE r.organization=tenant AND r.workbook_id=target AND r.kind=reason
          AND (r.kind < 3 OR r.kept_at < now() - interval '30 days') AND r.revision <= last
        RETURNING r.bytes
    ) SELECT sum(bytes) INTO freed FROM gone;
    UPDATE workbook SET history_bytes[reason]=history_bytes[reason]-freed WHERE organization=tenant AND id=target;
    RETURN freed;
END $$;

-- Copies the checkpoint of a workbook into its history and returns whether the history has it. The oldest copy gives way to
-- a new one of the same kind. A copy from before a large change stays for 30 days, so no member can push out the history with
-- many large changes. A new copy removes no more than it needs, so an earlier, larger history is not cut down.
CREATE FUNCTION keep_workbook(tenant text, target uuid, reason smallint) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    w record;
    kept record;
BEGIN
    SELECT actor,checkpoint_revision AS base,revision>checkpoint_revision AS edited,content,
           pg_column_size(content)::bigint AS bytes,history_bytes[reason] AS used
      INTO w FROM workbook WHERE organization=tenant AND id=target AND deleted_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    SELECT r.kind,r.bytes INTO kept FROM workbook_revision r
        WHERE organization=tenant AND actor=w.actor AND workbook_id=target AND revision=w.base;
    IF FOUND THEN
        -- The copy now also serves the stronger reason, when that has space.
        IF kept.kind < reason AND w.used + kept.bytes <= history_share(tenant, target) THEN
            UPDATE workbook_revision SET kind=reason,kept_at=now()
                WHERE organization=tenant AND actor=w.actor AND workbook_id=target AND revision=w.base;
            UPDATE workbook SET history_bytes[reason]=history_bytes[reason]+kept.bytes,
                history_bytes[kept.kind]=history_bytes[kept.kind]-kept.bytes WHERE organization=tenant AND id=target;
        END IF;
        RETURN true;
    END IF;
    -- Changing back and forth adds no copies. Equal contents have equal sizes, which are known without reading them.
    IF NOT w.edited AND EXISTS (SELECT FROM (
            SELECT content FROM workbook_revision
            WHERE organization=tenant AND actor=w.actor AND workbook_id=target ORDER BY revision DESC LIMIT 100
        ) r WHERE pg_column_size(r.content)=w.bytes AND r.content=w.content) THEN
        RETURN true;
    END IF;
    IF remove_workbook_copies(tenant, target, reason,
            least(w.bytes, w.used + w.bytes - history_share(tenant, target))) IS NULL THEN
        RETURN false;
    END IF;
    INSERT INTO workbook_revision (organization,actor,workbook_id,revision,title,content,changed_at,changed_by,kind,bytes)
        SELECT organization,actor,id,checkpoint_revision,coalesce(content->>'title',title),content,
            coalesce(checkpoint_at,updated_at),coalesce(checkpoint_by,actor),reason,w.bytes
        FROM workbook WHERE organization=tenant AND id=target;
    UPDATE workbook SET history_bytes[reason]=history_bytes[reason]+w.bytes WHERE organization=tenant AND id=target;
    RETURN true;
END $$;

-- Joins the edits after a checkpoint into blocks when the next checkpoint is made. When the checkpoint is a copy in the
-- history, the blocks stay with it and count with it. The newest 16 MiB of blocks stay also without a copy, so that open
-- editors can catch up. Joining takes about 200 times the length of the text in memory. So a block joins at most 256 KiB, and a
-- larger edit is copied as it is.
CREATE FUNCTION archive_workbook_edits(tenant text, target uuid, base bigint, through bigint) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
    size bigint;
    copy smallint;
    used bigint;
    edit record;
    first bigint := base + 1;
    next bigint := base + 1;
    total bigint := 0;
BEGIN
    -- The caller holds this lock. Other callers wait here.
    PERFORM FROM workbook WHERE organization=tenant AND id=target FOR UPDATE;
    -- The last row stands for the end.
    FOR edit IN SELECT revision,delta_bytes FROM workbook_edit
        WHERE organization=tenant AND workbook_id=target AND revision>archive_workbook_edits.base AND revision<=through
        UNION ALL SELECT through+1,NULL ORDER BY revision
    LOOP
        IF edit.revision <> next THEN RAISE EXCEPTION 'The edits after a checkpoint are not complete.'; END IF;
        IF edit.revision > first AND (edit.delta_bytes IS NULL OR total+edit.delta_bytes > 262144) THEN
            INSERT INTO workbook_edit_archive (organization,workbook_id,base,first_revision,last_revision,edits)
                SELECT tenant,target,archive_workbook_edits.base,first,next-1,
                    jsonb_agg(jsonb_build_object('revision',revision,'actor',actor,'delta',delta,'changed_at',changed_at) ORDER BY revision)
                FROM workbook_edit WHERE organization=tenant AND workbook_id=target AND revision>=first AND revision<next;
            first := next;
            total := 0;
        END IF;
        IF edit.delta_bytes > 262144 THEN
            INSERT INTO workbook_edit_archive (organization,workbook_id,base,first_revision,last_revision,edits,actor,delta,delta_bytes,changed_at)
                SELECT tenant,target,archive_workbook_edits.base,revision,revision,'[]',actor,delta,delta_bytes,changed_at
                FROM workbook_edit WHERE organization=tenant AND workbook_id=target AND revision=next;
            first := next+1;
        ELSE
            total := total+edit.delta_bytes;
        END IF;
        next := next+1;
    END LOOP;
    DELETE FROM workbook_edit WHERE organization=tenant AND workbook_id=target
        AND revision>archive_workbook_edits.base AND revision<=through;
    SELECT sum(pg_column_size(edits)+coalesce(pg_column_size(delta),0)) INTO size FROM workbook_edit_archive
        WHERE organization=tenant AND workbook_id=target AND first_revision>archive_workbook_edits.base AND last_revision<=through;
    UPDATE workbook_revision SET bytes=bytes+size
        WHERE organization=tenant AND workbook_id=target AND revision=archive_workbook_edits.base RETURNING kind INTO copy;
    IF FOUND THEN
        UPDATE workbook SET history_bytes[copy]=history_bytes[copy]+size WHERE organization=tenant AND id=target
            RETURNING history_bytes[copy] INTO used;
        -- The blocks need their space too. A copy that must stay can go over the share by them.
        PERFORM remove_workbook_copies(tenant, target, copy, least(size, used - history_share(tenant, target)));
    END IF;
    DELETE FROM workbook_edit_archive a USING (
        SELECT last_revision,sum(b.bytes) OVER (ORDER BY last_revision DESC) - b.bytes AS newer FROM (
            SELECT last_revision,pg_column_size(edits)+coalesce(pg_column_size(delta),0) AS bytes
            FROM workbook_edit_archive WHERE organization=tenant AND workbook_id=target
        ) b
    ) o WHERE a.organization=tenant AND a.workbook_id=target AND a.last_revision=o.last_revision AND o.newer >= 16777216
        AND NOT EXISTS (SELECT FROM workbook_revision r
            WHERE (r.organization,r.workbook_id,r.revision)=(a.organization,a.workbook_id,coalesce(a.base,a.first_revision-1)));
END $$;

DO $$
DECLARE
    -- The runtime role: <database>_r when the deployment controller provisioned the database (PRD 0031),
    -- otherwise <database>_runtime for a database the operator provisioned with provision-db.sh.
    runtime name := coalesce((SELECT rolname FROM pg_roles WHERE rolname = current_database() || '_r'),
                             current_database() || '_runtime');
BEGIN
    EXECUTE format('REVOKE ALL ON workbook_snapshot FROM PUBLIC, %1$I', runtime);
    EXECUTE format('GRANT SELECT ON workbook_snapshot TO %1$I', runtime);
    REVOKE ALL ON FUNCTION history_share(text, uuid), remove_workbook_copies(text, uuid, smallint, bigint),
        keep_workbook(text, uuid, smallint), archive_workbook_edits(text, uuid, bigint, bigint) FROM PUBLIC;
    EXECUTE format('GRANT EXECUTE ON FUNCTION history_share(text, uuid), keep_workbook(text, uuid, smallint), archive_workbook_edits(text, uuid, bigint, bigint) TO %1$I', runtime);
END $$;
