# PRD 0050 — Spreadsheets increment 4: Office fidelity

Status: **Implemented locally, awaiting independent desktop qualification.** Increment 4 of the [Spreadsheets PRD](../Done/0015-spreadsheets-native.md), which holds the shared context. Feature expansion was frozen at integration; starting this PRD needs the owner to lift that freeze.

## Scope

From the Spreadsheets PRD: broader Office fidelity and independent client fixtures. Foreign XLSX date systems, macro and external content, unsupported formula behaviour and data-loss reporting are explicit interoperability requirements.

Carried over from Increments 2 and 3, recorded open in the [verification record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/verification-spreadsheets.md#qualification-boundary): larger atomic editing batches and broader formula coverage.

Results with actual Microsoft Excel are manual and go on the [owner checklist](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/owner-checklist.md#client-interoperability).

## Verification on 2026-12-26

| Requirement | Implementation and evidence |
| --- | --- |
| Foreign date systems | Two independent openpyxl workbooks with the same leap-day timestamp and clock time round-trip through the ExcelJS importer and exporter. The independent reader verifies both dates, a raw number, formula and cached result. |
| Macros and external data | The importer checks package declarations and relationships, even when a VBA filename is absent. The synthetic fixtures contain metadata only. The importer also refuses remote function calls. |
| Formula behavior and reporting | Unknown functions produce a loss report and `#NAME?`. Function namespaces are removed only from calls. A quoted `_xlfn.` string survives. The function catalog now covers 195 functions, including TEXTBEFORE, TEXTAFTER, TAKE, DROP, CHOOSECOLS and CHOOSEROWS. |
| Larger atomic batches | The client and service allow 50,000 cells and 2 MiB per edit. PostgreSQL and Authorization tests save and replay one 50,000-cell operation, refuse a 50,001-cell operation, verify unchanged data and reload all 50,000 cells after restart. Rust tests also check both byte boundaries. Larger client changes retain the existing snapshot fallback. |

The Docker builds passed four Rust tests, 319 frontend tests and both
Chromium file tests. The native worker and main bundle built, the fixture
manifest signature passed, and Chromium mounted the signed module bytes.
The settings service script also exercises the batch test in `tests/settings.py`.
The standalone checks reported 12 Svelte warnings.

The two input workbooks, three unsupported-content packages and their
generator are in `tests/fixtures`. To reproduce, use the project's pinned
Python image with the hashes in `tests/fixtures/requirements.lock`. Run
`python office.py` in the fixture directory. Set `OFFICE_OUTPUT` to a writable
directory for the Vitest run and use `python office.py /output/ledger-*.xlsx`
with the exported files mounted at `/output`. The independent reader checks
stored results. It does not run Excel or recalculate the files.

See [file format boundaries](../../docs/FILE-FORMATS.md) for unsupported
features and date serial caveats. Actual Excel qualification remains manual.
