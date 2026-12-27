# PRD 0050 — Spreadsheets increment 4: Office fidelity

Status: **Done.** Increment 4 of the [Spreadsheets PRD](0015-spreadsheets-native.md), which holds the shared context. Checks with Microsoft Excel itself are manual and belong on the owner checklist (see below).

## Scope

From the Spreadsheets PRD: broader Office fidelity and independent client fixtures. Foreign XLSX date systems, macro and external content, unsupported formula behaviour and data-loss reporting are explicit interoperability requirements.

Carried over from Increments 2 and 3, recorded open in the [verification record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/verification-spreadsheets.md#qualification-boundary): larger atomic editing batches and broader formula coverage.

Results with actual Microsoft Excel are manual and go on the [owner checklist](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/owner-checklist.md#client-interoperability).

## Verification on 2026-12-27

| Requirement | Implementation and evidence |
| --- | --- |
| Independent client fixtures | openpyxl wrote the workbooks in `tests/fixtures`. `tests/office-client.sh` exchanges workbooks with LibreOffice Calc 25.2 in CI. LibreOffice recalculates and rewrites them without a network. The importer has to find the same results for a catalog of formulas that covers 271 of the 380 functions, and the same names, rules, merges, arrays and styles. A deliberately wrong stored result proves the recalculation. The files that LibreOffice wrote are kept in `tests/fixtures/libreoffice`. |
| Foreign date systems | openpyxl workbooks in the 1900 and 1904 systems round-trip with the same leap-day timestamp, clock time and date validation rule. An independent reader verifies the exported dates, a raw number, the formula and its result. |
| Macros and external data | The importer checks package declarations and relationships, even when a VBA filename is absent. It refuses macros, embedded objects, links to other workbooks, external data, remote function calls and Strict Open XML files, whose dates it would misread. The synthetic fixtures contain metadata only. |
| Unsupported formula behaviour | Unknown functions stay in the formula, show `#NAME?` and are listed in the report. The importer calculates each workbook and names the formulas whose result differs from the one in the file. Array formulas, implicit intersection, structured table references, named formulas and constants, and what-if tables are read with their Excel meaning. |
| Data-loss reporting | The report covers drawings, charts, pivot tables, form controls, protection, filters, table styles, iterative calculation, precision as displayed, sparklines, outline groups, scenarios, unsupported rules, fills and names. The export reports what Excel does not accept. Limits on sheets, cells, names, rules and text length are checked on import and named in the message. The server stays the final check. |
| Broader formula coverage | 380 functions instead of 195, plus LET, LAMBDA with its helpers, `A1#` and `@`. See the [function list](../../docs/FUNCTIONS.md). |
| Larger atomic batches | The client and service allow 50,000 cells and 2 MiB per edit. PostgreSQL and Authorization tests save and replay one 50,000-cell operation, refuse a 50,001-cell operation, verify unchanged data and reload all cells after a restart. A live reply is bounded below 4 MiB and always advances. Larger client changes keep the snapshot fallback. |

To regenerate the openpyxl fixtures, use the project's pinned Python image with
the hashes in `tests/fixtures/requirements.lock` and run `python office.py` in the
fixture directory. For the independent reader, set `OFFICE_OUTPUT` to a writable
directory for the Vitest run and run `python office.py /output/ledger-*.xlsx`.
To replace the LibreOffice fixtures, run
`tests/office-client.sh tests/fixtures/libreoffice`.

See [file format boundaries](../../docs/FILE-FORMATS.md) and
[unsupported functionality](../../docs/UNSUPPORTED.md) for what stays out.

## Provisional decisions

- Charts, images, pivot tables, table objects and named formulas are reported, not
  implemented. They are new editor features, not interchange errors.
- Arrays are exported as fixed-size array formulas, because ExcelJS cannot write
  Excel's dynamic-array metadata.
- Strict Open XML workbooks are refused instead of read with wrong dates.

## Not covered here

No automated check runs Microsoft Excel. Opening exported workbooks in Excel is a
manual item for the platform owner checklist.
