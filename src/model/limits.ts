/**
 * What the Spreadsheets service stores: the rules of backend/validation.rs and backend/book.rs. It refuses a whole edit when
 * one value breaks them, and then nothing is saved until that value is gone. backend/stored-text.json has examples that the
 * tests of both read.
 */
import { MAX_COLS, MAX_ROWS } from '../engine/types';
import type { Op, SheetMeta } from './types';
import type { Workbook } from './workbook';

const MAX_TEXT = 32_768;
const MAX_FORMULA = 4096;
const MAX_CELLS = 450_000;
const MAX_ENTRIES = 20_000;
const MAX_SHEETS = 64;
const MAX_NAMES = 4096;

const many = (value: number) => value.toLocaleString('en');
const COLOR = 'This color cannot be stored.';
const color = (value: unknown) => typeof value === 'string' && /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value);
const whole = (value: number, least: number, most: number) => Number.isInteger(value) && value >= least && value <= most;

function refusal(value: unknown, key: string): string | undefined {
  if (value && typeof value === 'object') {
    if ((key === 'scale' || key === 'colors') && !Object.values(value).every((entry) => entry === undefined || color(entry))) return COLOR;
    for (const [name, entry] of Object.entries(value)) {
      const problem = refusal(entry, Array.isArray(value) ? key : name);
      if (problem) return problem;
    }
    return;
  }
  if (typeof value !== 'string') return;
  const formula = key === 'f', limit = formula ? MAX_FORMULA : MAX_TEXT;
  // A character has one to three bytes for each of its UTF-16 units.
  const bytes = value.length * 3 <= 128 ? 0 : new TextEncoder().encode(value).length;
  if (bytes > limit) return `${formula ? 'A formula' : 'A cell'} can have at most ${many(limit)} bytes, and this ${formula ? 'one' : 'text'} has ${many(bytes)}. Letters with accents and other scripts take two or more bytes each.`;
  if (value.includes('\0')) return 'This text has a character that cannot be stored.';
  if (/^(?:color|fill|tabColor)$/.test(key) && !color(value)) return COLOR;
  if (key === 'font' && (bytes > 128 || value.length > 128 || !/^[\p{Alphabetic}\p{N} _,-]*$/u.test(value))) return 'This font name cannot be stored.';
}

function refusedName(kind: string, name: string, limit: number): string | undefined {
  if (!name.trim() || [...name].length > limit || /\p{Cc}/u.test(name)) return `${kind} can have 1 to ${limit} characters, without tabs or line breaks.`;
}

function refusedMeta({ dims, frozen, ...meta }: Partial<SheetMeta>): string | undefined {
  if (dims && !(whole(dims.rows, 1, MAX_ROWS) && whole(dims.cols, 1, MAX_COLS))) return `A sheet can have at most ${many(MAX_ROWS)} rows and ${many(MAX_COLS)} columns.`;
  if (dims && frozen && !(whole(frozen.rows, 0, dims.rows) && whole(frozen.cols, 0, dims.cols))) return 'More rows or columns are frozen than the sheet has.';
  if (Object.values(meta).some((list) => Array.isArray(list) && list.length > MAX_ENTRIES)) return ENTRIES;
}
const ENTRIES = `A sheet can have at most ${many(MAX_ENTRIES)} of each of these: merged areas, rules, charts, sizes that were set, and hidden rows.`;

/** Why the service would refuse these changes, for the member. Undefined if it stores them. */
export function refused(ops: Op[], wb: Workbook): string | undefined {
  let sheets = wb.sheets.length, names = wb.names.size, cells = 0;
  for (const sheet of wb.sheets) cells += sheet.cells.size;
  // The rows and columns whose size is set, or that are hidden, after the changes.
  const lists = new Map<string, Set<number>>();
  for (const op of ops) {
    const meta = 's' in op && wb.hasSheet(op.s) ? wb.sheet(op.s).meta : undefined;
    let problem = refusal(op.t === 'meta' ? { [op.key]: op.value } : op, '');
    switch (op.t) {
      case 'cell':
        if (op.r >= MAX_ROWS || op.c >= MAX_COLS) problem ??= refusedMeta({ dims: { rows: op.r + 1, cols: op.c + 1 } });
        if (meta) cells += Number(!!op.cell) - Number(!!wb.sheet(op.s).get(op.r, op.c));
        break;
      case 'size':
      case 'hide': {
        const key = op.t === 'size' ? (op.axis === 'row' ? 'rowSizes' : 'colSizes') : op.axis === 'row' ? 'hiddenRows' : 'hiddenCols';
        const id = op.s + ' ' + key;
        const list = lists.get(id) ?? new Set((meta?.[key] ?? []).map((entry) => (typeof entry === 'number' ? entry : entry[0])));
        lists.set(id, list);
        if (op.t === 'size' ? op.size !== null : op.hidden) list.add(op.i);
        else list.delete(op.i);
        break;
      }
      case 'meta':
        problem ??= refusedMeta({ ...(op.key === 'dims' || op.key === 'frozen' ? { dims: meta?.dims, frozen: meta?.frozen } : {}), [op.key]: op.value });
        break;
      case 'insert':
        if (meta) problem ??= refusedMeta({ dims: { rows: meta.dims.rows + (op.axis === 'row' ? op.n : 0), cols: meta.dims.cols + (op.axis === 'col' ? op.n : 0) } });
        break;
      case 'addSheet':
        sheets++;
        cells += op.sheet.cells.length;
        problem ??= refusedName('A sheet name', op.sheet.name, 128) ?? refusedMeta(op.sheet.meta);
        break;
      case 'removeSheet':
        sheets--;
        break;
      case 'renameSheet':
        problem ??= refusedName('A sheet name', op.name, 128);
        break;
      case 'name':
        names += Number(!!op.def) - Number(wb.names.has(op.name.toUpperCase()));
        break;
      case 'title':
        problem ??= refusedName('A title', op.title, 256);
    }
    if (problem) return problem;
  }
  if (cells > MAX_CELLS && ops.some((op) => (op.t === 'cell' && op.cell) || op.t === 'addSheet')) return `A workbook can have at most ${many(MAX_CELLS)} cells with content or formatting.`;
  if (sheets > MAX_SHEETS) return `A workbook can have at most ${MAX_SHEETS} sheets.`;
  if (names > MAX_NAMES) return `A workbook can have at most ${many(MAX_NAMES)} named ranges.`;
  if ([...lists.values()].some((list) => list.size > MAX_ENTRIES)) return ENTRIES;
}
