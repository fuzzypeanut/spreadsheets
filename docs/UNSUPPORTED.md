# Unsupported or partial functionality

This list is deliberately explicit. Anything not listed here and not in the
README should be treated as unsupported until a test says otherwise.

## Tracked, not implemented in this build

| Area | Status |
| --- | --- |
| Pivot tables | Not implemented. Use SUMIFS/COUNTIFS/UNIQUE/FILTER as a workaround. XLSX pivot tables are dropped on import (reported). |
| Advanced charts | Not implemented: combo, histogram, waterfall, candlestick, geo, gauge, bubble, trendlines, secondary axes, data labels beyond pie percentages. |
| Iterative calculation | Circular references always produce `#REF!` ("Circular dependency detected"); there is no iteration setting. |
| Named LAMBDA functions | Not implemented. LAMBDA works inside a formula, also bound with LET. One recalculation of a formula stops with `#CALC!` after 1,000,000 LAMBDA calls. |
| XLOOKUP/XMATCH binary search modes (±2) | Run as linear searches, which give the same result on sorted data. |
| Names for formulas and constants | Only ranges can be named. XLSX import writes the formula or constant out where the name was used. |
| Union (`,` inside parentheses) and intersection (space) reference operators | Not supported. |
| R1C1 notation in formulas | Only inside `INDIRECT(text, FALSE)`. |
| Rich text within a cell, hyperlinks, images, drawings | Not supported; XLSX rich text is flattened, hyperlinks become plain text (reported). |
| Protected sheets/ranges | Not implemented. Read-only access is supported for the whole document via the sharing adapter. |
| Print / PDF export / page setup | Not implemented. |
| Grouped rows/columns (outline), slicers, tables (ListObjects) | Not implemented. XLSX tables are imported as plain cells and formulas that used their names get cell references. |
| Filter views (per-user filters) | One shared filter per sheet. |
| Formula error checking tools (trace precedents/dependents) | Not implemented; errors explain themselves on hover. |
| Locale settings | en-US number/date parsing and formatting only; 1900 date system only (1904 calendar dates are converted on import). |
| Accessibility | Keyboard operable; the canvas grid exposes the active cell through the name box and formula bar but there is no full screen-reader table model. |

## Behaviour that differs from Excel or Google Sheets

- Dates before 1900-03-01 use the true calendar (no fictitious 1900-02-29), so
  serials 1–60 differ from Excel by one day — the same choice Google Sheets makes.
- `=A1` where A1 is empty shows `0` (Excel behaviour).
- Wrong argument counts produce `#N/A` with an explanation (Google behaviour)
  instead of rejecting the entry; parse errors are accepted and shown as
  `#ERROR!` (Google behaviour).
- `FILTER` with no matches and no `if_empty` value returns `#N/A` (Google) rather than `#CALC!` (Excel).
- Whole-column references (`A:A`) are evaluated over the used area, so
  `COUNTBLANK(A:A)` counts blanks only up to the last used row.
- **Large sheets can block the page.** The calculation runs in the page and cannot
  be cancelled. On a busy 2023 laptop, opening a sheet with 150,000 formulas, or
  inserting a row in it, stopped the page for about 2 seconds. With 440,000 simple
  formulas it was 3 to 4 seconds, and with 440,000 slow ones mostly 6 to 13 and at
  most 20 seconds.
- **Some formulas are slow on every row of a long table**, because each one reads
  its whole range: `SUMIF` with `>` or `<`, `SUMPRODUCT` with a comparison, and
  `STDEV` over a growing range. With 20,000 of them the page can stop for 4 to 7
  seconds. Beyond a fixed amount of work the remaining formulas show `#NUM!`, and
  so does every formula that reads one of them, also through `IFERROR` or
  `COUNT`. A notice above the sheet says how many there are. With 20,000 rows, `SUMPRODUCT` with a
  comparison reaches this after about 900 formulas and `SUMIF` with `>` after
  about 4,600. Shorter ranges help, and so does `SUMIF` with a value instead of
  `SUMPRODUCT`.
- `SUMIF`, `AVERAGEIF`, `SUMIFS`, `AVERAGEIFS`, `MAXIFS` and `MINIFS` accept a
  range to calculate that is smaller than the first criteria range. They then read
  as many cells as that criteria range has, from the first cell on. A formula that
  stands in those cells itself shows `#REF!` as a circular reference, as with the
  whole range written out. LibreOffice still calculates `SUMIF` there when the
  criterion does not select the formula's own cell, and shows `#VALUE!` for
  `SUMIFS`, `AVERAGEIFS` and `MAXIFS` when the sizes differ. To repair such a
  formula, move it to a column that it does not read, or shorten the criteria
  range so that it ends above the formula.
- **Some inverse functions are slow**: `BETA.INV`, `T.INV`, `F.INV` and `RATE` search
  for their result, and one call takes about as long as reading 1,000 cells. The
  limit above does not count that. `=BETA.INV($D$1:$D$700,3,$D50)` filled down 700
  rows makes 490,000 calls and stopped the page for 8.7 seconds on a busy 2023
  laptop.
- Row heights grow automatically for wrapped text when it is entered or wrapped;
  they do not shrink automatically.
- Number formats: fraction formats (`# ?/?`) and literal text in the middle of
  digit placeholders (phone-number style) are approximated.
- `#SPILL!` is used for blocked dynamic arrays (Excel behaviour). When two arrays
  want the same cells, the order of the edits decides which one is shown, and the
  other shows `#SPILL!`. Reopening the sheet can swap them.
- `#SPILL!` can stay after the array that was in the way is gone or has become
  shorter. Enter the formula again or reopen the sheet to calculate it.
- **Beside an array formula over the limit, more cells than necessary can show
  `#NUM!`.** A range counts as not calculated when it has an empty cell that the
  array could still fill. This includes formulas that give one value but could
  give several as far as the sheet can tell, such as `INDEX(FILTER(...),1)`
  beside a table with blank cells. With more than 32 such areas on a sheet,
  neighbouring areas are treated as one, so empty cells between them count too.
  Filling the blank cells or using shorter ranges helps. With 20,000 rows of such
  formulas, an edit takes 0.1 to 0.8 seconds, also in cells they do not read.

## Integration adapters (development only)

- **Collaboration** (`BroadcastCollaboration`) syncs ops between browser tabs on
  one device with last-writer-wins per op. It has no conflict resolution for
  concurrent structural edits; FuzzyPeanut must provide the production adapter.
- **Sharing** (`LocalSharing`) only reports access; it does not enforce anything.
- **Revisions** are snapshots in IndexedDB on the current device.
- **Identity** is a local placeholder ("You").
