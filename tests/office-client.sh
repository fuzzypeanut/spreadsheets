#!/usr/bin/env bash
# PRD 0050. LibreOffice Calc recalculates and rewrites workbooks. The importer then has to find the same results.
# With an argument, the files that LibreOffice wrote replace the fixtures in that directory.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d /tmp/fp-office-client.XXXXXXXX)
trap 'rm -rf "$work"' EXIT
mkdir "$work/in" "$work/out"
docker build -q --target build -t fp-sheets-office:tests -f Web.Dockerfile . >/dev/null
docker build -q -t fp-sheets-office:libreoffice tests/office-client >/dev/null
vitest() {
    docker run --rm --network none -v "$work:/work-files" -e "$1" fp-sheets-office:tests \
        sh -c "npx vitest run tests/office-client.test.ts && chown -R $(id -u):$(id -g) /work-files"
}
vitest OFFICE_CLIENT_OUT=/work-files/in
cp tests/fixtures/features.xlsx "$work/in"
docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges --user "$(id -u):$(id -g)" -e HOME=/tmp \
    -v "$work/in:/in:ro" -v "$work/out:/out" fp-sheets-office:libreoffice /in/formulas.xlsx /in/ledger.xlsx /in/features.xlsx /in/probe.xlsx
vitest OFFICE_CLIENT_BACK=/work-files/out
if [ $# -gt 0 ]; then cp "$work"/out/*.xlsx "$1"; fi
echo "PASS LibreOffice calculated the same results from the exported files"
