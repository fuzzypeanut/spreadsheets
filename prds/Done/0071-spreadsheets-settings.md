# PRD 0071 — Spreadsheets settings

Status: **Done** in this repository. Implements the [shared Office requirements](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Done/0071-office-settings-levels.md) in the standalone editor.

| Requirement | Behavior | Verification |
| --- | --- | --- |
| O-1 | A signed settings declaration, scoped storage, revision checks, idempotent changes and authorized, audited diagnosis | Manifest, Rust and service tests. Live exchanges are validated against the platform settings v1 schemas. |
| O-2 | Not applicable. The default page setup belongs to Documents. | |
| O-3 | The browser's theme is saved once if the member has none on the server, then removed from the browser. Other browsers read the saved theme. | Unit tests; Chromium test with two contexts |
| O-4 | When settings cannot be loaded, the library and editor open with the last known theme and say so above the editor. | Unit tests; Chromium test |

## Settings

| Setting | Level | Values |
| --- | --- | --- |
| `org.fuzzypeanut.spreadsheets.theme` | Personal | `system`, `light`, `dark` |

Without a choice, and with `system`, the hosted editor follows the workspace theme, as in Documents and Presentations. The member changes it with the theme button or **View > Theme**. Following the workspace is not stored until it replaces another choice. Spreadsheets has no default for new workbooks, so workbooks created here or from Files are not affected.

The hosted editor uses a browser cache scoped to the organization and member. The standalone editor keeps its theme in the browser. If the earlier browser theme cannot be saved to the server, it stays in use in that browser and is saved the next time.

The application role cannot change or remove settings receipts or audit rows. Diagnosis records are local to the application database and exclude values.

## Verification

Run on AMD64 on 2026-12-27 with the platform at `03cc2137db6d0cd5290253c8be7d723251dcbed3`. The pull request workflow runs the same checks.

- The Docker builds in README.md, with 3 Rust and 319 web tests.
- `tests/manifest.sh` signs the native module and settings declaration with a temporary key and a synthetic image digest.
- `tests/run-settings.sh` runs the application against PostgreSQL and Authorization, including a restart. It also starts a second deployment for another organization on the same database: one account keeps separate settings and diagnoses in each (0066 S-11).
- `tests/settings-browser.mjs` mounts the built module in independent Chromium contexts with a simulated settings transport.

Installation of a signed release was not tested. It belongs to publication ([0052](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0052-component-repositories.md)).
