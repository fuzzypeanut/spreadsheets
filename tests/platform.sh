#!/usr/bin/env bash
# PRD 0052 D-5. Exercise the unchanged application against a separate platform checkout.
set -euo pipefail
cd "$(dirname "$0")/.."
repository=https://github.com/fuzzypeanut/fuzzypeanut
target=${2:?Supply an empty destination}
case "${1:-}" in
  pinned) revision=$(jq -er .platform.commit compat/suite.json) ;;
  latest)
    tag=$(git -C /tmp ls-remote --tags --refs "$repository" 'v*' | cut -f2 | sort -V | tail -1)
    ref=${tag:-refs/heads/main}
    # Prefer the peeled commit of annotated tags.
    revision=$(git -C /tmp ls-remote --exit-code "$repository" "$ref" "$ref^{}" | sort -k2 | tail -1 | cut -f1)
    echo "Compatibility target $ref" ;;
  *) exit 2 ;;
esac
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
mkdir "$target"
git init -q "$target"
git -C "$target" fetch -q --depth 1 "$repository" "$revision"
test "$(git -C "$target" rev-parse FETCH_HEAD)" = "$revision"
git -C "$target" checkout -q FETCH_HEAD -- contracts components/deploy components/authorization components/shell
echo "Platform $1 at $revision"
