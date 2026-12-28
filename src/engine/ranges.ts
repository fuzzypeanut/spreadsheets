// What formulas share when they read the same or growing ranges: the values of a column as one list, running totals,
// sorted numbers and the rows of each value. Everything is extended row by row and cut back to the first changed row.
import { textToNumber } from './format';
import { isError, type FormulaError, type RefValue, type Scalar } from './types';

/** Round to 15 significant digits so that 0.1+0.2 = 0.3 compares equal. */
export function round15(n: number): number {
  return n === 0 || !Number.isFinite(n) ? n : Number(n.toPrecision(15));
}

/** Compares like the difference of the rounded numbers. Rounding is slow and only matters for numbers that are almost equal. */
export function compareRounded(a: number, b: number): number {
  const d = a - b;
  if (Math.abs(d) > 1e-13 * Math.abs(b)) return d;
  return d === 0 ? 0 : round15(a) - round15(b);
}

/** The first changed row of a column since any moment. */
export class ChangeLog {
  private stamps: number[] = [];
  private rows: number[] = [];
  add(stamp: number, row: number) {
    // An older change further down says nothing that this one does not say.
    while (this.rows.length && this.rows[this.rows.length - 1] >= row) {
      this.rows.pop();
      this.stamps.pop();
    }
    this.rows.push(row);
    this.stamps.push(stamp);
  }
  since(stamp: number): number {
    let lo = 0;
    let hi = this.stamps.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.stamps[mid] > stamp) hi = mid;
      else lo = mid + 1;
    }
    return this.rows[lo] ?? Infinity;
  }
}

/** A set of rows of a column, counted in blocks. */
export class MarkedRows {
  private rows = new Set<number>();
  private blocks = [new Map<number, number>(), new Map<number, number>()];
  get size() {
    return this.rows.size;
  }
  set(row: number, on: boolean) {
    if (this.rows.has(row) === on) return;
    if (on) this.rows.add(row);
    else this.rows.delete(row);
    this.blocks.forEach((counts, i) => {
      const b = row >> (5 * (i + 1));
      counts.set(b, (counts.get(b) ?? 0) + (on ? 1 : -1));
    });
  }
  any(r1: number, r2: number): boolean {
    for (let r = r1; r <= r2; ) {
      if (!(r & 1023) && r + 1023 <= r2) {
        if (this.blocks[1].get(r >> 10)) return true;
        r += 1024;
      } else if (!(r & 31) && r + 31 <= r2) {
        if (this.blocks[0].get(r >> 5)) return true;
        r += 32;
      } else if (this.rows.has(r++)) return true;
    }
    return false;
  }
  has(row: number): boolean {
    return this.rows.has(row);
  }
  /** Whether all rows of an interval are in it. */
  full(r1: number, r2: number): boolean {
    if (r2 - r1 >= this.rows.size) return false;
    for (let r = r1; r <= r2; ) {
      if (!(r & 1023) && r + 1023 <= r2) {
        if (this.blocks[1].get(r >> 10) !== 1024) return false;
        r += 1024;
      } else if (!(r & 31) && r + 31 <= r2) {
        if (this.blocks[0].get(r >> 5) !== 32) return false;
        r += 32;
      } else if (!this.rows.has(r++)) return false;
    }
    return true;
  }
  /** The first row from `row` to `end` that is in it. */
  next(row: number, end: number): number | undefined {
    for (let r = row; r <= end; ) {
      if (!(r & 1023) && !this.blocks[1].get(r >> 10)) r += 1024;
      else if (!(r & 31) && !this.blocks[0].get(r >> 5)) r += 32;
      else if (this.rows.has(r)) return r;
      else r++;
    }
    return undefined;
  }
}

interface Column {
  log: ChangeLog;
  /** Indexed by row. Holds for the rows that `read` has for each block of BLOCK_ROWS rows. */
  values: Scalar[];
  read: Map<number, { from: number; to: number }>;
  /** Counts the changes. */
  version: number;
}
const BLOCK_ROWS = 512;

export interface Totals {
  sum: number;
  /** Numbers, cells that are not empty, and empty texts. */
  count: number;
  filled: number;
  emptyText: number;
  min: number;
  max: number;
  /** The first error in reading order. */
  error?: FormulaError;
}

interface RunningTotals {
  stamp: number;
  length: number;
  last: Totals;
  /** The totals after every row. Only kept once a shorter range asked for them. */
  history?: Totals[];
}

/** Numbers in ascending order. */
export interface Order {
  size: number;
  /** The number at a position, counted from 0. */
  at(position: number): number;
  /** How many numbers come before the first one that fails the test. The test must not succeed again after that. */
  while(test: (x: number) => boolean): number;
}

const CHUNK = 512;

class SortedNumbers implements Order {
  private chunks: number[][] = [];
  size = 0;
  constructor(numbers: number[]) {
    const sorted = Float64Array.from(numbers).sort();
    for (let i = 0; i < sorted.length; i += CHUNK) this.chunks.push(Array.from(sorted.subarray(i, i + CHUNK)));
    this.size = sorted.length;
  }
  private find(test: (x: number) => boolean): [number, number] {
    let lo = 0;
    let hi = this.chunks.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const chunk = this.chunks[mid];
      if (test(chunk[chunk.length - 1])) lo = mid + 1;
      else hi = mid;
    }
    const chunk = this.chunks[lo];
    if (!chunk) return [lo, 0];
    let a = 0;
    let b = chunk.length;
    while (a < b) {
      const mid = (a + b) >> 1;
      if (test(chunk[mid])) a = mid + 1;
      else b = mid;
    }
    return [lo, a];
  }
  add(x: number) {
    this.size++;
    const [i, j] = this.find((y) => y < x);
    const chunk = this.chunks[i] ?? this.chunks[i - 1];
    if (!chunk) {
      this.chunks.push([x]);
      return;
    }
    if (this.chunks[i]) chunk.splice(j, 0, x);
    else chunk.push(x);
    if (chunk.length > 2 * CHUNK) this.chunks.splice(this.chunks.indexOf(chunk) + 1, 0, chunk.splice(CHUNK));
  }
  remove(x: number) {
    const [i, j] = this.find((y) => y < x);
    this.size--;
    this.chunks[i].splice(j, 1);
    if (!this.chunks[i].length) this.chunks.splice(i, 1);
  }
  at(position: number): number {
    for (const chunk of this.chunks) {
      if (position < chunk.length) return chunk[position];
      position -= chunk.length;
    }
    return NaN;
  }
  while(test: (x: number) => boolean): number {
    const [i, j] = this.find(test);
    let n = j;
    for (let k = 0; k < i; k++) n += this.chunks[k].length;
    return n;
  }
}

/** Numbers in ascending order for every first part of a list: a wavelet matrix of their positions in the whole order. */
class Prefixes {
  private sorted: Float64Array;
  /** For each bit from the highest: how many numbers before a place have a 0. */
  private zeros: Int32Array[] = [];
  readonly length: number;
  constructor(numbers: number[]) {
    const n = (this.length = numbers.length);
    const order = Uint32Array.from(numbers, (_, i) => i).sort((a, b) => numbers[a] - numbers[b] || a - b);
    this.sorted = Float64Array.from(order, (i) => numbers[i]);
    let places = new Uint32Array(n);
    order.forEach((i, place) => (places[i] = place));
    for (let bit = 31 - Math.clz32(Math.max(1, n - 1)); bit >= 0; bit--) {
      const zeros = new Int32Array(n + 1);
      for (let i = 0; i < n; i++) zeros[i + 1] = zeros[i] + ((places[i] >> bit) & 1 ? 0 : 1);
      const next = new Uint32Array(n);
      for (let i = 0; i < n; i++) next[(places[i] >> bit) & 1 ? zeros[n] + i - zeros[i] : zeros[i]] = places[i];
      this.zeros.push(zeros);
      places = next;
    }
  }
  first(size: number): Order {
    const { zeros, sorted, length } = this;
    return {
      size,
      at(position) {
        let from = 0, to = size, place = 0;
        for (const z of zeros) {
          const n = z[to] - z[from];
          place *= 2;
          if (position < n) [from, to] = [z[from], z[to]];
          else {
            position -= n;
            place++;
            [from, to] = [z[length] + from - z[from], z[length] + to - z[to]];
          }
        }
        return sorted[place];
      },
      while(test) {
        let lo = 0, hi = length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (test(sorted[mid])) lo = mid + 1;
          else hi = mid;
        }
        if (lo === length) return size;
        let from = 0, to = size, count = 0;
        for (let i = 0; i < zeros.length; i++) {
          const z = zeros[i];
          if ((lo >> (zeros.length - 1 - i)) & 1) {
            count += z[to] - z[from];
            [from, to] = [z[length] + from - z[from], z[length] + to - z[to]];
          } else [from, to] = [z[from], z[to]];
        }
        return count;
      },
    };
  }
}

interface OrderedRows {
  stamp: number;
  length: number;
  numbers: number[];
  /** Numbers up to the end of every row. */
  ends: number[];
  errorRow: number;
  error?: FormulaError;
  /** Lists for the lengths that formulas asked for last. */
  lists: SortedNumbers[];
  /** Built when formulas ask for many different lengths in no order. */
  prefixes?: Prefixes;
  sorts: number;
}

interface RowIndex {
  stamp: number;
  length: number;
  keys: (string | number)[];
  rows: Map<string | number, number[]>;
}

const EMPTY: Totals = { sum: 0, count: 0, filled: 0, emptyText: 0, min: Infinity, max: -Infinity };

/** Equal values have the same key. Different values can have the same key too. */
function keyOf(v: Scalar): string | number {
  if (typeof v === 'number') return round15(v) || 0;
  if (typeof v === 'string') return 's' + v.toLowerCase();
  if (v === null) return 'n';
  return typeof v === 'boolean' ? 'b' + v : 'e' + v.code;
}
/** Numbers written as text. */
function numberKey(v: Scalar): string | number {
  const n = typeof v === 'string' ? textToNumber(v) : null;
  return n === null ? '' : round15(n) || 0;
}

/** What the store needs from the engine. */
export interface RangeSource {
  read(row: number, col: number): Scalar;
  used(): { rows: number; cols: number };
}

/** Entries in all lists of a workbook before they are dropped and built again. */
const MAX_KEPT = 20_000_000;
export class RangePool {
  kept = 0;
  readonly sheets = new Set<SheetRanges>();
  drop() {
    for (const sheet of this.sheets) sheet.drop();
    this.kept = 0;
  }
}
/** From this many formulas on, sorting or indexing a range costs less than reading it for each of them. */
export const SHARED_FROM = 8;

/** The shared lists of one sheet. */
export class SheetRanges {
  private columns = new Map<number, Column>();
  private totals = new Map<string, RunningTotals>();
  private orders = new Map<string, OrderedRows>();
  private indexes = new Map<string, RowIndex>();
  private stamp = 0;
  constructor(private src: RangeSource, private pool: RangePool) {
    pool.sheets.add(this);
  }

  clear() {
    this.columns.clear();
    this.drop();
  }
  drop() {
    for (const c of this.columns.values()) {
      c.values = [];
      c.read.clear();
    }
    this.totals.clear();
    this.orders.clear();
    this.indexes.clear();
  }
  private keep(n: number) {
    this.pool.kept += n;
  }

  private entry(col: number): Column {
    let c = this.columns.get(col);
    if (!c) this.columns.set(col, (c = { log: new ChangeLog(), values: [], read: new Map(), version: 0 }));
    return c;
  }
  /** The values of cells in a column have changed, or will. */
  changed(row: number, col: number, r2 = row) {
    const c = this.entry(col);
    c.log.add(++this.stamp, row);
    c.version++;
    if (!c.read.size) return;
    for (let b = Math.floor(row / BLOCK_ROWS); b <= Math.floor(r2 / BLOCK_ROWS); b++) {
      const part = c.read.get(b);
      if (!part || r2 < part.from || row > part.to) continue;
      if (row > part.from) part.to = row - 1;
      else c.read.delete(b);
    }
  }
  private firstChange(stamp: number, c1: number, c2: number): number {
    let row = Infinity;
    for (let c = c1; c <= c2; c++) {
      const col = this.columns.get(c);
      if (col) row = Math.min(row, col.log.since(stamp));
    }
    return row;
  }

  /** The part of a range that can hold values. */
  used(ref: { r1: number; c1: number; r2: number; c2: number }): { r2: number; c2: number } {
    const used = this.src.used();
    return { r2: Math.min(ref.r2, used.rows - 1), c2: Math.min(ref.c2, used.cols - 1) };
  }

  /** Values of a column. The list is indexed by row and holds the rows r1 to r2. */
  column(col: number, r1: number, r2: number): Scalar[] {
    const c = this.entry(col);
    const first = Math.floor(r1 / BLOCK_ROWS), last = Math.floor(r2 / BLOCK_ROWS);
    const from = (b: number) => Math.max(r1, b * BLOCK_ROWS), to = (b: number) => Math.min(r2, (b + 1) * BLOCK_ROWS - 1);
    const has = (b: number) => {
      const part = c.read.get(b);
      return !!part && part.from <= from(b) && part.to >= to(b);
    };
    const missing = () => {
      for (let b = first; b <= last; b++) if (!has(b)) return true;
      return false;
    };
    if (!missing()) return c.values;
    if (r2 - r1 < 64) {
      const out: Scalar[] = [];
      for (let r = r1; r <= r2; r++) out[r] = this.src.read(r, col);
      return out;
    }
    if (this.pool.kept > MAX_KEPT) this.pool.drop();
    // Only the rows from r1 to r2 are read: other cells may have to wait for the formula that asks.
    // Reading can calculate other cells, which can change what was read before. Then it is read again.
    for (let i = 0; i < 3 && missing(); i++)
      for (let b = first; b <= last; b++) {
        if (has(b)) continue;
        const { version, values } = c;
        const old = c.read.get(b);
        let start = from(b), end = to(b), keep = { from: start, to: end };
        if (old && old.from <= start && old.to >= start - 1) [start, keep] = [old.to + 1, { from: old.from, to: end }];
        this.keep(end - start + 1);
        for (let r = start; r <= end; r++) values[r] = this.src.read(r, col);
        if (version === c.version) c.read.set(b, keep);
      }
    return c.values;
  }
  columnsOf(r1: number, r2: number, c1: number, c2: number): Scalar[][] {
    const out: Scalar[][] = [];
    for (let c = c1; c <= c2; c++) out.push(this.column(c, r1, r2));
    return out;
  }

  /** Totals of the numbers in a range, added up in reading order. */
  total(ref: RefValue): Totals {
    const { r1, c1 } = ref;
    const { r2, c2 } = this.used(ref);
    const n = r2 - r1 + 1;
    if (n <= 0 || c2 < c1) return EMPTY;
    const columns = this.columnsOf(r1, r2, c1, c2);
    const key = `${c1},${c2},${r1}`;
    let t = this.totals.get(key);
    if (!t) this.totals.set(key, (t = { stamp: this.stamp, length: 0, last: EMPTY }));
    if (t.stamp < this.stamp) {
      const row = this.firstChange(t.stamp, c1, c2) - r1;
      if (row < t.length) {
        t.length = t.history ? Math.max(0, row) : 0;
        if (t.history) t.history.length = t.length;
        t.last = t.length ? t.history![t.length - 1] : EMPTY;
      }
      t.stamp = this.stamp;
    }
    if (n < t.length && !t.history) {
      // Longer ranges have asked first. Shorter ones will follow.
      t.history = [];
      t.length = 0;
      t.last = EMPTY;
    }
    if (n > t.length) {
      if (this.pool.kept > MAX_KEPT) {
        this.pool.drop();
        this.totals.set(key, t);
      }
      if (t.history) this.keep((n - t.length) * 7);
      let { sum, count, filled, emptyText, min, max, error } = t.last;
      for (let r = r1 + t.length; r <= r2; r++) {
        for (let j = 0; j < columns.length; j++) {
          const v = columns[j][r];
          if (v === null) continue;
          filled++;
          if (typeof v === 'number') {
            sum += v;
            count++;
            if (v < min) min = v;
            if (v > max) max = v;
          } else if (v === '') emptyText++;
          else if (!error && isError(v)) error = v;
        }
        if (t.history) t.history.push({ sum, count, filled, emptyText, min, max, error });
      }
      t.last = { sum, count, filled, emptyText, min, max, error };
      t.length = n;
    }
    return n === t.length ? t.last : t.history![n - 1];
  }

  /** The numbers of a range in ascending order, or its first error. */
  order(ref: RefValue, skipErrors = false): Order | FormulaError {
    const { r1, c1 } = ref;
    const { r2, c2 } = this.used(ref);
    const n = r2 - r1 + 1;
    if (n <= 0 || c2 < c1) return new SortedNumbers([]);
    const columns = this.columnsOf(r1, r2, c1, c2);
    const key = `${c1},${c2},${r1}`;
    let o = this.orders.get(key);
    if (!o) this.orders.set(key, (o = { stamp: this.stamp, length: 0, numbers: [], ends: [], errorRow: Infinity, lists: [], sorts: 0 }));
    if (o.stamp < this.stamp) {
      const row = Math.max(0, this.firstChange(o.stamp, c1, c2) - r1);
      if (row < o.length) {
        const count = row ? o.ends[row - 1] : 0;
        for (const list of o.lists) this.resize(list, o.numbers, Math.min(count, list.size));
        o.lists = o.lists.filter((list) => list.size <= count);
        if (o.prefixes && o.prefixes.length > count) o.prefixes = undefined;
        o.length = o.ends.length = row;
        o.numbers.length = count;
        if (o.errorRow >= row) {
          o.errorRow = Infinity;
          o.error = undefined;
        }
      }
      o.stamp = this.stamp;
    }
    if (n > o.length) {
      if (this.pool.kept > MAX_KEPT) {
        this.pool.drop();
        this.orders.set(key, o);
      }
      this.keep((n - o.length) * 3);
      for (let r = r1 + o.length; r <= r2; r++) {
        for (const values of columns) {
          const v = values[r];
          if (typeof v === 'number') o.numbers.push(v);
          else if (!o.error && isError(v)) {
            o.error = v;
            o.errorRow = r - r1;
          }
        }
        o.ends.push(o.numbers.length);
      }
      o.length = n;
    }
    if (o.errorRow < n && !skipErrors) return o.error!;
    const count = o.ends[n - 1];
    if (o.prefixes && count <= o.prefixes.length) return o.prefixes.first(count);
    let list: SortedNumbers | undefined;
    for (const x of o.lists) if (!list || Math.abs(x.size - count) < Math.abs(list.size - count)) list = x;
    if (!list || !this.resize(list, o.numbers, count)) {
      if (++o.sorts > 8) {
        o.sorts = 0;
        o.prefixes = new Prefixes(o.numbers);
        o.lists = [];
        this.keep(o.numbers.length * 10);
        return o.prefixes.first(count);
      }
      list = new SortedNumbers(o.numbers.slice(0, count));
      this.keep(count);
      if (o.lists.length > 3) o.lists.shift();
      o.lists.push(list);
    }
    return list;
  }
  /** Adds or removes numbers at the end. False when sorting again takes less. */
  private resize(list: SortedNumbers, numbers: number[], count: number): boolean {
    if (Math.abs(list.size - count) > 64 + count / 16) return false;
    while (list.size < count) list.add(numbers[list.size]);
    while (list.size > count) list.remove(numbers[list.size - 1]);
    return true;
  }

  /** Rows of a column from r1 to r2 that can hold a value equal to this one, in ascending order. */
  rows(col: number, r1: number, r2: number, value: Scalar, asText = false): { list: number[]; length: number } {
    const values = this.column(col, r1, r2);
    const key = `${col},${r1},${asText}`;
    let x = this.indexes.get(key);
    if (!x) this.indexes.set(key, (x = { stamp: this.stamp, length: 0, keys: [], rows: new Map() }));
    if (x.stamp < this.stamp) {
      const keep = Math.max(0, this.firstChange(x.stamp, col, col) - r1);
      while (x.length > keep) {
        const k = x.keys[--x.length];
        const rows = x.rows.get(k)!;
        rows.pop();
        if (!rows.length) x.rows.delete(k);
      }
      x.keys.length = x.length;
      x.stamp = this.stamp;
    }
    if (r2 - r1 >= x.length) {
      if (this.pool.kept > MAX_KEPT) {
        this.pool.drop();
        this.indexes.set(key, x);
      }
      this.keep((r2 - r1 + 1 - x.length) * 4);
      for (let r = r1 + x.length; r <= r2; r++) {
        const k = asText ? numberKey(values[r]) : keyOf(values[r]);
        x.keys.push(k);
        const rows = x.rows.get(k);
        if (rows) rows.push(r);
        else x.rows.set(k, [r]);
      }
      x.length = r2 - r1 + 1;
    }
    const list = x.rows.get(asText ? round15(value as number) || 0 : keyOf(value)) ?? [];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= r2) lo = mid + 1;
      else hi = mid;
    }
    return { list, length: lo };
  }

  /** Rows from r1 to r2 that can hold one of these values, in ascending order. */
  matching(col: number, r1: number, r2: number, keys: { value: Scalar; asText: boolean }[]): number[] {
    const found = keys.map(({ value, asText }) => this.rows(col, r1, r2, value, asText)).filter((x) => x.length);
    if (!found.length) return [];
    const out = found[0].list.slice(0, found[0].length);
    return found.length === 1 ? out : out.concat(...found.slice(1).map((x) => x.list.slice(0, x.length))).sort((a, b) => a - b);
  }
}
