# File formats

| Format | Import | Export | Notes |
| --- | --- | --- | --- |
| XLSX | yes | yes | ExcelJS (MIT), run in a Web Worker with a main-thread fallback. |
| CSV | yes (delimiter auto-detected: `,` `;` tab `\|`) | yes (current sheet) | RFC 4180 quoting, BOM handled. |
| TSV | yes | yes (current sheet) | |
| Native JSON (`.fpsheet.json`) | yes | yes | Lossless (everything in the model). |
| XLS, ODS, Numbers | no | no | Import shows a clear error asking for XLSX or CSV. |

Every import and export that loses something shows a report listing it
("Not preserved" and "Notes").

## XLSX compatibility checks

The importer checks the package before handing it to ExcelJS. It refuses
macro-enabled content types, VBA projects, embedded objects, external workbook
links, external data relationships, remote data formulas and Strict Open XML
workbooks. Drawings, charts, images, form controls, pivot tables and threaded
comments are listed in the loss report, as are iterative calculation,
"precision as displayed", protection, outline groups, sparklines and
scenarios. Unsupported function names stay in the formula and evaluate to
`#NAME?`.

Stored results never replace formulas. The importer calculates the workbook
once and compares it with the results in the file. The report names the
formulas that differ. Formulas that depend on the clock or on random numbers
are left out of this comparison.

Files with more than 64 sheets, 450,000 cells (notes included) or 4,096 named
ranges are refused with the limit in the message. Beyond 20,000 rules, merges or
resized or hidden rows and columns per sheet, the rest is dropped and reported.

A small file can describe a very large area. A file is also refused when a sheet has
more than 250,000 rows or 16,384 columns, when all merged areas together or all array
formulas together cover more than 1,000,000 cells, or when its cells are so far apart
that the rows, each counted up to its last cell, hold more than 50,000,000 positions.
Empty cells with formatting count as cells here. Many cells can point to one long text
or share one long formula, so a file is refused as well when its cells together hold more
than 50,000,000 characters. Styles on whole rows or columns, and rules, names and links
for a whole sheet, have no such limit.

Text is cut at 32,768 bytes and reported. The server checks every limit again when the
workbook is saved, including the size of the whole document.

Named formulas are written out within fixed limits. A name that refers to itself or
gets longer than 4,096 characters stays in the formula, which shows `#NAME?`. Names,
including named constants, and the copies of shared formulas may together add up to
16 million characters to the formulas of a file. A file that needs more is refused. In
the browser, an import or export that takes longer than two minutes is stopped.

Calendar dates in 1904 workbooks are converted to the 1900 system. Times and
elapsed durations keep their fractional-day representation. Numeric constants
are ambiguous, so they stay unchanged and the report asks the user to check
date serial arithmetic. The original workbook remains the reference for early
dates around Excel's 1900 leap-year exception.

## XLSX supported subset

Preserved in both directions (covered by `tests/io.test.ts`):

- Sheets (names, order, tab colours), cell values (numbers, text, booleans,
  dates as serials with their format), formulas (with cached results so
  other readers can show values before recalculating), error values.
- Newer functions are written with Excel's `_xlfn.` and `_xlws.` prefixes, and
  LET and LAMBDA names with `_xlpm.`. All are read back without them.
- Formulas that return arrays are written as array formulas with their current
  size. In Excel they do not grow with their data. On import, array formulas
  spill again, and other formulas get `@` where Excel would use one value.
- Shared formulas are expanded on import.
- Table names and columns in formulas become cell references on import. Named
  formulas and constants are written out where they are used.
- Number formats, fonts (name, size, bold, italic, underline, strike, colour),
  solid fills, horizontal/vertical alignment, wrapping, borders (thin, medium,
  thick, dashed, dotted, double; other Excel styles map to the nearest). Theme
  and indexed colours are imported as the colour they show. An empty cell keeps
  its format when it has a border or a fill, unless a file has more than 100,000
  such cells or the workbook would be larger than 12 MiB with them. The import
  report says so.
- Merged cells, column widths, row heights, hidden rows/columns, frozen panes,
  gridline visibility.
- Named ranges (single rectangular ranges).
- Data validation: lists (inline and range), decimal numbers, dates, custom
  formulas; checkboxes are exported as TRUE/FALSE lists. Rules for whole
  numbers, times, text lengths and calculated limits are imported as formulas.
- Conditional formatting: cell-value comparisons, text contains, custom
  formulas, 2- and 3-colour scales (text and empty/not-empty rules are exported
  as equivalent formulas and recognised again on import).
- Cell notes.

Not preserved (reported when encountered or exported):

- Charts (kept in the native format; not written to or read from XLSX), images,
  pivot tables, threaded comments (exported as nothing; notes are kept),
  rich text runs (flattened), hyperlinks (text only), table styles
  and table filters, gradient and pattern fills, rotated text, print settings
  and built-in names, multi-area named ranges, filter criteria, what-if data
  tables (imported as fixed values).
- Functions the engine does not implement are imported as written and show
  `#NAME?`; the import report lists them.

## How compatibility is tested

`tests/io.test.ts` writes workbooks with the exporter and reads them back with
the importer, both through the real ExcelJS reader/writer, and also reads a
workbook authored directly with ExcelJS's own API (shared formulas, rich text,
dates, an unsupported function). It also reads the workbooks in
`tests/fixtures`, which openpyxl wrote. `e2e/files.spec.ts` downloads an XLSX from the
running app and re-imports it through the UI.

`tests/office-client.sh` exchanges files with LibreOffice Calc. The exporter
writes a workbook with the formula catalog and a workbook with names, styles,
validation and conditional formats. LibreOffice opens them without a network,
recalculates every formula and saves them. The importer then has to find the
same results and rules. A deliberately wrong stored result proves that
LibreOffice recalculated. The files LibreOffice wrote are also kept in
`tests/fixtures/libreoffice` for the normal unit test run. LAMBDA and its
helpers are covered by unit tests only, because LibreOffice does not have them.

**Limit:** these tests do not run Microsoft Excel or Google Sheets. The XLSX
files follow the OOXML structure ExcelJS produces, which Excel and Sheets open,
but fidelity in those applications has not been verified by automated tests in
this repository. Treat "Excel compatible" as "tested with ExcelJS, openpyxl and
LibreOffice" until representative files are checked in the target applications.
