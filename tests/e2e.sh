#!/usr/bin/env bash
# Run the editor's Chromium tests against the standalone build in the pinned Playwright container.
# Extra arguments go to Playwright, for example: bash tests/e2e.sh workbook
set -euo pipefail
cd "$(dirname "$0")/.."
playwright=mcr.microsoft.com/playwright@sha256:d25b33f3d4d72b7cdc149823ebe8ced8df5d9cd2ceb543cfc92e1bfac071d2e5
work=$(mktemp -d /tmp/fp-spreadsheets-e2e.XXXXXXXX)
container=
cleanup() { if [ -n "$container" ]; then docker rm "$container" >/dev/null; fi; rm -rf "$work"; }
trap cleanup EXIT
# The build stage holds the checked source, its locked dependencies and the standalone bundle.
docker build -q -f Web.Dockerfile --target build --iidfile "$work/image" . >/dev/null
container=$(docker create "$(cat "$work/image")")
docker cp -q "$container:/work/components" "$work/components"
docker run --rm --shm-size 512m --user "$(id -u):$(id -g)" -e HOME=/tmp -v "$work/components:/work/components" \
    -w /work/components/spreadsheets "$playwright" node node_modules/@playwright/test/cli.js test "$@"
