# Performance

Measured on the "Large dataset" example: 50,000 transaction rows × 8 columns
plus a summary sheet — **400,056 populated cells, 150,033 formulas**, including
25 whole-column `SUMIFS`/`SUMIF`/`COUNTIF` formulas over 50,000 rows.

Reproduce with `npm test` (writes `test-results/perf-engine.json`) and
`npx playwright test e2e/perf.spec.ts` (writes `test-results/perf-browser.json`).
Numbers below are from a single developer machine (Linux, Node 22, Chromium);
treat them as orders of magnitude.

## Engine (Node, `tests/perf.test.ts`)

| Operation | Time |
| --- | --- |
| Load workbook and calculate everything | ~1.5 s |
| Edit one input cell (30 dependent formulas, including 20 whole-column SUMIFS) | ~0.2 s first edit, faster once columns are cached |
| Edit a summary formula | ~3–25 ms |
| Insert a row above all data (rewrites 150,000 formulas, full rebuild) | ~1.7 s |
| Undo that insert | ~1.8 s |
| XLSX export (2.7 MB) | ~3.4 s (in a Web Worker in the browser) |
| XLSX import: parse / load + calculate | ~2.1 s / ~1.3 s (parse in a Web Worker). Since PRD 0050 the parse step also calculates the workbook once, to compare it with the results stored in the file. That doubles it: 6.5 s instead of 3.3 s, measured on a busy machine on 2026-12-27. |

## Browser (Chromium, `e2e/perf.spec.ts`)

| Measurement | Result |
| --- | --- |
| Open the example (generate, calculate, store, first paint) | ~1.7 s |
| Scrolling 5,000 rows in 120 steps: median / 95th-percentile frame | 16.7 ms / 16.9 ms (60 fps) |
| Ctrl+↓ from row 1 to row 50,001 | ~25 ms |
| Edit an input → summary updated on screen | ~150 ms (engine ~110 ms) |
| DOM elements on the page | ~250 (the grid is one canvas) |

The status bar shows the cell count and time of the most recent recalculation.

## How it stays fast

- **Sparse storage**: each sheet is a `Map` keyed by `row × 16384 + col`; empty
  cells cost nothing.
- **Virtualized canvas rendering**: only visible rows/columns are drawn; row and
  column offsets come from prefix sums with binary search.
- **Incremental recalculation**: a dependency graph finds exactly the affected
  formulas, which are evaluated once each in topological order (Kahn's
  algorithm); cycles are found with Tarjan's algorithm. A range is one node of
  the graph, however many formulas read it, and ranges that overlap share blocks
  of cells.
- **Shared lists**: formulas that read the same or growing ranges share totals, a
  sorted order and an index of the values. So 20,000 rows of a share of the
  total, `RANK`, `COUNTIF`, `MATCH`, `MEDIAN` or running totals open in one to
  two seconds. An edit updates only the blocks that it touches.
- **Formulas that wait for each other** through `OFFSET` or `INDIRECT` are
  calculated from a list and not by nested calls, so long chains do not fail.
- **Web Worker** for XLSX parsing and writing, the one workload measured to
  take seconds. Calculation stays on the main thread because a typical edit
  recalculates in well under a frame budget; moving it would require mirroring
  the whole model across threads for little gain.

## Known costs

- A full rebuild (insert/delete rows or columns, rename/delete sheets) is
  proportional to the number of formulas (~1.7 s at 150,000).
- Autosave serialises the whole workbook to IndexedDB after a pause in editing
  (~0.8 s debounce); on very large workbooks this is a noticeable pause.
- Some formulas read their whole range by themselves, for example `SUMPRODUCT`
  with a comparison, `SUMIF` with `>` or `<`, and `STDEV`. On every row of a
  long table that work grows with the square of the rows.
  This stays a known limit. An index could sort the rows by the compared value,
  but adding them up in that order changes the last digits of a sum.
- The calculation blocks the page. All formulas together may therefore read about
  240 million cells by themselves, less in workbooks with very many formulas, and
  the number of different ranges is limited too (`LIMITS` in
  `src/engine/engine.ts`). In the order of sheets, rows and columns, the formulas
  over the limit show `#NUM!`, and so does every formula that reads one of them,
  also through `IFERROR` or `COUNT`. Everything else is calculated. The editor and
  the export reports say so, and "Paste values only" does not replace such
  formulas.
  Files with 440,000 formulas that were made to be slow mostly opened in 6 to 13
  seconds on a 2023 laptop processor that was busy with other work, and in up to
  20 seconds when that work took all of its cores. 440,000 simple formulas took 3
  to 4 seconds.
- A whole-column reference ends at the last used row, and arrays that spill count
  as used. An array does not count its own cells, or it would grow with every
  calculation. Arrays that make each other longer depend on the order of the
  calculation.
