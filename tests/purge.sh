#!/usr/bin/env bash
# maintenance/purge.sql against every migration: it deletes all rows of one organization and no other row, and refuses what it
# cannot delete completely. PostgreSQL runs in a container of its own, without a network.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
work=$(mktemp -d)
name="fp-spreadsheets-purge-$$"
trap 'docker rm -fv "$name" >/dev/null 2>&1 || true; rm -rf -- "$work"' EXIT
fail() { echo "FAIL $*" >&2; exit 1; }
docker run -d --name "$name" --network none --memory 512m -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres" >/dev/null
as() { docker exec -i "$name" psql -X -Atq -v ON_ERROR_STOP=1 -U "$1" -d "${2:-fp_spreadsheets}"; }
# The image starts PostgreSQL once without TCP to prepare it. Only the server that stays listens on TCP.
for _ in $(seq 120); do docker exec "$name" pg_isready -q -h 127.0.0.1 -U postgres && break; sleep 1; done
as postgres postgres <<'SQL'
CREATE ROLE fp_spreadsheets_m LOGIN;
CREATE ROLE fp_spreadsheets_r LOGIN;
CREATE ROLE fp_spreadsheets_purge LOGIN;
CREATE DATABASE fp_spreadsheets OWNER fp_spreadsheets_m;
SQL
as fp_spreadsheets_m <<'SQL'
ALTER DEFAULT PRIVILEGES GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fp_spreadsheets_r;
CREATE TABLE _sqlx_migrations (version bigint PRIMARY KEY);
SQL
for migration in migrations/*.sql; do as fp_spreadsheets_m <"$migration" >/dev/null; done
as fp_spreadsheets_m <maintenance/purge.sql
as fp_spreadsheets_m <<'SQL'
GRANT USAGE ON SCHEMA fp_retained TO fp_spreadsheets_purge;
GRANT EXECUTE ON FUNCTION fp_retained.purge(text, text, text, text) TO fp_spreadsheets_purge;
INSERT INTO fp_retained.spreadsheets_scope (organization, scope_id) VALUES ('org-first', 'scope-first'), ('org-second', 'scope-second');
SQL

# One row or more in every table that is purged. The number tells the identifiers of the two organizations apart.
fill() {
    { printf "\\set org '%s'\n\\set n %s\n" "$1" "$2"; cat <<'SQL'
SELECT format('00000000-0000-4000-800%s-000000000001', :n) AS actor, format('00000000-0000-4000-800%s-000000000002', :n) AS item,
    format('00000000-0000-4000-800%s-000000000003', :n) AS part \gset
BEGIN;
INSERT INTO workbook (organization, actor, id, title, content, revision) VALUES (:'org', :'actor', :'item', 'Test', '{}', 1);
INSERT INTO workbook_revision (organization, actor, workbook_id, revision, title, content) VALUES (:'org', :'actor', :'item', 1, 'Test', '{}');
INSERT INTO workbook_grant (organization, workbook_id, recipient, role) VALUES (:'org', :'item', gen_random_uuid(), 'viewer');
INSERT INTO workbook_group_grant (organization, workbook_id, group_id, role) VALUES (:'org', :'item', 'group', 'viewer');
INSERT INTO workbook_star (organization, workbook_id, actor) VALUES (:'org', :'item', :'actor');
INSERT INTO workbook_edit (organization, workbook_id, revision, actor, delta) VALUES (:'org', :'item', 2, :'actor', '{}');
INSERT INTO workbook_edit_archive (organization, workbook_id, first_revision, last_revision, edits) VALUES (:'org', :'item', 1, 1, '[]');
INSERT INTO workbook_thread (organization, workbook_id, id, sheet, anchor, author, body) VALUES (:'org', :'item', :'part', 'Sheet1', '{}', :'actor', 'Test');
INSERT INTO workbook_reply (organization, workbook_id, thread_id, id, author, body) VALUES (:'org', :'item', :'part', gen_random_uuid(), :'actor', 'Test');
INSERT INTO workbook_presence (organization, workbook_id, actor, selection, expires_at) VALUES (:'org', :'item', :'actor', '{}', now());
INSERT INTO workbook_reading (organization, actor, workbook_id, revision, body) VALUES (:'org', :'actor', :'item', 1, 'body');
INSERT INTO workbook_content (organization, workbook_id, id, actor, stored_by, shared, source, place_revision, revision, state, kind, name, alt, body, mark)
    VALUES (:'org', :'item', :'part', :'actor', :'actor', true, '{}', 1, 1, 'ready', 'table', 'Test', '', '{}', '');
INSERT INTO workbook_upload (organization, actor, id) VALUES (:'org', :'actor', :'part');
INSERT INTO workbook_upload_chunk (organization, actor, upload_id, offset_bytes, body) VALUES (:'org', :'actor', :'part', 0, 'body');
INSERT INTO workbook_mutation (organization, actor, request_id, workbook_id, request_hash, action, response, audit_id) VALUES (:'org', :'actor', gen_random_uuid(), :'item', 'digest', 'create', '{}', gen_random_uuid());
INSERT INTO office_create (organization, actor, request, title, resource) VALUES (:'org', :'actor', gen_random_uuid(), 'Test', :'item');
INSERT INTO office_import (organization, actor, id, name, content_type, title, size) VALUES (:'org', :'actor', :'part', 'a', 'text/plain', 'Test', 1);
INSERT INTO office_import_chunk (organization, actor, id, offset_bytes, body) VALUES (:'org', :'actor', :'part', 0, 'a');
INSERT INTO office_export (organization, actor, id, resource, body) VALUES (:'org', :'actor', :'part', :'item', 'a');
INSERT INTO editor_settings (organization, member) VALUES (:'org', ''), (:'org', :'actor');
INSERT INTO editor_setting_receipt (organization, member, actor, request_id, payload, response) VALUES
    (:'org', '', :'actor', gen_random_uuid(), '{}', '{}'), ('', '', :'actor', gen_random_uuid(), '{}', '{}');
INSERT INTO editor_setting_audit (id, organization, actor, operation) VALUES
    (gen_random_uuid(), :'org', :'actor', 'organization'), (gen_random_uuid(), :'org', :'actor', 'server');
COMMIT;
SQL
    } | as fp_spreadsheets_m
}
# Every row of the application's tables, in a fixed order. pg_dump's random marks are left out.
rows() { docker exec "$name" pg_dump -U fp_spreadsheets_m -d fp_spreadsheets --data-only --inserts --schema=public | grep '^INSERT' | LC_ALL=C sort; }
grant() { as fp_spreadsheets_m <<<"INSERT INTO fp_retained.spreadsheets_purge_grant (plan_hash, organization, scope_id) VALUES ('$1', '$2', '$3')"; }
purge() { as fp_spreadsheets_purge <<<"SELECT fp_retained.purge('$1', '$2', '${4:-org.fuzzypeanut.spreadsheets}', '$3')" 2>&1; }
# refused TEXT COMMAND...: the command fails with the text and no row has changed.
refused() {
    local text=$1 said; shift
    rows >"$work/before"
    if said=$("$@"); then fail "not refused: $text"; fi
    [[ $said == *"$text"* ]] || fail "expected '$text', got: $said"
    rows | cmp -s - "$work/before" || fail "rows changed although it was refused: $text"
}
# The function of a newer file goes over an installed one, and the maintenance login keeps its right to call it.
sed -n '/^CREATE OR REPLACE FUNCTION/,/^\$\$;/p' maintenance/purge.sql >"$work/function.sql"
as fp_spreadsheets_m <"$work/function.sql"
first=$(printf 'a%.0s' {1..43})

fill org-second 2
rows >"$work/second"
fill org-first 1
rows >"$work/both"
# The rows of the first organization reach every table that is purged, or the test would prove nothing about it.
lists=$(sed -n '/purged CONSTANT/,/;/p' maintenance/purge.sql | grep -o "'[a-z_]*'" | tr -d "'")
[[ $(wc -l <<<"$lists") -ge 22 ]] || fail "purge.sql lists only $(wc -l <<<"$lists") tables to purge"
for table in $lists; do
    [[ $(grep -c "^INSERT INTO public.$table " "$work/both") -gt $(grep -c "^INSERT INTO public.$table " "$work/second" || true) ]] \
        || fail "the test puts no row of the first organization into $table; add one to fill"
done

refused 'owner authorization denied' purge "$first" org-first scope-first
grant "$first" org-first scope-first
refused 'owner authorization denied' purge "$first" org-second scope-second
refused 'purge application denied' purge "$first" org-first scope-first org.fuzzypeanut.contacts
refused 'organization must not be empty' purge "$first" '' scope-first
as fp_spreadsheets_m <<<"UPDATE fp_retained.spreadsheets_scope SET held = true WHERE organization = 'org-first'"
refused 'scope held' purge "$first" org-first scope-first
as fp_spreadsheets_m <<<"UPDATE fp_retained.spreadsheets_scope SET held = false"
as fp_spreadsheets_m <<<'CREATE TABLE added_later (id bigint)'
refused 'does not know these tables: added_later' purge "$first" org-first scope-first
as fp_spreadsheets_m <<<'DROP TABLE added_later; ALTER TABLE office_export SET SCHEMA fp_retained'
refused 'misses these tables: office_export' purge "$first" org-first scope-first
as fp_spreadsheets_m <<<'ALTER TABLE fp_retained.office_export SET SCHEMA public'
# A transaction that is writing: the purge does not wait for it.
docker exec "$name" psql -X -q -U fp_spreadsheets_m -d fp_spreadsheets -c "BEGIN; UPDATE workbook SET title = title; SELECT pg_sleep(600)" >/dev/null 2>&1 &
for _ in $(seq 60); do [[ $(as postgres <<<"SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep'") == 1 ]] && break; sleep 1; done
refused 'could not obtain lock on relation "public.workbook"' purge "$first" org-first scope-first
[[ $(as postgres <<<"SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE wait_event = 'PgSleep'") == 1 ]] || fail 'the writing transaction was gone'
wait
runtime() { as fp_spreadsheets_r <<<"SELECT fp_retained.purge('$first', 'org-first', 'org.fuzzypeanut.spreadsheets', 'scope-first')" 2>&1; }
refused 'permission denied for schema fp_retained' runtime
direct() { as fp_spreadsheets_purge <<<'SELECT count(*) FROM editor_setting_audit' 2>&1; }
refused 'permission denied' direct

receipt="fp.retained-purge.v1/deleted/$first"
said=$(purge "$first" org-first scope-first) || fail "the purge failed: $said"
[[ $(tail -n 1 <<<"$said") == "$receipt" ]] || fail "the purge gave no receipt: $said"
[[ $said == *"audit never received 1 of the deleted records"* ]] || fail "no warning about the audit record that was not delivered: $said"
rows >"$work/after"
diff "$work/second" "$work/after" >&2 || fail 'the rows after the purge are not exactly those of the other organization and the server'
# The same plan again gives the same receipt and leaves alone what a later installation has stored.
fill org-first 1
rows >"$work/both"
[[ $(purge "$first" org-first scope-first) == "$receipt" ]] || fail 'the receipt could not be had again'
rows | cmp -s - "$work/both" || fail 'an old plan deleted rows of a later installation'
echo "PASS a purge deletes every row of one organization from $(wc -l <<<"$lists") tables and no other row, and refuses an empty organization, a held scope, a missing authorization, a writing transaction and a table it does not know"
