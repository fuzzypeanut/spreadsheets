# FuzzyPeanut Spreadsheets

[Application PRDs](prds/README.md)

## Standalone builds

Run from this repository with Docker. The backend uses the Rust SDK and Office provider from the platform revision in `compat/suite.json`. The frontend uses the design system at the same revision. Update the Cargo manifest, lockfile and suite pin together.

```sh
docker build -f Web.Dockerfile .
bash tests/e2e.sh
docker build --target test .
docker build .
```

The web build checks types, runs unit tests and builds both the standalone editor and the native module. The final web image carries the native distribution under `/dist`. Signed installation and retained-data qualification remain open under PRD 0052.

A browser spreadsheet editor for the FuzzyPeanut groupware suite, built with
**Svelte 5, TypeScript and Vite**. It has its own calculation engine, a
canvas-rendered virtual grid, CSV/XLSX interoperability and replaceable
integration adapters. No React/Angular/Vue, no embedded third-party
spreadsheet, no SaaS dependencies.

## Commands

```bash
npm install
npm run build        # production build → dist/ (static files, base './')
npm test             # unit + calculation fixtures + XLSX/CSV round trips + 50k-row perf test (Vitest)
npm run test:e2e     # browser tests (Playwright; starts and stops `vite preview` itself)
npm run check        # svelte-check type checking
```

Playwright uses its pinned Chromium if installed, otherwise a cached
Chromium (override with `PW_CHROMIUM=/path/to/chrome`).

Open `dist/index.html` through any static file server. URL options:
`#doc=<id>` opens a stored document, `?example=financial|inventory|sales|budget|large`
opens an example, `?access=viewer` simulates read-only access.

## What is implemented

- **Workspace**: menu bar, formatting toolbar, formula bar with function
  autocomplete and argument hints, name box (navigate to cells, ranges, named
  ranges; typing a new name defines one), row/column headers, sheet tabs (add,
  rename by double-click, duplicate, drag to reorder, colour, delete with undo),
  context menus, status bar with selection statistics and recalculation time,
  light/dark themes, zoom 50–200 % (toolbar, status bar, Ctrl+wheel).
- **Editing**: single/multi/range selection (Shift, Ctrl/⌘), full keyboard
  navigation (arrows, Ctrl+arrows to data edges, Home/End, PageUp/Down, Tab/Enter
  cycling inside a selection), in-cell and formula-bar editing, point-mode
  references by mouse or arrow keys, F4 absolute/relative toggle, copy/cut/paste
  with TSV + HTML clipboard formats (interoperates with other spreadsheets),
  paste special (values/formats/formulas), fill handle with series detection
  (numbers, dates, months, weekdays, "Item 1" → "Item 2", formulas), Ctrl+D/R,
  insert/delete/hide/resize/auto-fit rows and columns, freeze panes, merged
  cells, undo/redo (500 steps, including structural edits), find and replace
  (case, whole cell, regex, formulas, all sheets), sorting (sheet or range,
  multiple keys, header row), filters (by values or condition), named ranges,
  remove duplicates.
- **Calculation engine** (`src/engine`): 380 functions (see
  [docs/FUNCTIONS.md](docs/FUNCTIONS.md)), relative/absolute/mixed references,
  cross-sheet and whole-column/row references, named ranges, array constants,
  dynamic arrays that spill (FILTER, SORT, UNIQUE, SEQUENCE, array arithmetic),
  spill references (`A1#`), implicit intersection (`@`), LET and LAMBDA with
  MAP, REDUCE, SCAN, BYROW, BYCOL and MAKEARRAY,
  incremental recalculation in dependency order, circular-reference detection
  (`#REF!` "Circular dependency detected"), all standard error values with
  explanations on hover, 1900 date system serials, volatile NOW/TODAY/RAND.
- **Formatting**: fonts, sizes, bold/italic/underline/strikethrough, text and
  fill colours, borders (6 styles), horizontal/vertical alignment, wrapping
  (rows grow to fit), number formats (presets and custom Excel-style codes with
  sections and colours), conditional formatting (value, text, empty, custom
  formula, 2/3-colour scales), data validation (lists, ranges, numbers, dates,
  text, custom formula, checkboxes; reject or warn), dropdown cells, notes,
  threaded comments.
- **Charts**: column, bar, line, area, pie, scatter; stacked variants; title,
  axis titles, legend placement, series colours; drag to move, resize handle,
  editor panel; charts update live with their data. **Copy as picture** puts a
  chart on the clipboard as a PNG in the light colours, for a document, a slide
  or another program.
- **Copying cells** writes a table for other programs with the formatting that the
  grid shows: number alignment, merged cells, column widths and conditional
  formatting included, borders not.
- **Files**: XLSX import/export (ExcelJS, in a Web Worker), CSV/TSV import and
  export, native JSON; every import/export shows a report of anything not
  preserved. See [docs/FILE-FORMATS.md](docs/FILE-FORMATS.md).
- **Persistence and history**: autosave to IndexedDB, document list, version
  history with named versions and restore.

## Architecture

```
src/engine/    calculation engine — no DOM; parser, evaluator, functions, dependency graph
src/model/     workbook model — sheets, sparse cells, ops with inverses (undo/redo, collaboration), commands
src/render/    canvas renderer + geometry/hit testing — no Svelte
src/io/        CSV, XLSX (ExcelJS, Web Worker)
src/services/  integration interfaces + local adapters
src/ui/        Svelte 5 components and the App controller (state.svelte.ts)
src/examples/  example workbooks built in code
tests/         Vitest: calculation fixtures, commands, file round trips, performance
e2e/           Playwright browser tests
```

Every change to a workbook is a serializable **op** (`src/model/types.ts`).
Applying an op returns the ops that undo it; the same ops are what the
collaboration adapter sends to other clients. The engine reads the model
through a small `EngineSource` interface and can be tested without a browser.

The grid never creates a DOM element per cell: one `<canvas>` draws only the
visible rows and columns (frozen panes, merges, overflow text, borders,
conditional formats, validation markers), and a single `<textarea>` is the
cell editor.

## Integration with FuzzyPeanut

See [docs/INTEGRATION.md](docs/INTEGRATION.md). The editor takes a `Services`
object (identity, persistence, collaboration, revisions, sharing, comments,
import/export). `src/services/local.ts` provides local adapters (IndexedDB,
BroadcastChannel between tabs, in-memory) for development and tests.

## Documentation

- [docs/FUNCTIONS.md](docs/FUNCTIONS.md) — every supported function
- [docs/FILE-FORMATS.md](docs/FILE-FORMATS.md) — CSV/XLSX supported subset and how it is tested
- [docs/UNSUPPORTED.md](docs/UNSUPPORTED.md) — known gaps, stated plainly
- [docs/PERFORMANCE.md](docs/PERFORMANCE.md) — measured numbers on a 400,000-cell workbook
- [docs/INTEGRATION.md](docs/INTEGRATION.md) — service interfaces and adapters
- [docs/LICENSES.md](docs/LICENSES.md) — dependency licences

## Files and Mail

Spreadsheets requires Files 1.0.0-dev.16 or later 1.x. The Registry refuses to install it with `DEPENDENCY_MISSING` until a compatible Files is active, and Files can't be removed while Spreadsheets is installed. The signed manifest contributes `open-editor` to the `org.fuzzypeanut.files.office-editors` extension point, so Files offers Spreadsheets to members who may use it (platform [PRD 0043](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Done/0043-office-editors-require-files.md)). Content, versions and grants stay in Spreadsheets. Files stores only references.

Spreadsheets provides the `org.fuzzypeanut.spreadsheets.resources` 1.0.0 capability ([contract](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/contracts/capabilities/office-resources.openapi.json)). In the same organization:

- Files can create a workbook from a folder, or link an existing one, and open it here.
- Mail, when installed, can attach a copy of a workbook, directly or through its Files link.

Copies are exported only in the native `.json` format (`application/json`), up to 8 MiB. Standard formats such as XLSX and CSV are available from the editor's own export, not through the capability. Every request, including each chunk of an export, rechecks the member's current access to the workbook, and a copy grants the recipient no access to the original. [Interoperability record](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/docs/evidence/native-interoperability-integration/README.md)

Pull requests use the platform revision in `compat/suite.json`. Weekly and manually dispatched CI test the same application against the newest platform `v*` tag's contracts and deployment fixtures (main until the first tag). The SDK and design system stay pinned. These checks do not authorize a release or change the suite manifest.

## Content in other applications

Spreadsheets provides the interface `fp.content.provider` 1.0.0 (platform [PRD 0101](https://github.com/fuzzypeanut/fuzzypeanut/blob/main/prds/Todo/0101-insert-content.md)): a member can insert cells or a chart into a document or a presentation, as a fixed copy or as an element that follows the workbook. The interface delivers a finished table or a PNG picture, never HTML. Hidden rows and columns are left out of a table. Merged cells show their text as long as a part of them is visible, as in the grid. A chart shows the same data as in the workbook.

The service does not calculate. The browser that chooses content stores the finished result with the workbook, up to 200 rows, 50 columns and 1 MiB, or 2 MiB for a picture. After every save, and when an owner or editor opens the workbook, the editor stores the results again that are older than the workbook. So

- every read checks the member's present access to the workbook,
- until an editor's browser has renewed a result, the owner and editors get it marked as outdated, and viewers and commenters get nothing, because old values can hold what was removed since,
- `TODAY` and other values that change by themselves are as new as the last save or opening by an editor,
- a range follows inserted and deleted rows and columns. When nobody can know where it is now, as after a restored version, a person chooses it again under **Data > Shown in other applications**, where an owner or editor can also end it.

The audit records stored and ended content, and a read of content that exists but that the member may not read as `content-refused` with the outcome `denied`: the member and the workbook, at most once a minute, without the content. Content that is only out of date gives no such record. The answer to the member does not say whether the content exists.

A viewer or commenter can insert only fixed copies. The service keeps at most 50 shared results and 16 MiB for each workbook, 10 private ones for each member and workbook for up to 30 days, and deletes them with the workbook.

## Access and earlier versions

Viewers and commenters read only the present workbook. The version history, earlier versions, the content of earlier edits and the discussions of removed sheets are for the owner and editors, because they can hold content that was removed before the workbook was shared. A large workbook is read in parts of one revision, which the service keeps for that member for ten minutes.

Every accepted edit is stored at once, with its change only. After 16 edits, or sooner when they are large, the service stores the whole workbook again. The version history keeps such a whole workbook, with the up to 16 edits that follow it,

- after an interval of five minutes, an hour from 64 MiB of such copies and a day from 256 MiB,
- when the workbook has new work of another member: after a minute, or at once when 1000 or more cells were replaced since the last copy,
- always before a large change: a restore, a whole save, a removed sheet with content, or an edit that replaces 1000 cells.

Each of the three kinds has its own share for each workbook: 1 GiB, or a quarter of what all copies of the owner's workbooks have left of 20 GiB, and always at least 64 MiB. When a share is full, the oldest copy gives way to the new one. Copies from before large changes stay for 30 days. If they fill their share earlier, the history panel says so, and copies at intervals go on. Beside the history, the newest 16 MiB of edits stay for editors that were away. Sizes are those that PostgreSQL stores, after compression.

A member can store workbooks of 10 GiB, not counting copies. A server administrator changes this in the setting "Workbook space of each member". At the limit, workbooks can still be read, edited and deleted, but no new ones stored. Deleted workbooks count, because their content stays in the database: deleting does not free space.

## Memory

The service stays within the 384 MiB of its manifest. It checks a workbook while it reads the text and builds no general JSON tree. Before a request loads content, it reserves memory from budgets that all requests share (`backend/json.rs`, the same file as in Documents and Presentations). One member gets at most half of a budget. A request that gets no memory within two seconds is refused with 503 and can be tried again. A new workbook, or a change that makes one larger, is refused with `WORKBOOK_DENSE` when PostgreSQL would need more than about 1.2 GB to build its JSON value (`MAX_WORK` in `backend/book.rs`). 450,000 cells with a value and a style of two attributes each fit. A workbook that is already stored above this opens, exports and can become smaller. `tests/limits.py`, which `tests/run-settings.sh` runs, sends the largest accepted requests one by one and at the same time.

## Settings

The hosted editor keeps each member's theme on the server ([PRD 0071](prds/Done/0071-spreadsheets-settings.md)). Without a choice, or with **View > Theme > Match workspace**, the editor follows the workspace theme. After building the images, `tests/run-settings.sh` checks the settings service against PostgreSQL and Authorization, and `tests/settings-browser.mjs` checks migration and offline use in Chromium. The commands are in `.github/workflows/ci.yml`.

## Deleting an organization's data

An uninstall keeps the data. [maintenance/README.md](maintenance/README.md) describes the operation that deletes one organization's data, for the platform's purge. `bash tests/purge.sh` checks it against every migration, and fails when a migration adds a table that the operation does not know.
