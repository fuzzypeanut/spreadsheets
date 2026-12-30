// What another application shows of a workbook: a finished table, or a picture of a chart (PRD 0101).
import { isError, rectName, type Rect } from '../engine/types';
import { hasUncalculated } from './commands';
import { adjustRect, type Workbook } from './workbook';
import type { Chart, Op } from './types';

export type RangeSource = { kind: 'range'; sheet: string; headerRow: boolean; headerColumn: boolean } & Rect;
export type Source = RangeSource | { kind: 'chart'; sheet: string; chart: string };

export interface ShownCell { text: string; header?: 'column' | 'row'; align?: 'left' | 'center' | 'right'; bold?: true; italic?: true; colspan?: number; rowspan?: number }
export interface ShownTable { columns: number; rows: ShownCell[][] }
/** The content, or why there is none. */
export type Made<T> = T | 'gone' | 'later' | 'large';

export const MOST_ROWS = 200;
export const MOST_COLUMNS = 50;
const MOST_BYTES = 1024 * 1024 - 8192;

// Characters that change the direction of the text after them.
const TURNS = [0x61c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069];
const control = (code: number) => code < 32 || (code >= 127 && code < 160);
/** By code point. Half a character, which a service refuses, becomes the sign for an unknown one. */
const letters = (text: string, change: (letter: string, code: number) => string) =>
  [...text].map((letter) => { const code = letter.codePointAt(0)!; return code >= 0xd800 && code < 0xe000 ? String.fromCharCode(0xfffd) : change(letter, code); });

/** One line of plain text for people, as the interface wants it. */
export function label(text: string, most: number): string {
  const plain = [...letters(text, (letter, code) => (control(code) ? ' ' : TURNS.includes(code) ? '' : letter)).join('').replace(/ +/g, ' ').trim()];
  return plain.length > most ? plain.slice(0, most - 1).join('') + '…' : plain.join('');
}

/** The rows and columns that a member sees. A hidden one is never shown elsewhere. */
function visible(wb: Workbook, source: RangeSource) {
  const { rows, cols, meta } = wb.sheet(source.sheet);
  const list = (from: number, to: number, hidden: (i: number) => boolean, most: number) => {
    const found: number[] = [];
    for (let i = from; i <= to && found.length <= most; i++) if (!hidden(i)) found.push(i);
    return found;
  };
  return {
    rows: list(source.r1, Math.min(source.r2, meta.dims.rows - 1), (i) => rows.isHidden(i), MOST_ROWS),
    cols: list(source.c1, Math.min(source.c2, meta.dims.cols - 1), (i) => cols.isHidden(i), MOST_COLUMNS),
  };
}

export function shownTable(wb: Workbook, source: RangeSource): Made<ShownTable> {
  if (!wb.hasSheet(source.sheet)) return 'gone';
  const sheet = wb.sheet(source.sheet);
  const { rows, cols } = visible(wb, source);
  if (rows.length > MOST_ROWS || cols.length > MOST_COLUMNS) return 'large';
  if (!rows.length || !cols.length) return 'later';
  if (hasUncalculated(wb, source.sheet, source)) return 'later';
  const merged = new Set<Rect>();
  const table: ShownTable = { columns: cols.length, rows: [] };
  for (const [y, row] of rows.entries()) {
    const cells: ShownCell[] = [];
    for (const [x, col] of cols.entries()) {
      const merge = sheet.mergeAt(row, col);
      if (merge && merged.has(merge)) continue;
      if (merge) merged.add(merge);
      const [r, c] = merge ? [merge.r1, merge.c1] : [row, col];
      const cell: ShownCell = {
        text: letters(wb.displayText(source.sheet, r, c).replace(/\r\n?/g, '\n'), (letter, code) => (letter !== '\n' && control(code) ? ' ' : letter)).join(''),
      };
      if (cell.text.length > 32_767) return 'large';
      if (source.headerRow && y === 0) cell.header = 'column';
      else if (source.headerColumn && x === 0) cell.header = 'row';
      const value = wb.value(source.sheet, r, c);
      const style = sheet.get(r, c)?.s;
      const align = style?.halign ?? (typeof value === 'number' ? 'right' : typeof value === 'boolean' || isError(value) ? 'center' : undefined);
      if (align) cell.align = align;
      if (style?.bold) cell.bold = true;
      if (style?.italic) cell.italic = true;
      if (merge) {
        const colspan = cols.filter((i) => i >= merge.c1 && i <= merge.c2).length;
        const rowspan = rows.filter((i) => i >= merge.r1 && i <= merge.r2).length;
        if (colspan > 1) cell.colspan = colspan;
        if (rowspan > 1) cell.rowspan = rowspan;
      }
      cells.push(cell);
    }
    table.rows.push(cells);
  }
  return new TextEncoder().encode(JSON.stringify(table)).length > MOST_BYTES ? 'large' : table;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The name and the description that a member can change in the other application. */
export function describe(wb: Workbook, source: Source, shown?: ShownTable, chart?: Chart, series: string[] = []): { name: string; alt: string } {
  const sheet = wb.sheet(source.sheet).name;
  if (source.kind === 'range') {
    const heads = source.headerRow ? (shown?.rows[0] ?? []).map((cell) => cell.text.trim()).filter(Boolean) : [];
    return {
      name: label(`${wb.title}, ${sheet}, ${rectName(source)}`, 200),
      alt: label(`Table with ${count(shown?.rows.length ?? 0, 'row', 'rows')} and ${count(shown?.columns ?? 0, 'column', 'columns')}${heads.length ? ': ' + heads.join(', ') : ''}`, 1000),
    };
  }
  const title = chart?.title.trim();
  return {
    name: label(`${wb.title}, ${sheet}, ${title || 'chart'}`, 200),
    alt: label(`${{ column: 'Column', bar: 'Bar', line: 'Line', area: 'Area', pie: 'Pie', scatter: 'Scatter' }[chart?.type ?? 'column']} chart${title ? ': ' + title : ''}${series.length ? '. Shows ' + series.join(', ') : ''}`, 1000),
  };
}

/** A change that moves cells to other rows or columns. */
export type Move = Extract<Op, { t: 'insert' | 'delete' }> & { replayed?: 'undo' | 'redo' };
/** The moves that a range went through, each with the range before it. */
export type Trail = { move: Move; before: Rect | null }[];

/**
 * Where a range is after these changes: null when all of it was deleted, 'unknown' when nobody can say. `trail` holds the
 * earlier moves, and gets these.
 */
export function moved(sheet: string, range: Rect, moves: Move[], trail: Trail = []): Rect | null | 'unknown' {
  let now: Rect | null = { r1: range.r1, c1: range.c1, r2: range.r2, c2: range.c2 };
  for (const move of moves) {
    if (move.s !== sheet) continue;
    if (move.replayed === 'undo') {
      // Undo goes back one change at a time, so the change that it takes back is the last one. It brings back what was cut off too.
      const last = trail.at(-1);
      if (last && last.move.t !== move.t && last.move.axis === move.axis && last.move.i === move.i && last.move.n === move.n) {
        now = last.before;
        trail.pop();
        continue;
      }
      if (move.t === 'insert') {
        const [from, to]: [number, number] | [] = now ? (move.axis === 'row' ? [now.r1, now.r2] : [now.c1, now.c2]) : [];
        // At its edge, the rows that come back were a part of the range or not.
        if (from === undefined || move.i === from || move.i === to! + 1) return 'unknown';
      }
    }
    trail.push({ move, before: now });
    if (now) now = adjustRect(now, move.axis, move.i, move.n, move.t === 'delete');
  }
  return now;
}
