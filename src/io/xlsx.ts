import { verifyXlsxArchive } from './archive';
// XLSX import/export via ExcelJS (MIT). The supported subset is documented in
// docs/FILE-FORMATS.md; anything outside it is listed in the fidelity report.
import type ExcelJSType from 'exceljs';
import { Sheet } from '../model/sheet';
import { newId, Workbook } from '../model/workbook';
import type { Border, BorderStyle, Cell, CellStyle, CondFormat, Validation, WorkbookJSON, NamedRange } from '../model/types';
import { DEFAULT_COLS, DEFAULT_ROWS, DEFAULT_COL_WIDTH, DEFAULT_ROW_HEIGHT } from '../model/types';
import { cellKey, colToName, keyCol, keyRow, isError, type Rect, type Scalar } from '../engine/types';
import { rewriteRefs, shiftFormula, tokenize } from '../engine/parser';
import { textToNumber } from '../engine/format';
import { needsArray, withIntersection, withoutIntersection } from '../engine/arrays';
import { absRangeText, parseA1, parseRangeRef, rangeText } from '../model/a1';
import { fromExcelFormula, inlineNames, readsExternalData, resolveTables, toExcelFormula, unknownFunctions, type Table } from './formulas';
import { readParts, type PackageParts, type RawValidation } from './parts';
import { checkModel, type ReadModel } from './limits';
import { readTheme, resolveColor, type OfficeColor } from './colors';
import type { FidelityReport } from '../services/types';

/** The entry that the editor uses, src/io/exceljs.js, exports nothing else. */
type ExcelJS = Pick<typeof ExcelJSType, 'Workbook'>;

async function loadExcelJS(): Promise<ExcelJS> {
  const mod = (await import('exceljs')) as unknown as { default?: ExcelJS } & ExcelJS;
  return mod.default ?? mod;
}

const EPOCH = Date.UTC(1899, 11, 30);
/** Days between the 1900 and 1904 date systems. */
const MAC_EPOCH_DAYS = 1462;
const dateToSerial = (d: Date) => (d.getTime() - EPOCH) / 86_400_000;

const hexToArgb = (h: string) => 'FF' + h.replace('#', '').toUpperCase();

const BORDER_STYLES: BorderStyle[] = ['thin', 'medium', 'thick', 'dashed', 'dotted', 'double'];

/** A number format that shows only a time or a duration. Colours, locales and conditions in brackets are not date parts. */
function isTimeOnly(format: string): boolean {
  const f = format.replace(/"[^"]*"|\\.|[_*]./g, '').replace(/\[(?!(?:h+|m+|s+)\])[^\]]*\]/gi, '');
  return /[hs]/i.test(f) && !/[dy]/i.test(f);
}

// ---------------------------------------------------------------- import

/** What the editor's server accepts in one workbook. */
const MAX_CELLS = 450_000;
const MAX_SHEETS = 64;
const MAX_LIST = 20_000;
const MAX_NAMES = 4096;
const MAX_FORMULA = 4096;
const MAX_TEXT = 32_768; // bytes
/** Longer than Excel allows. Such a formula is not even read. */
const MAX_SOURCE = 16_384;
/** Cells of all array formulas in a file. */
const MAX_ARRAY = 1_000_000;
/** Empty cells whose borders and fills are kept. Formats alone must not make a workbook too large to store. */
const MAX_BLANKS = 100_000;
/** ValueType.Null of ExcelJS, which our own entry src/io/exceljs.js does not export. */
const NO_VALUE = 0;
const MAX_WITH_BLANKS = 12 * 1024 * 1024;
/** Characters in all cells of a file. Many cells can point to one long text or share one long formula. */
const MAX_CHARACTERS = 50_000_000;
const MAX_NAME_DEPTH = 64;
/** Characters that named formulas and the copies of shared formulas may add to all formulas of a file. */
const MAX_EXPANSION = 16_000_000;

class FormulaTooLong extends Error {}
/** True when the text has more than `max` bytes. */
const exceeds = (text: string, max: number) => text.length > max || (text.length * 3 > max && new TextEncoder().encode(text).length > max);

/** The text as the server accepts it. */
function fitText(text: string, lost: Set<string>): string {
  if (text.includes('\0')) text = text.replaceAll('\0', '');
  if (!exceeds(text, MAX_TEXT)) return text;
  lost.add(`Text longer than ${MAX_TEXT.toLocaleString('en-US')} bytes was shortened.`);
  const cut = new Uint8Array(MAX_TEXT);
  return text.slice(0, new TextEncoder().encodeInto(text, cut).read);
}

type CellValue = number | string | boolean | { error: string } | null;

export async function importXLSX(data: ArrayBuffer, title: string): Promise<{ doc: WorkbookJSON; report: FidelityReport }> {
  const { losses: lost, read } = await verifyXlsxArchive(data);
  const parts = readParts(read, MAX_SHEETS);
  for (const loss of parts.lost) lost.add(loss);
  const ExcelJS = await loadExcelJS();
  const x = new ExcelJS.Workbook();
  // ExcelJS stores names and validation rules cell by cell, so one rule on a whole column takes a million entries.
  // It also fails on absolute links to tables, drawings and notes, which openpyxl writes. parts.ts reads all of these.
  Object.defineProperty(x.definedNames, 'model', { get: () => [], set: () => {} });
  // ExcelJS gives the workbook everything it has read at once. Only then does it build the sheets.
  Object.defineProperty(x, 'model', { set: (model: ReadModel) => {
    checkModel(model);
    Reflect.set(Object.getPrototypeOf(x), 'model', model, x);
  } });
  const loader = x.xlsx as unknown as { _processWorksheetRelsEntry(stream: unknown, model: { worksheetRels: Record<string, { Type: string }[]> }, sheetNo: string): Promise<void> };
  const readRels = loader._processWorksheetRelsEntry.bind(loader);
  loader._processWorksheetRelsEntry = async (stream, model, sheetNo) => {
    await readRels(stream, model, sheetNo);
    model.worksheetRels[sheetNo] = (model.worksheetRels[sheetNo] ?? []).filter((rel) => !/\/(comments|vmlDrawing)$/.test(rel.Type));
  };
  await x.xlsx.load(data, { ignoreNodes: ['dataValidations', 'tableParts', 'drawing', 'legacyDrawing', 'picture'] } as Partial<ExcelJSType.XlsxReadOptions>);
  if (x.worksheets.length > MAX_SHEETS) throw new Error(`The file has more than ${MAX_SHEETS} worksheets.`);
  const theme = readTheme((x as unknown as { _themes?: Record<string, string> })._themes?.theme1);
  const notes = new Set<string>();
  const macEpoch = x.properties.date1904 === true;
  if (macEpoch) notes.add('Converted calendar dates from the 1904 date system to the 1900 system. Raw numbers and numeric constants in formulas are unchanged. Check formulas that use date serial numbers.');
  const sheets = x.worksheets.map((ws) => new Sheet(newId('s'), ws.name));
  const idByName = new Map(sheets.map((s) => [s.name.toLowerCase(), s.id]));
  const { names, convert, grow, isRange, rangeOf } = formulaReader(parts, idByName, lost, notes);
  /** Results stored in the file, to compare with this engine. */
  const stored: { s: Sheet; r: number; c: number; v: CellValue }[] = [];
  let cellCount = 0;
  let arrayCells = 0;
  let characters = 0;
  // Cells with the same text share it, so that each text is put together and measured only once.
  const joined = new Map<object, string>();
  const join = (runs: { text: string }[]) => {
    let text = joined.get(runs);
    if (text === undefined) joined.set(runs, (text = runs.map((t) => t.text).join('')));
    return text;
  };
  const fitted = new Map<string, string>();
  const fit = (text: string) => {
    if (text.length < 1000) return fitText(text, lost);
    let short = fitted.get(text);
    if (short === undefined) fitted.set(text, (short = fitText(text, lost)));
    return short;
  };
  const blanks: { s: Sheet; r: number; c: number; style: CellStyle }[] = [];
  const blankLosses = new Set<string>();
  const countCell = () => {
    if (++cellCount > MAX_CELLS) throw new Error(`The file has more than ${MAX_CELLS.toLocaleString('en-US')} used cells. The file was not imported.`);
  };

  x.worksheets.forEach((ws, index) => {
    const s = sheets[index];
    if ((ws as unknown as { sheetProtection?: unknown }).sheetProtection) lost.add('Sheet protection was not imported; its cells can be edited.');
    if (ws.autoFilter) lost.add('Filters were not imported. Rows they had hidden stay hidden.');
    if (ws.state && ws.state !== 'visible') notes.add(`Hidden sheet "${ws.name}" was imported as a visible sheet.`);
    let maxR = 0, maxC = 0;
    /** Cells filled by an array formula in another cell. */
    const spilled = new Set<number>();
    /** Converted shared formulas by the address of their first cell. Undefined when too long. */
    const shared = new Map<string, string | undefined>();
    ws.eachRow({ includeEmpty: true }, (row, rn) => {
      const r = rn - 1;
      if (row.height && Math.abs(row.height * (4 / 3) - DEFAULT_ROW_HEIGHT) > 1) s.meta.rowSizes.push([r, Math.round(row.height * (4 / 3))]);
      if (row.hidden) s.meta.hiddenRows.push(r);
      row.eachCell({ includeEmpty: false }, (cell, cn) => {
        const c = cn - 1;
        const out: Cell = {};
        // ExcelJS repeats the first cell's value in every cell of a merged area.
        const v = cell.isMerged && cell.master !== cell ? null : (cell.value as unknown);
        const number = (value: unknown): CellValue => {
          if (!(value instanceof Date)) return (value ?? null) as CellValue;
          // ExcelJS has already converted calendar values to UTC using the workbook epoch.
          // Clock times and elapsed durations must retain their original fraction of a day.
          const serial = dateToSerial(value);
          if (!Number.isFinite(serial)) throw new Error('Invalid XLSX calendar date.');
          return macEpoch && isTimeOnly(cell.numFmt ?? '') ? serial - MAC_EPOCH_DAYS : serial;
        };
        const f = v && typeof v === 'object' ? (v as { formula?: string; sharedFormula?: string; shareType?: string; ref?: string }) : {};
        if (f.formula || f.sharedFormula) {
          const master = f.sharedFormula ? ws.getCell(f.sharedFormula) : cell;
          // The master's own text is moved here, because ExcelJS also changes text inside quotes.
          const source = (master.value as { formula?: string } | null)?.formula ?? '';
          const array = f.shareType === 'array';
          let text = f.sharedFormula ? shared.get(master.address) : undefined;
          if (!f.sharedFormula || !shared.has(master.address)) {
            try {
              text = convert(source, ws.name, Number(master.row) - 1);
            } catch (e) {
              if (!(e instanceof FormulaTooLong)) throw e;
            }
            if (f.sharedFormula) shared.set(master.address, text);
          }
          if (text !== undefined && f.sharedFormula) {
            grow(text.length);
            text = shiftFormula(text, r - (Number(master.row) - 1), c - (Number(master.col) - 1));
          }
          if (text !== undefined && !array) text = intersect(text, isRange);
          const result = number(cell.result);
          if (text === undefined || exceeds(text, MAX_FORMULA)) {
            lost.add(`Formulas longer than ${MAX_FORMULA} characters were replaced by their last results.`);
            if (result !== null && typeof result !== 'object') out.v = result;
          } else {
            out.f = text;
            const toks = tokenize(text);
            if (toks.some((t) => t.type === 'bad')) lost.add('Unsupported formula syntax was retained for inspection. Cached answers were discarded.');
            const unknown = unknownFunctions(toks);
            if (unknown.length) lost.add(`Unsupported functions (cells show #NAME?): ${[...new Set(unknown)].join(', ')}`);
            else if (result !== null) stored.push({ s, r, c, v: result });
          }
          const area = array && f.ref ? parseA1(f.ref) : null;
          if (area && (arrayCells += (area.r2 - area.r1 + 1) * (area.c2 - area.c1 + 1)) > MAX_ARRAY) throw new Error(`The array formulas in this file cover more than ${MAX_ARRAY.toLocaleString('en-US')} cells. The file was not imported.`);
          if (area) for (let i = area.r1; i <= area.r2; i++) for (let j = area.c1; j <= area.c2; j++) if (i !== r || j !== c) spilled.add(cellKey(i, j));
        } else if (f.shareType) {
          const result = number(cell.result);
          if (result !== null && typeof result !== 'object') out.v = result;
          lost.add('What-if data tables were imported as fixed values.');
        } else if (v === null || v === undefined) {
          /* style only */
        } else if (v instanceof Date) out.v = number(v) as number;
        else if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') out.v = v;
        else if (typeof v === 'object') {
          const o = v as { richText?: { text: string }[]; text?: string | { richText?: { text: string }[] }; hyperlink?: string; error?: string };
          if (o.hyperlink !== undefined) {
            out.v = typeof o.text === 'string' ? o.text : (o.text?.richText ? join(o.text.richText) : String(o.hyperlink));
            lost.add('Hyperlinks were imported as plain text.');
          } else if (o.richText) {
            out.v = join(o.richText);
            notes.add('Rich text inside cells was flattened to plain text.');
          } else if (o.error) out.f = o.error;
        }
        if (spilled.has(cellKey(r, c)) && out.f === undefined) {
          // The array formula fills this cell again.
          if (out.v !== undefined) stored.push({ s, r, c, v: out.v });
          delete out.v;
        }
        if (typeof out.v === 'string') out.v = fit(out.v);
        characters += (out.f?.length ?? 0) + (typeof out.v === 'string' ? out.v.length : 0);
        if (characters > MAX_CHARACTERS) throw new Error(`The cells in this file hold more than ${MAX_CHARACTERS.toLocaleString('en-US')} characters. The file was not imported.`);
        const st = importStyle(cell, lost, theme);
        if (st) out.s = st;
        if (out.v !== undefined || out.f !== undefined || out.s) {
          countCell();
          s.cells.set(cellKey(r, c), out);
          maxR = Math.max(maxR, r + 1);
          maxC = Math.max(maxC, c + 1);
        }
      });
      // ExcelJS leaves out cells without a value above, also when they have a border.
      (row as unknown as { _cells: ExcelJSType.Cell[] })._cells.forEach((cell, c) => {
        if (cell.type !== NO_VALUE || blanks.length > MAX_BLANKS) return;
        const losses = new Set<string>(), style = importStyle(cell, losses, theme);
        if (!style?.borders && !style?.fill) return;
        blanks.push({ s, r, c, style });
        for (const loss of losses) blankLosses.add(loss);
      });
    });
    const own = parts.sheets.get(ws.name.toLowerCase());
    for (const { ref, text } of own?.notes ?? []) {
      const at = parseA1(ref);
      if (!at || !text) continue;
      const k = cellKey(at.r1, at.c1);
      if (!s.cells.has(k)) countCell();
      s.cells.set(k, { ...s.cells.get(k), note: fitText(text, lost) });
      maxR = Math.max(maxR, at.r1 + 1);
      maxC = Math.max(maxC, at.c1 + 1);
    }
    const convertRule = (f: string) => convert(f, ws.name, -1);
    const importRule = (list: unknown[], run: () => void) => {
      if (list.length >= MAX_LIST) return void lost.add(tooMany(ws.name));
      try {
        run();
      } catch (e) {
        if (!(e instanceof FormulaTooLong)) throw e;
        lost.add(`Rules with formulas longer than ${MAX_FORMULA} characters were not imported.`);
      }
    };
    for (const rule of own?.validations ?? []) importRule(s.meta.validations, () => importValidation(s, rule, convertRule, rangeOf, lost, notes, macEpoch));
    // columns
    const colCount = Math.max(ws.columnCount, maxC);
    const defW = ws.properties.defaultColWidth;
    for (let c = 1; c <= colCount; c++) {
      const col = ws.getColumn(c);
      const w = col.width ?? defW ?? 8.43;
      const px = Math.round(w * 7 + 5);
      if (Math.abs(px - DEFAULT_COL_WIDTH) > 1) s.meta.colSizes.push([c - 1, px]);
      if (col.hidden) s.meta.hiddenCols.push(c - 1);
    }
    // merges
    const merges = ((ws.model as unknown as { merges?: string[] }).merges ?? []) as string[];
    for (const m of merges) {
      const r = parseA1(m);
      if (r) s.meta.merges.push(r);
    }
    // frozen panes
    const view = ws.views?.[0] as { state?: string; xSplit?: number; ySplit?: number } | undefined;
    if (view?.state === 'frozen') s.meta.frozen = { rows: view.ySplit ?? 0, cols: view.xSplit ?? 0 };
    else if (view?.state === 'split') notes.add('Split panes were not imported.');
    const tab = (ws.properties as { tabColor?: OfficeColor }).tabColor;
    if (tab) s.meta.tabColor = resolveColor(tab, theme) ?? null;
    // conditional formatting
    const cfs = (ws as unknown as { conditionalFormattings?: { ref: string; rules: Record<string, unknown>[] }[] }).conditionalFormattings ?? [];
    for (const { ref, rules } of cfs) for (const rule of rules) importRule(s.meta.condFormats, () => importCondFormat(s, { ref, rules: [rule] }, convertRule, lost, theme));
    for (const key of ['rowSizes', 'colSizes', 'hiddenRows', 'hiddenCols', 'merges'] as const)
      if (s.meta[key].length > MAX_LIST) {
        (s.meta[key] as unknown[]).length = MAX_LIST;
        lost.add(tooMany(ws.name));
      }
    s.meta.dims = { rows: Math.min(1_048_576, Math.max(DEFAULT_ROWS, maxR + 100)), cols: Math.min(16_384, Math.max(DEFAULT_COLS, maxC + 2, colCount)) };
  });

  notes.add('Charts, images, pivot tables and threaded comments are outside the XLSX import subset.');
  if (!sheets.length) throw new Error('The XLSX file contains no usable worksheets.');
  const write = (): WorkbookJSON => ({ format: 'fuzzypeanut-sheets', version: 1, title, sheets: sheets.map((s) => s.toJSON()), names });
  let doc = write();
  if (blanks.length) {
    const fits = blanks.length <= MAX_BLANKS && cellCount + blanks.length <= MAX_CELLS;
    if (fits) for (const { s, r, c, style } of blanks) {
      const k = cellKey(r, c), { rows, cols } = s.meta.dims;
      s.cells.set(k, { ...s.cells.get(k), s: style });
      s.meta.dims = { rows: Math.min(1_048_576, Math.max(rows, r + 101)), cols: Math.min(16_384, Math.max(cols, c + 3)) };
    }
    const all = fits ? write() : doc;
    if (fits && new TextEncoder().encode(JSON.stringify(all)).length <= MAX_WITH_BLANKS) {
      doc = all;
      for (const loss of blankLosses) lost.add(loss);
    } else lost.add('Borders and fills of empty cells were not imported, because the workbook would become too large.');
  }
  const different = compareResults(doc, stored, macEpoch);
  if (different) lost.add(different);
  return {
    doc,
    report: { lost: [...lost], notes: [...notes] },
  };
}

const tooMany = (sheet: string) => `Sheet "${sheet}" has more than ${MAX_LIST.toLocaleString('en-US')} rules or hidden, resized or merged areas of one kind. The rest were not imported.`;

function intersect(formula: string, isRange: (name: string) => boolean): string {
  if (!/[:A-Za-z]/.test(formula)) return formula;
  try {
    return withIntersection(formula, isRange);
  } catch {
    return formula; // shown as an error, with the original text
  }
}

/** Reads names and tables, and returns how to turn formulas of the file into formulas of the editor. */
function formulaReader(parts: PackageParts, idByName: Map<string, string>, lost: Set<string>, notes: Set<string>) {
  const tables = new Map<string, Table>();
  for (const sheet of parts.sheetNames)
    for (const t of parts.sheets.get(sheet.toLowerCase())?.tables ?? []) {
      const rect = parseA1(t.ref);
      if (rect) tables.set(t.name.toLowerCase(), { ...t, sheet, rect });
    }
  if (tables.size) lost.add('Excel tables were imported as plain cells, without their style and filters. Formulas that used their names now use cell references.');

  const names: NamedRange[] = [];
  const global = new Map<string, string>();
  const local = new Map<string, string>(); // sheet name, line break, name
  const key = (sheet: string, name: string) => sheet.toLowerCase() + '\n' + name.toUpperCase();
  const plain = (f: string, sheet: string, row: number) => {
    if (readsExternalData(f)) throw new Error('Formulas using external data are unsupported. The file was not imported.');
    return fromExcelFormula(resolveTables(f, tables, { sheet, row }));
  };
  /** Expanded names by sheet and name. Null while a name is being expanded, and when it refers to itself or gets too long. */
  const expanded = new Map<string, string | null>();
  const expand = (f: string, sheet: string, depth: number): string | undefined => {
    let broken = false;
    const text = inlineNames(f, (name) => {
      const content = local.get(key(sheet, name)) ?? global.get(name);
      if (content === undefined) return undefined;
      const id = key(sheet, name);
      let full = expanded.get(id);
      if (full === undefined) {
        expanded.set(id, null);
        full = (depth < MAX_NAME_DEPTH ? expand(content, sheet, depth + 1) : undefined) ?? null;
        expanded.set(id, full);
      }
      if (full === null) {
        broken = true;
        lost.add('Named formulas that refer to themselves or are too long were not written out. Formulas that use them show #NAME?');
        return undefined;
      }
      if (content.startsWith('(')) notes.add('Named formulas and constants were written out in the formulas that use them.');
      return full;
    }, MAX_FORMULA);
    // A name that contains a broken name is broken too, whatever the order in which they are used.
    return broken && depth > 0 ? undefined : text;
  };
  let added = 0;
  const grow = (length: number) => {
    if ((added += length) > MAX_EXPANSION) throw new Error('The named and shared formulas in this file are too large to write out. The file was not imported.');
  };
  const convert = (f: string, sheet: string, row: number): string => {
    if (f.length > MAX_SOURCE) throw new FormulaTooLong();
    const own = plain(f, sheet, row);
    if (exceeds(own, MAX_FORMULA)) throw new FormulaTooLong();
    if (!global.size && !local.size) return own;
    const text = expand(own, sheet, 0);
    if (text === undefined) throw new FormulaTooLong();
    grow(Math.max(0, text.length - own.length));
    return text;
  };
  const used = new Set(parts.names.filter((n) => n.sheet === undefined).map((n) => n.name.toUpperCase()));
  for (const n of parts.names) {
    if (/^_xlnm\./i.test(n.name)) {
      if (/print_/i.test(n.name)) notes.add('Print areas and other built-in names were not imported.');
      continue;
    }
    if (/^_xl/i.test(n.name)) continue; // written by Excel for its own use
    const owner = n.sheet === undefined ? undefined : parts.sheetNames[n.sheet];
    const text = n.text.length > MAX_SOURCE ? '' : plain(n.text, owner ?? '', -1);
    if (!text || exceeds(text, MAX_FORMULA)) {
      lost.add(`Named range "${n.name.slice(0, 255)}" (non-rectangular, relative, broken or too long) was not imported.`);
      continue;
    }
    const ref = parseRangeRef(text);
    const sheetId = ref?.sheet !== undefined ? idByName.get(ref.sheet.toLowerCase()) : undefined;
    if (ref && sheetId) {
      // A local name becomes a workbook name unless another sheet uses the same name.
      if (owner === undefined || !used.has(n.name.toUpperCase())) names.push({ name: n.name, sheetId, rect: ref.rect });
      else local.set(key(owner, n.name), absRangeText(ref.rect, ref.sheet));
      used.add(n.name.toUpperCase());
      if (names.length > MAX_NAMES) throw new Error(`The file has more than ${MAX_NAMES.toLocaleString('en-US')} named ranges. The file was not imported.`);
      continue;
    }
    const toks = tokenize(text);
    const fixed = toks.every((t) => t.type !== 'ref' || (t.ref!.sheet !== undefined && t.text.replace(/^.*!/, '').split(':').every((x) => /^\$?[A-Z]*\$?\d*$/i.test(x) && x.replace(/[^$]/g, '').length === (/[A-Z]/i.test(x) ? 1 : 0) + (/\d/.test(x) ? 1 : 0))));
    if (!toks.length || !fixed || toks.some((t) => t.type === 'bad' || t.type === 'referr' || (t.type === 'comma' && !toks.some((u) => u.type === 'func')))) {
      lost.add(`Named range "${n.name}" (non-rectangular, relative, broken or too long) was not imported.`);
      continue;
    }
    if (owner === undefined) global.set(n.name.toUpperCase(), `(${text})`);
    else local.set(key(owner, n.name), `(${text})`);
  }
  const wide = new Set(names.filter((n) => n.rect.r1 !== n.rect.r2 || n.rect.c1 !== n.rect.c2).map((n) => n.name.toUpperCase()));
  return {
    names,
    convert,
    grow,
    isRange: (name: string) => wide.has(name.toUpperCase()),
    /** The text itself if it is a range, or the range behind a name. */
    rangeOf: (f: string) => {
      if (parseRangeRef(f)) return f;
      const n = names.find((x) => x.name.toUpperCase() === f.trim().toUpperCase());
      const sheet = n && [...idByName].find(([, id]) => id === n.sheetId)?.[0];
      return n && sheet ? absRangeText(n.rect, parts.sheetNames.find((x) => x.toLowerCase() === sheet)) : undefined;
    },
  };
}

/** Name the formulas whose result here is not the one stored in the file. */
function compareResults(doc: WorkbookJSON, stored: { s: Sheet; r: number; c: number; v: CellValue }[], macEpoch: boolean): string | undefined {
  if (!stored.length) return undefined;
  const wb = Workbook.fromJSON(doc);
  const volatile = wb.engine.volatileCells();
  const show = (v: CellValue) => (v && typeof v === 'object' ? v.error : typeof v === 'string' ? JSON.stringify(v.slice(0, 30)) : String(v));
  const found: string[] = [];
  let count = 0;
  for (const { s, r, c, v } of stored) {
    if (volatile.has(`${s.id}:${cellKey(r, c)}`)) continue;
    const here = wb.value(s.id, r, c);
    const mine: CellValue = isError(here) ? { error: here.code } : here;
    let same: boolean;
    if (typeof v === 'number' && (typeof mine === 'number' || mine === null)) {
      const n = mine ?? 0, near = (x: number) => Math.abs(n - x) <= 1e-7 * Math.max(1, Math.abs(n), Math.abs(x));
      same = near(v) || (macEpoch && near(v + MAC_EPOCH_DAYS));
    } else if (v && mine && typeof v === 'object' && typeof mine === 'object') same = v.error === mine.error;
    else same = (mine ?? '') === (v ?? '');
    if (same) continue;
    count++;
    if (found.length < 5) found.push(`${rangeText({ r1: r, c1: c, r2: r, c2: c }, s.name)} (file ${show(v)}, here ${show(mine)})`);
  }
  return count ? `${count.toLocaleString('en-US')} formula result${count === 1 ? ' differs' : 's differ'} from the file: ${found.join(', ')}${count > found.length ? ' and more' : ''}.` : undefined;
}

function importStyle(cell: ExcelJSType.Cell, lost: Set<string>, theme: string[]): CellStyle | undefined {
  const st: CellStyle = {};
  const f = cell.font;
  if (f) {
    // Excel's default fonts and Arial 10 (our default) all map to the app default font.
    if (f.name && !['Calibri', 'Aptos Narrow', 'Arial'].includes(f.name)) {
      if (/^[\p{L}\p{N} _,-]{1,60}$/u.test(f.name)) st.font = f.name;
      else lost.add('Fonts with unusual names use the default font.');
    }
    if (f.size && f.size !== 11 && f.size !== 10) st.size = f.size;
    if (f.bold) st.bold = true;
    if (f.italic) st.italic = true;
    if (f.underline) st.underline = true;
    if (f.strike) st.strike = true;
    const col = resolveColor(f.color as OfficeColor, theme);
    if (col && col !== '#000000') st.color = col;
  }
  const fill = cell.fill as { type?: string; pattern?: string; fgColor?: OfficeColor } | undefined;
  if (fill?.type === 'pattern' && fill.pattern === 'solid') {
    const c = resolveColor(fill.fgColor, theme);
    if (c) st.fill = c;
  } else if (fill?.type === 'pattern' && !['none', 'gray125'].includes(fill.pattern ?? 'none')) lost.add('Pattern fills were dropped.');
  else if (fill?.type === 'gradient') lost.add('Gradient fills were dropped.');
  const a = cell.alignment;
  if (a) {
    if (a.horizontal === 'left' || a.horizontal === 'center' || a.horizontal === 'right') st.halign = a.horizontal;
    if (a.vertical === 'top' || a.vertical === 'bottom') st.valign = a.vertical;
    if (a.vertical === 'middle') st.valign = 'middle';
    if (a.wrapText) st.wrap = true;
    if (a.textRotation) lost.add('Rotated text is shown horizontally.');
  }
  if (cell.numFmt && cell.numFmt !== 'General') st.fmt = cell.numFmt;
  const b = cell.border;
  if (b) {
    const conv = (x?: Partial<ExcelJSType.Border>): Border | undefined => {
      if (!x?.style) return undefined;
      const style = (BORDER_STYLES.includes(x.style as BorderStyle) ? x.style : x.style.includes('ashDot') || x.style.includes('ashed') ? 'dashed' : x.style === 'hair' ? 'dotted' : 'thin') as BorderStyle;
      return { style, color: resolveColor(x.color as OfficeColor, theme) ?? '#000000' };
    };
    const borders = { top: conv(b.top), bottom: conv(b.bottom), left: conv(b.left), right: conv(b.right) };
    if (Object.values(borders).some(Boolean)) {
      for (const k of Object.keys(borders) as (keyof typeof borders)[]) if (!borders[k]) delete borders[k];
      st.borders = borders;
    }
  }
  return Object.keys(st).length ? st : undefined;
}

function importValidation(s: Sheet, dv: RawValidation, convert: (f: string) => string, rangeOf: (f: string) => string | undefined, lost: Set<string>, notes: Set<string>, macEpoch: boolean) {
  const ranges = dv.sqref.split(/\s+/).map(parseA1).filter((r): r is Rect => !!r);
  if (!ranges.length || dv.type === 'none') return;
  if (dv.prompt) lost.add('Input messages of data validation were not imported.');
  const add = (rule: Omit<Validation, 'id' | 'ranges' | 'strict'>) => s.meta.validations.push({ id: newId('v'), ranges, strict: dv.strict, ...rule });
  const op = OPERATORS[dv.operator];
  // Some programs write a second limit that the operator does not use.
  const [f0 = '', f1 = ''] = dv.formulas.slice(0, op?.endsWith('etween') ? 2 : 1);
  if (dv.type === 'list') {
    if (/^"[^]*"$/.test(f0)) return void add({ type: 'list', values: f0.slice(1, -1).replace(/""/g, '"').split(',').map((v) => v.trim()), showDropdown: dv.dropdown });
    const source = rangeOf(convert(f0));
    if (!source) return void lost.add('Lists calculated by a formula were not imported as data validation.');
    return void add({ type: 'listRange', values: [source], showDropdown: dv.dropdown });
  }
  if (dv.type === 'custom') return void add({ type: 'formula', values: [convert(f0)] });

  const literal = (f: string) => (f === '' || Number.isFinite(Number(f)) ? f : null);
  const limits = [literal(f0), literal(f1)];
  if (op && dv.type === 'decimal' && !limits.includes(null)) return void add({ type: 'number', op, values: limits as string[] });
  if (op && dv.type === 'date' && !limits.includes(null)) {
    return void add({ type: 'date', op, values: (limits as string[]).map((f) => {
      if (f === '') return '';
      const serial = Number(f) + (macEpoch ? MAC_EPOCH_DAYS : 0);
      return Number.isInteger(serial) && serial >= 0 && serial < 2_958_466 ? new Date(EPOCH + serial * 86_400_000).toISOString().slice(0, 10) : String(serial);
    }) });
  }
  if (!op || !['whole', 'decimal', 'date', 'time', 'textLength'].includes(dv.type)) return void lost.add(`Data validation of type "${dv.type}" was not imported.`);
  // The editor has no such rule, but a formula that does the same.
  const cell = topLeft(ranges);
  const shift = dv.type === 'date' && macEpoch ? '+' + MAC_EPOCH_DAYS : '';
  const [a, b] = [f0, f1].map((f, i) => (limits[i] ?? `(${convert(f)})`) + (limits[i] === null ? '' : shift));
  const value = dv.type === 'textLength' ? `LEN(${cell})` : cell;
  const tests = dv.type === 'textLength' ? [] : [`ISNUMBER(${cell})`];
  if (dv.type === 'whole') tests.push(`${cell}=INT(${cell})`);
  tests.push(compare(value, op, a, b));
  notes.add('Validation rules for whole numbers, times, text lengths and calculated limits were imported as formulas.');
  add({ type: 'formula', values: [tests.length > 1 ? `AND(${tests.join(',')})` : tests[0]] });
}

const OPERATORS: Record<string, NonNullable<Validation['op']>> = {
  between: 'between', notBetween: 'notBetween', greaterThan: 'gt', greaterThanOrEqual: 'gte', lessThan: 'lt', lessThanOrEqual: 'lte', equal: 'eq', notEqual: 'neq',
};
/** Rules apply to the first cell of their ranges and shift from there. */
const topLeft = (ranges: Rect[]) => rangeText({ r1: Math.min(...ranges.map((r) => r.r1)), c1: Math.min(...ranges.map((r) => r.c1)), r2: 0, c2: 0 }).split(':')[0];
function compare(x: string, op: string, a: string, b: string): string {
  if (op === 'between') return `AND(${x}>=MIN(${a},${b}),${x}<=MAX(${a},${b}))`;
  if (op === 'notBetween') return `OR(${x}<MIN(${a},${b}),${x}>MAX(${a},${b}))`;
  return x + { gt: '>', gte: '>=', lt: '<', lte: '<=', eq: '=', neq: '<>' }[op] + a;
}

/** Recognize the formulas that the export writes for text rules. */
function textRule(f: string, cell: string): [CondFormat['type'], string[]] | null {
  if (f === `LEN(TRIM(${cell}))=0`) return ['empty', []];
  if (f === `LEN(TRIM(${cell}))>0`) return ['notEmpty', []];
  const m = /^(NOT\(ISERROR\(SEARCH\(|ISERROR\(SEARCH\(|LEFT\([A-Z]+\d+,\d+\)=|RIGHT\([A-Z]+\d+,\d+\)=)"((?:[^"]|"")+)"/.exec(f);
  if (!m) return null;
  const text = m[2].replace(/""/g, '"');
  const type = m[1].startsWith('NOT') ? 'textContains' : m[1].startsWith('IS') ? 'textNotContains' : m[1].startsWith('LEFT') ? 'textStarts' : 'textEnds';
  const same = { textContains: `NOT(ISERROR(SEARCH("${m[2]}",${cell})))`, textNotContains: `ISERROR(SEARCH("${m[2]}",${cell}))`, textStarts: `LEFT(${cell},${text.length})="${m[2]}"`, textEnds: `RIGHT(${cell},${text.length})="${m[2]}"` }[type];
  return same === f ? [type, [text]] : null;
}

function importCondFormat(s: Sheet, cf: { ref: string; rules: Record<string, unknown>[] }, convert: (f: string) => string, lost: Set<string>, theme: string[]) {
  const ranges = cf.ref.split(/\s+/).map(parseA1).filter((x): x is Rect => !!x);
  if (!ranges.length) return;
  const cell = topLeft(ranges);
  // Statistics of the formatted cells need one range.
  const area = ranges.length === 1 ? absRangeText(ranges[0]) : undefined;
  for (const rule of cf.rules) {
    const style = rule.style as { font?: { bold?: boolean; italic?: boolean; underline?: unknown; strike?: boolean; color?: OfficeColor }; fill?: { bgColor?: OfficeColor; fgColor?: OfficeColor }; border?: unknown; numFmt?: unknown } | undefined;
    const st: CondFormat['style'] = {};
    if (style?.font?.bold) st.bold = true;
    if (style?.font?.italic) st.italic = true;
    if (style?.font?.underline && style.font.underline !== 'none') st.underline = true;
    if (style?.font?.strike) st.strike = true;
    const fc = resolveColor(style?.font?.color, theme);
    if (fc) st.color = fc;
    const fill = resolveColor(style?.fill?.bgColor, theme) ?? resolveColor(style?.fill?.fgColor, theme);
    if (fill) st.fill = fill;
    if (style?.border || style?.numFmt) lost.add('Borders and number formats of conditional formats were not imported.');
    const formulae = (rule.formulae as unknown[] | undefined)?.map(String) ?? [];
    const add = (type: CondFormat['type'], values: string[] = [], scale?: CondFormat['scale']) =>
      s.meta.condFormats.push({ id: newId('cf'), ranges: ranges.map((r) => ({ ...r })), style: st, type, values, ...(scale ? { scale } : {}) });
    // Text rules name their kind as the type or, for some, as the operator.
    const kind = rule.type === 'containsText' ? String(rule.operator ?? 'containsText') : String(rule.type);
    const rank = Number(rule.rank ?? 10);
    if (kind === 'cellIs' && OPERATORS[rule.operator as string]) {
      const op = OPERATORS[rule.operator as string];
      const literals = formulae.map((f) => (/^"[^]*"$/.test(f) ? f.slice(1, -1).replace(/""/g, '"') : f !== '' && Number.isFinite(Number(f)) ? f : null));
      if (!literals.includes(null)) add(op, literals as string[]);
      else add('formula', [compare(cell, op, ...(formulae.map((f) => `(${convert(f)})`) as [string, string]))]);
    } else if (['containsText', 'notContainsText', 'beginsWith', 'endsWith'].includes(kind)) {
      // ExcelJS keeps the formula, not always the text it looks for.
      const text = typeof rule.text === 'string' ? rule.text : /^[^"]*"((?:[^"]|"")*)"/.exec(formulae[0] ?? '')?.[1].replace(/""/g, '"');
      if (text) add(({ containsText: 'textContains', notContainsText: 'textNotContains', beginsWith: 'textStarts', endsWith: 'textEnds' } as const)[kind as 'containsText'], [text]);
      else if (formulae[0]) add('formula', [convert(formulae[0])]);
      else lost.add(`Conditional format rule type "${kind}" was not imported.`);
    } else if (kind === 'containsBlanks') add('empty');
    else if (kind === 'notContainsBlanks') add('notEmpty');
    else if (kind === 'containsErrors') add('formula', [`ISERROR(${cell})`]);
    else if (kind === 'notContainsErrors') add('formula', [`NOT(ISERROR(${cell}))`]);
    else if ((kind === 'duplicateValues' || kind === 'uniqueValues') && area) add('formula', [`AND(${cell}<>"",COUNTIF(${area},${cell})${kind === 'uniqueValues' ? '=' : '>'}1)`]);
    else if (kind === 'top10' && area) {
      const n = rule.percent ? `MAX(1,INT(COUNT(${area})*${rank}/100))` : `MIN(${rank},COUNT(${area}))`;
      add('formula', [`AND(ISNUMBER(${cell}),${cell}${rule.bottom ? '<=SMALL' : '>=LARGE'}(${area},${n}))`]);
    } else if (kind === 'aboveAverage' && area) add('formula', [`AND(ISNUMBER(${cell}),${cell}${rule.aboveAverage === false ? '<' : '>'}AVERAGE(${area}))`]);
    else if (kind === 'expression' && textRule(formulae[0] ?? '', cell)) add(...textRule(formulae[0], cell)!);
    else if (kind === 'expression' || (kind === 'timePeriod' && formulae[0])) add('formula', [convert(formulae[0] ?? '')]);
    else if (kind === 'colorScale') {
      const colors = ((rule.color as OfficeColor[]) ?? []).map((c) => resolveColor(c, theme) ?? '#ffffff');
      add('colorScale', [], colors.length === 3 ? { min: colors[0], mid: colors[1], max: colors[2] } : { min: colors[0] ?? '#ffffff', max: colors[1] ?? '#57bb8a' });
      if (((rule.cfvo as { type: string; value?: unknown }[]) ?? []).some((v) => v.type !== 'min' && v.type !== 'max' && !(v.type === 'percentile' && Number(v.value) === 50)))
        lost.add('Colour scale thresholds other than min/max were approximated.');
    } else lost.add(`Conditional format rule type "${kind}" was not imported.`);
  }
}

// ---------------------------------------------------------------- export

export async function exportXLSX(wb: Workbook): Promise<{ data: ArrayBuffer; report: FidelityReport }> {
  const ExcelJS = await loadExcelJS();
  const x = new ExcelJS.Workbook();
  x.creator = 'FuzzyPeanut Spreadsheets';
  x.created = new Date();
  const lost = new Set<string>();
  const notes = new Set<string>();

  const foreign = new Set<string>();
  // Excel recalculates when it opens the file, so results never depend on this engine alone.
  x.calcProperties = { fullCalcOnLoad: true };
  const sheetName = excelSheetNames(wb);
  if ([...sheetName].some(([from, to]) => from !== to)) lost.add('Sheet names that Excel does not accept were changed.');
  const renamed = (f: string) => rewriteRefs(f, (ref) => {
    const to = ref.sheet === undefined ? undefined : sheetName.get(wb.sheets.find((o) => o.name.toLowerCase() === ref.sheet!.toLowerCase())?.name ?? '');
    return to === undefined || to === ref.sheet ? undefined : { ...ref, sheet: to };
  });
  const write = (f: string) => toExcelFormula(renamed(f), foreign);
  const isRange = (name: string) => {
    const r = wb.getName(name)?.rect;
    return !!r && (r.r1 !== r.r2 || r.c1 !== r.c2);
  };

  for (const s of wb.sheets) {
    const ws = x.addWorksheet(sheetName.get(s.name)!, {
      views: [s.meta.frozen.rows || s.meta.frozen.cols ? { state: 'frozen', xSplit: s.meta.frozen.cols, ySplit: s.meta.frozen.rows } : {}],
      properties: { ...(s.meta.tabColor ? { tabColor: { argb: hexToArgb(s.meta.tabColor) } } : {}), defaultRowHeight: DEFAULT_ROW_HEIGHT * 0.75 } as ExcelJSType.WorksheetProperties,
    });
    ws.properties.defaultColWidth = (DEFAULT_COL_WIDTH - 5) / 7;
    if (!s.meta.gridlines) (ws.views[0] as { showGridLines?: boolean }).showGridLines = false;
    for (const [c, px] of s.meta.colSizes) ws.getColumn(c + 1).width = Math.max(0, (px - 5) / 7);
    for (const c of s.meta.hiddenCols) ws.getColumn(c + 1).hidden = true;
    // ExcelJS only writes rows that contain a cell, so anchor empty resized/hidden rows with a styled cell.
    const anchorRow = (r: number) => {
      const row = ws.getRow(r + 1);
      if (!row.hasValues && !s.cells.has(cellKey(r, 0))) ws.getCell(r + 1, 1).font = { name: 'Arial', size: 10 };
      return row;
    };
    for (const [r, px] of s.meta.rowSizes) anchorRow(r).height = px * 0.75;
    for (const r of s.meta.hiddenRows) anchorRow(r).hidden = true;

    for (const [k, cell] of s.cells) {
      const r = keyRow(k), c = keyCol(k);
      const xc = ws.getCell(r + 1, c + 1);
      if (cell.f !== undefined) {
        const result = exportResult(wb.value(s.id, r, c));
        let array: boolean | null;
        try {
          array = needsArray(cell.f, isRange);
        } catch {
          array = null;
        }
        if (array === null) {
          // Excel refuses a whole file because of one formula it cannot read.
          xc.value = '=' + cell.f;
          lost.add('Formulas with syntax errors were exported as text.');
        } else {
          const area = wb.engine.spillArea(s.id, r, c);
          if (array) {
            const rect = area ?? { r1: r, c1: c, r2: r, c2: c };
            xc.value = { formula: write(cell.f), result, shareType: 'array', ref: rectRef(rect) } as unknown as ExcelJSType.CellFormulaValue;
            for (let i = rect.r1; i <= rect.r2; i++) for (let j = rect.c1; j <= rect.c2; j++) if (i !== r || j !== c) ws.getCell(i + 1, j + 1).value = exportResult(wb.value(s.id, i, j)) as ExcelJSType.CellValue;
            if (!area?.isSingle) notes.add('Array results are written as array formulas with a fixed size. In Excel they do not grow with their data.');
          } else xc.value = { formula: write(withoutIntersection(cell.f, isRange)), result } as ExcelJSType.CellFormulaValue;
        }
      } else if (typeof cell.v === 'string' && cell.v.length > 32_767) {
        xc.value = cell.v.slice(0, 32_767);
        lost.add('Text longer than 32,767 characters was shortened to the Excel limit.');
      } else if (cell.v !== undefined && cell.v !== null) xc.value = cell.v;
      const st = cell.s ?? {};
      const fmt = st.fmt ?? (cell.f !== undefined ? wb.engine.inferredFormat(s.id, r, c) : undefined);
      if (fmt) xc.numFmt = fmt;
      xc.font = {
        name: st.font ?? 'Arial', size: st.size ?? 10, bold: !!st.bold, italic: !!st.italic, underline: !!st.underline, strike: !!st.strike,
        ...(st.color ? { color: { argb: hexToArgb(st.color) } } : {}),
      };
      if (st.fill) xc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: hexToArgb(st.fill) } };
      if (st.halign || st.valign || st.wrap)
        xc.alignment = { horizontal: st.halign, vertical: st.valign, wrapText: !!st.wrap };
      if (st.borders) {
        const conv = (b?: Border) => (b ? { style: b.style, color: { argb: hexToArgb(b.color) } } : undefined);
        xc.border = { top: conv(st.borders.top), bottom: conv(st.borders.bottom), left: conv(st.borders.left), right: conv(st.borders.right) } as ExcelJSType.Borders;
      }
      if (cell.note) xc.note = cell.note;
    }
    for (const m of s.meta.merges) ws.mergeCells(m.r1 + 1, m.c1 + 1, m.r2 + 1, m.c2 + 1);

    const rules = (ws as unknown as { dataValidations: { model: Record<string, ExcelJSType.DataValidation> } }).dataValidations.model;
    for (const v of s.meta.validations) {
      const dv = exportValidation(v, write);
      if (!dv) {
        lost.add(v.type === 'list' ? 'Lists with commas, quotes or more than 255 characters are not representable in XLSX validation.' : `Validation rule "${v.type}" is not representable in XLSX.`);
        continue;
      }
      for (const r of v.ranges) rules[rectRef(r)] ??= dv;
    }
    // conditional formatting
    for (const cf of s.meta.condFormats) {
      const rule = exportCondFormat(cf, write);
      if (!rule) {
        lost.add(`Conditional format "${cf.type}" was not exported.`);
        continue;
      }
      ws.addConditionalFormatting({ ref: cf.ranges.map(rectRef).join(' '), rules: [rule] } as unknown as ExcelJSType.ConditionalFormattingOptions);
    }
    if (s.meta.charts.length) lost.add('Charts are not exported to XLSX (they remain in the native format).');
    if (s.meta.comments.length) lost.add('Comment threads are not exported to XLSX; cell notes are.');
    if (s.meta.filter) notes.add('Filter views are exported without the filter criteria; all rows are visible in Excel.');
  }
  if (wb.engine.limitedCount) lost.add('Some formulas were not calculated because the workbook reads too many cells. They are exported with the result #NUM! until another program calculates them.');
  for (const n of wb.names.values()) {
    const sn = wb.sheetNameById(n.sheetId);
    if (!sn) continue;
    x.definedNames.add(`'${sheetName.get(sn)!.replace(/'/g, "''")}'!${absRef(n.rect)}`, n.name);
  }
  if (foreign.size) lost.add(`Excel does not have these functions and shows #NAME?: ${[...foreign].join(', ')}.`);
  const data = (await x.xlsx.writeBuffer()) as ArrayBuffer;
  return { data, report: { lost: [...lost], notes: [...notes] } };
}

/** Excel allows 31 characters and none of \\ / ? * [ ] : in a sheet name. */
function excelSheetNames(wb: Workbook): Map<string, string> {
  const out = new Map<string, string>(), used = new Set<string>();
  for (const { name } of wb.sheets) {
    const clean = name.replace(/[\\/?*[\]:]/g, '_').replace(/^'|'$/g, '_') || 'Sheet';
    let to = clean.slice(0, 31);
    for (let i = 2; used.has(to.toLowerCase()); i++) to = `${clean.slice(0, 28 - String(i).length)} (${i})`;
    used.add(to.toLowerCase());
    out.set(name, to);
  }
  return out;
}

/** A result as Excel stores it. Excel cannot read the error names that it does not have. */
function exportResult(v: Scalar): CellValue {
  if (isError(v)) return { error: ['#SPILL!', '#CALC!', '#ERROR!'].includes(v.code) ? '#VALUE!' : v.code };
  return typeof v === 'string' ? v.slice(0, 32_767) : v;
}

function rectRef(r: Rect): string {
  return r.r1 === r.r2 && r.c1 === r.c2 ? `${colToName(r.c1)}${r.r1 + 1}` : `${colToName(r.c1)}${r.r1 + 1}:${colToName(r.c2)}${r.r2 + 1}`;
}
function absRef(r: Rect): string {
  return `$${colToName(r.c1)}$${r.r1 + 1}:$${colToName(r.c2)}$${r.r2 + 1}`;
}

function exportValidation(v: Validation, write: (f: string) => string): ExcelJSType.DataValidation | null {
  const base = { allowBlank: true, showErrorMessage: true, errorStyle: v.strict ? 'stop' : 'warning' } as const;
  const op: Record<string, string> = { between: 'between', notBetween: 'notBetween', gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', neq: 'notEqual' };
  switch (v.type) {
    case 'list':
      if (v.values.some((x) => /[",]/.test(x)) || v.values.join(',').length > 255) return null;
      return { ...base, type: 'list', formulae: [`"${v.values.join(',')}"`] } as ExcelJSType.DataValidation;
    case 'listRange': return { ...base, type: 'list', formulae: [write(v.values[0])] } as ExcelJSType.DataValidation;
    case 'number':
    case 'date': {
      const limits = v.values.filter((x) => x !== '').map(textToNumber);
      if (limits.some((x) => x === null)) return null;
      // ExcelJS writes a date limit from a Date, never from a serial.
      const formulae = v.type === 'date' ? limits.map((x) => new Date(EPOCH + x! * 86_400_000)) : limits;
      return { ...base, type: v.type === 'date' ? 'date' : 'decimal', operator: op[v.op ?? 'between'], formulae } as unknown as ExcelJSType.DataValidation;
    }
    case 'formula': return { ...base, type: 'custom', formulae: [write(v.values[0] ?? 'TRUE')] } as ExcelJSType.DataValidation;
    case 'checkbox': return { ...base, type: 'list', formulae: ['"TRUE,FALSE"'] } as ExcelJSType.DataValidation;
    case 'textContains': return { ...base, type: 'custom', formulae: [`ISNUMBER(SEARCH("${(v.values[0] ?? '').replace(/"/g, '""')}",${rectRef({ ...v.ranges[0], r2: v.ranges[0].r1, c2: v.ranges[0].c1 })}))`] } as ExcelJSType.DataValidation;
  }
}

function exportCondFormat(cf: CondFormat, write: (f: string) => string): Record<string, unknown> | null {
  const style: Record<string, unknown> = {};
  if (cf.style.fill) style.fill = { type: 'pattern', pattern: 'solid', bgColor: { argb: hexToArgb(cf.style.fill) } };
  if (cf.style.color || cf.style.bold || cf.style.italic)
    style.font = { ...(cf.style.color ? { color: { argb: hexToArgb(cf.style.color) } } : {}), bold: cf.style.bold, italic: cf.style.italic };
  const tl = rectRef({ r1: cf.ranges[0].r1, c1: cf.ranges[0].c1, r2: cf.ranges[0].r1, c2: cf.ranges[0].c1 });
  const quoted = (s: string) => `"${s.replace(/"/g, '""')}"`;
  const num = (s: string) => (s === '' ? quoted(s) : String(textToNumber(s) ?? quoted(s)));
  const text = quoted(cf.values[0] ?? '');
  const ops: Record<string, string> = { gt: 'greaterThan', gte: 'greaterThanOrEqual', lt: 'lessThan', lte: 'lessThanOrEqual', eq: 'equal', neq: 'notEqual', between: 'between', notBetween: 'notBetween' };
  if (ops[cf.type]) return { type: 'cellIs', operator: ops[cf.type], formulae: cf.values.slice(0, cf.type.includes('etween') ? 2 : 1).map(num), style, priority: 1 };
  switch (cf.type) {
    // ExcelJS cannot write the text of a "contains text" rule, and LibreOffice reads nothing else. A formula works everywhere.
    case 'textContains': return { type: 'expression', formulae: [`NOT(ISERROR(SEARCH(${text},${tl})))`], style, priority: 1 };
    case 'textNotContains': return { type: 'expression', formulae: [`ISERROR(SEARCH(${text},${tl}))`], style, priority: 1 };
    case 'textStarts': return { type: 'expression', formulae: [`LEFT(${tl},${cf.values[0].length})=${text}`], style, priority: 1 };
    case 'textEnds': return { type: 'expression', formulae: [`RIGHT(${tl},${cf.values[0].length})=${text}`], style, priority: 1 };
    case 'empty': return { type: 'expression', formulae: [`LEN(TRIM(${tl}))=0`], style, priority: 1 };
    case 'notEmpty': return { type: 'expression', formulae: [`LEN(TRIM(${tl}))>0`], style, priority: 1 };
    case 'formula': return { type: 'expression', formulae: [write(cf.values[0] ?? 'FALSE')], style, priority: 1 };
    case 'colorScale': {
      if (!cf.scale) return null;
      const cols = [cf.scale.min, ...(cf.scale.mid ? [cf.scale.mid] : []), cf.scale.max];
      return {
        type: 'colorScale', priority: 1,
        cfvo: cols.length === 3 ? [{ type: 'min' }, { type: 'percentile', value: 50 }, { type: 'max' }] : [{ type: 'min' }, { type: 'max' }],
        color: cols.map((c) => ({ argb: hexToArgb(c) })),
      };
    }
  }
  return null;
}
