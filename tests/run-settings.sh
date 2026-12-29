#!/usr/bin/env bash
set -euo pipefail
tests=$(cd "$(dirname "$0")" && pwd)
cd "${FP_PLATFORM_DIR:?Set FP_PLATFORM_DIR to the pinned platform}"
root=$(mktemp -d /tmp/fp-spreadsheets-test.XXXXXXXX)
project="fp-spreadsheets-$(basename "$root" | cut -d . -f 2 | tr '[:upper:]' '[:lower:]')"
export FP_SECRETS_DIR="$root"
postgres=postgres@sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328
python=python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7
authorization=${FP_TEST_AUTHORIZATION_IMAGE:-fuzzypeanut-authorization:controlled-0004}
spreadsheets=${FP_TEST_SPREADSHEETS_IMAGE:-fuzzypeanut-spreadsheets:implementation}
compose() { docker compose -p "$project" -f components/deploy/compose.yaml -f components/deploy/tests/compose.test.yaml "$@"; }
cleanup() {
    docker rm -f "$project-spreadsheets" "$project-second" "$project-audit" "$project-authorization" >/dev/null 2>&1 || true
    compose down --volumes >/dev/null 2>&1 || true
    docker run --rm --network none -v "$root:/fixture" --entrypoint sh "$postgres" -ec 'find /fixture -mindepth 1 -delete'
    rmdir "$root"
}
trap cleanup EXIT
docker run --rm --network none -v "$root:/fixtures" -v "$PWD/components/deploy/tests:/tests:ro" \
    --entrypoint sh "$postgres" /tests/make-fixtures.sh
target=()
fixture() {
    docker run --rm --network "${project}_postgres" --user 999:999 "${target[@]}" -v "$root/client:/fixture" \
        -v "$tests:/tests:ro" "$python" python -B "/tests/${script:-settings}.py" "$@"
}
database() {
    compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
        psql -X -v ON_ERROR_STOP=1 -d fp_spreadsheets -At'
}
compose up -d --wait postgres
fixture prepare
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    sh /etc/fp/provision-db.sh authorization /fixture/first-migration /fixture/first-runtime >/dev/null
    sh /etc/fp/provision-db.sh spreadsheets /fixture/second-migration /fixture/second-runtime application >/dev/null'
run_authority() {
    docker run --rm --network "${project}_postgres" --user 999:999 -v "$root/client:/fixture:ro" \
        -e FP_DATABASE_URL_FILE=/fixture/authorization-migration "$authorization" "$@"
}
run_authority migrate
run_authority workload-key admit spreadsheets-test fixture-issuer /fixture/issuer.pub
run_authority workload-key admit spreadsheets-test "fp.workload.$(printf '%064d' 0)" /fixture/readiness.pub
for org in org-first org-second; do run_authority install-policy spreadsheets-test "$org" 0 "/fixture/policy-$org"; done
docker run -d --name "$project-authorization" --network "${project}_postgres" --network-alias fp-client \
    --user 999:999 -v "$root/client:/run/fp:ro" -v "$root/client:/fixture:ro" -e FP_DATABASE_URL_FILE=/run/fp/authorization-runtime \
    -e FP_DELEGATION_ISSUER=fixture-issuer -e FP_SETTINGS_GATEWAY_ISSUER=admin-gateway -e FP_SETTINGS_ADMIN_ORGANIZATION=org-first \
    -e FP_WORKLOAD_TRUST_FILE=/run/fp/trust -e FP_INSTALLATION_CEILING_FILE=/run/fp/ceiling \
    "$authorization" >/dev/null
docker run --rm --network "${project}_postgres" -v "$root/client:/fixture:ro" \
    -e FP_DATABASE_URL_FILE=/fixture/spreadsheets-migration "$spreadsheets" migrate
# The memory that the manifest declares. A service that takes more is stopped, and the next step fails.
docker run -d --name "$project-spreadsheets" --memory 384m --memory-swap 384m --network "${project}_postgres" --network-alias client \
    --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" -v "$root/client:/fixture:ro" "$spreadsheets" >/dev/null
fixture crud || { docker logs "$project-spreadsheets"; docker logs "$project-authorization"; exit 1; }
script=content fixture prepare
for role in viewer commenter; do
    echo "INSERT INTO workbook_grant SELECT organization, id, '46de3c9a-04d8-41ce-a54e-dde67e4dcbac', '$role' FROM workbook
        WHERE title='Shared' ON CONFLICT (organization, workbook_id, recipient) DO UPDATE SET role=excluded.role" | database >/dev/null
    script=content fixture readers "$role"
done
# Locks the table until $1 requests wait for it, and for $2 more seconds. It returns when the lock is there.
hold() {
    database <<SQL &
BEGIN;
LOCK TABLE workbook;
DO \$\$ BEGIN
    FOR half_second IN 1..120 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN (SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock') >= $1;
        PERFORM pg_sleep(0.5);
    END LOOP;
END \$\$;
SELECT 'waiting ' || count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock';
DO \$\$ BEGIN PERFORM pg_sleep($2); END \$\$;
COMMIT;
SQL
    lock=$!
    until [[ $(database <<<"SELECT count(*) FROM pg_locks WHERE relation='workbook'::regclass AND mode='AccessExclusiveLock' AND granted") == 1 ]]; do sleep 0.3; done
}
# Longer than the service waits for a lock.
hold 1 13 >/dev/null
script=content fixture locked
wait "$lock"
echo "PASS a request that waits long for a lock is refused for now"
# Clients leave while their statements wait for a lock, which then ends in an error. All connections must work afterwards.
abandoned() {
    hold 8 "$1"
    script=content fixture abandoned
    wait "$lock"
}
abandoned 12 | grep -Fx 'waiting 8'
sleep 2
abandoned 0 | grep -Fx 'waiting 8'
echo "PASS all database connections work again after requests that nobody waited for"
# The database stops while a request waits in it, and goes on later.
hold 1 8 >/dev/null
script=content fixture stopped &
stopped=$!
until [[ $(database <<<"SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'") == 1 ]]; do sleep 0.3; done
docker pause "$project-postgres-1" >/dev/null
ended=0
wait "$stopped" || ended=$?
docker unpause "$project-postgres-1" >/dev/null
wait "$lock"
[[ $ended == 0 ]]
sleep 2
abandoned 0 | grep -Fx 'waiting 8'
echo "PASS a request ends when the database does not answer, and the service works again afterwards"
# While the service finds out about groups, it holds no lock on the content.
grouped() {
    database <<SQL &
BEGIN;
LOCK TABLE workbook_group_grant;
DO \$\$ BEGIN
    FOR half_second IN 1..60 LOOP
        PERFORM pg_stat_clear_snapshot();
        EXIT WHEN EXISTS (SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock');
        PERFORM pg_sleep(0.5);
    END LOOP;
END \$\$;
SELECT 'waiting ' || count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock';
SELECT 'locked ' || (SELECT count(*) FROM workbook WHERE title='Shared') - (SELECT count(*) FROM (SELECT id FROM workbook WHERE title='Shared' FOR UPDATE SKIP LOCKED) free);
COMMIT;
SQL
    local lock=$!
    sleep 2
    script=content fixture star
    wait "$lock"
}
found=$(grouped)
[[ $found == *"waiting 1"*"locked 0"* ]] || { echo "$found"; exit 1; }
echo "PASS no lock on a workbook waits for the groups of a member"
database >/dev/null <<<"INSERT INTO workbook_group_grant (organization,workbook_id,group_id,role) SELECT organization, id, 'group-' || n, 'viewer' FROM workbook, generate_series(1,200) n WHERE title='Shared'"
script=content fixture groups
database >/dev/null <<<"DELETE FROM workbook_group_grant WHERE group_id LIKE 'group-%'"
script=limits fixture
# Connections and buffers give the memory back.
sleep 2
docker stats --no-stream --format '{{.MemUsage}}' "$project-spreadsheets" | awk '{ used=$1; sub(/MiB$/,"",used); exit !($1 ~ /MiB$/ && used+0 < 64) }' ||
    { docker stats --no-stream "$project-spreadsheets"; exit 1; }
echo "PASS the service gives the memory of large requests back"
# PostgreSQL serves all applications. When one of its processes runs out of memory, it ends the connections of all of them.
! docker logs "$project-postgres-1" 2>&1 | grep 'terminated by signal' || exit 1
echo "PASS PostgreSQL has enough memory for large contents saved at the same time"
database >/dev/null <<<"INSERT INTO workbook_upload (organization,actor,id,updated_at) SELECT 'org-first', gen_random_uuid(), gen_random_uuid(), now() - age
    FROM unnest(ARRAY[interval '2 days', interval '1 hour']) age"
docker restart "$project-spreadsheets" >/dev/null
fixture persisted
for _ in $(seq 10); do [[ $(database <<<"SELECT count(*) FROM workbook_upload WHERE updated_at < now() - interval '30 minutes'") == 1 ]] && break; sleep 1; done
[[ $(database <<<"SELECT count(*) FROM workbook_upload WHERE updated_at < now() - interval '30 minutes'") == 1 ]]
echo "PASS an upload that nobody finished is removed after a day"
# A successful diagnosis writes one content-free receipt. Denials add none.
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    psql -X -v ON_ERROR_STOP=1 -d fp_spreadsheets -At' <<'SQL' | grep -Fx '1|1'
SELECT count(*), count(*) FILTER (WHERE actor='bffffa2f-48e8-4113-9d7c-d0c24c34b64e'
    AND subject=actor AND organization='org-first' AND occurred_at IS NOT NULL)
FROM editor_setting_audit WHERE operation='diagnosis';
SQL
echo "PASS only the authorized diagnosis recorded its actor, subject, organization and time"
compose exec -T postgres sh -ec 'export PGUSER=postgres PGPASSWORD="$(cat /run/fp/admin-password)"
    psql -X -v ON_ERROR_STOP=1 -d fp_spreadsheets -At' <<'SQL' | grep -Fx 'f|f|t'
SELECT has_table_privilege(runtime, 'editor_setting_audit', 'UPDATE, DELETE, TRUNCATE'),
       has_table_privilege(runtime, 'editor_setting_receipt', 'UPDATE, DELETE, TRUNCATE'),
       has_table_privilege(runtime, 'editor_setting_audit', 'INSERT')
FROM (SELECT rolname AS runtime FROM pg_roles WHERE rolname IN ('fp_spreadsheets_r', 'fp_spreadsheets_runtime')) roles;
SQL
echo "PASS the application cannot change its settings receipts or audit rows"
# One record that Audit never takes does not hold back the later ones.
script=content fixture audited
docker run -d --name "$project-audit" --memory 128m --network "container:$project-authorization" --user 999:999 -v "$root/client:/fixture:ro" \
    -v "$tests:/tests:ro" "$python" python -B /tests/content.py audit >/dev/null
docker restart "$project-spreadsheets" >/dev/null
undelivered="SELECT count(*) FROM workbook_mutation WHERE organization='org-first' AND audit_delivered_at IS NULL"
for _ in $(seq 60); do [[ $(database <<<"$undelivered") == 1 ]] && break; sleep 1; done
[[ $(database <<<"$undelivered") == 1 ]] || { docker logs --tail 5 "$project-spreadsheets"; docker logs --tail 5 "$project-audit"; exit 1; }
echo "PASS a record that Audit refuses does not hold back the later ones"

# A second deployment for another organization, on the same database. The fixture reaches it under the certificate's name.
docker run -d --name "$project-second" --network "${project}_postgres" \
    --read-only --cap-drop ALL --security-opt no-new-privileges -v "$root/client:/run/fp/workload:ro" \
    -v "$root/client/application-second.json:/run/fp/workload/application.json:ro" -v "$root/client:/fixture:ro" "$spreadsheets" >/dev/null
second=$(docker inspect --format "{{(index .NetworkSettings.Networks \"${project}_postgres\").IPAddress}}" "$project-second")
fixture two-organizations first
target=(--add-host "client:$second")
fixture two-organizations second || { docker logs "$project-second"; exit 1; }
target=()
fixture two-organizations after

# Validate only the synthetic settings transcript. Keep service keys out of this container.
docker run --rm -i -v "$tests/manifest-requirements.lock:/requirements.lock:ro" \
    -v "$PWD/contracts/settings/v1.openapi.json:/settings.json:ro" \
    -v "$root/client/settings.jsonl:/responses:ro" "$python" sh -se <<'CHECK'
pip install -q --disable-pip-version-check --no-cache-dir --require-hashes -r /requirements.lock
python - <<'PYTEST'
import json
from pathlib import Path
from jsonschema import Draft202012Validator
contract = json.loads(Path('/settings.json').read_text())
seen = set()
for line in Path('/responses').read_text().splitlines():
    schema, instance = json.loads(line)
    Draft202012Validator({**contract, "$ref": "#/components/schemas/" + schema},
                         format_checker=Draft202012Validator.FORMAT_CHECKER).validate(instance)
    seen.add(schema)
assert seen == {"Snapshot", "Write", "Effective", "Diagnosis", "Conflict"}, seen
print("PASS live settings exchanges conform to the platform settings v1 contract")
PYTEST
CHECK
