# PRD 0071 — Spreadsheets settings

Status: Implemented locally. Hosted CI and signed installation remain pending. Implements the [shared Office requirements](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0071-office-settings-levels.md) in the standalone editor.

| Requirement | Expected behavior | Verification |
| --- | --- | --- |
| O-1 | Signed settings, scoped storage, revision checks, idempotent changes and authorized diagnosis | Manifest, Rust and service tests |
| O-3 | A browser choice is imported only if absent, then removed locally. Other contexts read the saved value. | Chromium contexts |
| O-4 | When a read fails, a member sees the last known choice and a warning. | Chromium offline check |

## Verification on 2026-12-26

The Docker builds in README.md passed 3 Rust and 313 web tests.
The pinned platform was `03cc2137db6d0cd5290253c8be7d723251dcbed3`.
The pull request workflow runs the following checks.

- `tests/manifest.sh` signs the native module and settings declarations with
  a temporary key and a synthetic image digest.
- `tests/run-settings.sh` runs the application against PostgreSQL and Authorization,
  restarts the application, and validates live HTTP exchanges against the
  platform settings v1 schemas. Diagnosis records are local to the application
  database and exclude preference values.
- `tests/settings-browser.mjs` mounts the built module in independent Chromium
  contexts. A simulated settings transport tests one-time migration, an
  existing server preference, offline use and cache isolation between members.

The hosted editor uses an organization and member scoped cache. The standalone
editor keeps its browser preferences. A failed migration leaves its browser
source available for retry.
