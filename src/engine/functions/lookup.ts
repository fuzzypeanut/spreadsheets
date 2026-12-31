// Lookup and reference functions.
import { tokenize } from '../parser';
import { colToName, MAX_COLS, MAX_ROWS, quoteSheet } from '../types';
import {
  def, err, isError, toMatrix, toNumber, toScalar, toText, toBool, compareScalars, wildcardToRegExp, clampRef, dependsOnEnd, hasWild,
  LimitError, LIST_WORK, SEARCH_WORK, SORT_WORK, RefValue, FUNCTIONS, type FnImpl, type FnCtx, type Matrix, type Scalar, type Value,
} from './registry';

const C = 'Lookup';

function argNum(v: Value | undefined, ctx: FnCtx, d: number): number | Scalar {
  if (v === undefined || v === null) return d;
  const n = toNumber(toScalar(v, ctx));
  return n;
}

/** Equality for exact-match lookups (case-insensitive text, optional wildcards). */
function exactMatcher(needle: Scalar, wildcards: boolean): (v: Scalar) => boolean {
  if (typeof needle === 'string') {
    if (wildcards && /[*?~]/.test(needle)) {
      const re = wildcardToRegExp(needle);
      return (v) => typeof v === 'string' && re.test(v);
    }
    const low = needle.toLowerCase();
    const ascii = /^[\x00-\x7f]*$/.test(low);
    return (v) => typeof v === 'string' && (!ascii || v.length === low.length) && v.toLowerCase() === low;
  }
  if (needle === null) return (v) => v === null || v === '';
  return (v) => v !== null && typeof v === typeof needle && compareScalars(v, needle) === 0;
}

/** A row or column to search. */
interface Vector {
  length: number;
  vertical: boolean;
  at(i: number): Scalar;
  /** The cells, when they were not copied. */
  ref?: RefValue;
  /** Counts a look at every item. */
  charge?(): void;
  /** Notes that blank items at the end can change the result. */
  readsEnd?(): void;
  /** Finds the first or last equal item with an index that other formulas use too. */
  shared?(needle: Scalar, eq: (v: Scalar) => boolean, last: boolean): number;
}

const listVector = (list: Scalar[], vertical: boolean): Vector => ({ length: list.length, vertical, at: (i) => list[i] });

/** The first column of a range. Its cells are not copied. */
function columnVector(range: RefValue, ctx: FnCtx): Vector | null {
  if (!ctx.host.lists) return null;
  const r = clampRef(range, ctx, false);
  if (r.rows < 2) {
    dependsOnEnd(range, ctx);
    return null;
  }
  const lists = ctx.host.lists(r.sheetId);
  const { r2 } = lists.used(r);
  const values = r2 < r.r1 ? [] : lists.column(r.c1, r.r1, r2);
  ctx.host.noteRead!(new RefValue(r.sheetId, r.r1, r.c1, r.r2, r.c1));
  const at = (i: number) => (r.r1 + i > r2 ? null : values[r.r1 + i]);
  const ref = new RefValue(r.sheetId, r.r1, r.c1, r.r2, r.c1);
  const vector: Vector = { length: r.rows, vertical: true, at, ref, charge: () => ctx.host.chargeRange!(ref, SEARCH_WORK), readsEnd: () => dependsOnEnd(range, ctx) };
  if (ctx.host.shares!(range))
    vector.shared = (needle, eq, last) => {
      ctx.host.chargeRange!(range, LIST_WORK, true);
      if (r2 < r.r1) return -1;
      const { list, length } = lists.rows(r.c1, r.r1, r2, needle);
      for (let n = 0; n < length; n++) {
        const i = list[last ? length - 1 - n : n] - r.r1;
        if (eq(at(i))) return i;
      }
      return -1;
    };
  return vector;
}

/** The first or last item that equals the needle, or -1. */
function findExact(v: Vector, needle: Scalar, wildcards: boolean, last = false): number {
  const eq = exactMatcher(needle, wildcards);
  if (eq(null)) v.readsEnd?.();
  if (v.ref && v.shared && needle !== null && !(wildcards && typeof needle === 'string' && hasWild(needle))) return v.shared(needle, eq, last);
  v.charge?.();
  if (last) {
    for (let i = v.length - 1; i >= 0; i--) if (eq(v.at(i))) return i;
  } else for (let i = 0; i < v.length; i++) if (eq(v.at(i))) return i;
  return -1;
}

const sameType = (a: Scalar, b: Scalar) => typeof a === typeof b && a !== null && b !== null;

/** Binary search for the last item <= needle (ascending) of the same type. */
function approxAsc(list: Vector, needle: Scalar, ctx: FnCtx): number {
  // In a column that is not sorted, the length decides which items the search meets.
  list.readsEnd?.();
  let lo = 0;
  let hi = list.length - 1;
  let found = -1;
  let steps = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    let m = mid;
    // skip blanks/other types toward lo
    while (m >= lo && !sameType(list.at(m), needle)) m--;
    steps += mid - m + 1;
    if (m < lo) {
      lo = mid + 1;
      continue;
    }
    const c = compareScalars(list.at(m), needle);
    if (c <= 0) {
      found = m;
      lo = mid + 1;
    } else hi = m - 1;
  }
  if (list.ref) ctx.host.charge?.(steps);
  return found;
}

/** Binary search for the last item >= needle in a descending list. */
function approxDesc(list: Vector, needle: Scalar): number {
  list.charge?.();
  let found = -1;
  for (let i = 0; i < list.length; i++) {
    const v = list.at(i);
    if (!sameType(v, needle)) continue;
    if (compareScalars(v, needle) >= 0) found = i;
    else break;
  }
  return found;
}

function column(m: Matrix, j: number): Scalar[] {
  return m.map((r) => r[j] ?? null);
}

function vhlookup(args: Value[], ctx: FnCtx, vertical: boolean): Value {
  // An argument may have been a lookup too. Its cell is not the result of this one.
  if (ctx.found) ctx.found.cell = undefined;
  const needle = toScalar(args[0], ctx);
  if (isError(needle)) return needle;
  const table = vertical && args[1] instanceof RefValue ? clampRef(args[1], ctx, false) : null;
  const keys = table && columnVector(args[1] as RefValue, ctx);
  let m = keys ? [] : toMatrix(args[1], ctx);
  if (!vertical) m = m[0] ? m[0].map((_, j) => m.map((r) => r[j])) : [];
  const idx = argNum(args[2], ctx, 1);
  if (isError(idx)) return idx;
  const sorted = args[3] === undefined ? true : toBool(toScalar(args[3], ctx));
  if (isError(sorted)) return sorted;
  const k = Math.trunc(idx as number);
  if (k < 1) return err('#VALUE!', 'Index must be at least 1.');
  if (k > (keys ? table!.cols : m[0]?.length ?? 0)) return err('#REF!', `Index ${k} is out of range.`);
  const first = keys ?? listVector(column(m, 0), true);
  const i = sorted ? approxAsc(first, needle, ctx) : findExact(first, needle, true);
  if (i < 0) return err('#N/A', `Did not find value '${toText(needle)}' in ${vertical ? 'VLOOKUP' : 'HLOOKUP'} evaluation.`);
  if (ctx.found && args[1] instanceof RefValue) {
    const { sheetId, r1, c1 } = args[1], [r, c] = vertical ? [r1 + i, c1 + k - 1] : [r1 + k - 1, c1 + i];
    ctx.found.cell = new RefValue(sheetId, r, c, r, c);
  }
  return keys ? ctx.host.getCellValue(table!.sheetId, table!.r1 + i, table!.c1 + k - 1) : m[i][k - 1];
}

def(C, 'VLOOKUP', 'VLOOKUP(search_key, range, index, [is_sorted])', 'Vertical lookup: searches the first column of a range.', 3, 4, 'raw', (a, c) => vhlookup(a, c, true));
def(C, 'HLOOKUP', 'HLOOKUP(search_key, range, index, [is_sorted])', 'Horizontal lookup: searches the first row of a range.', 3, 4, 'raw', (a, c) => vhlookup(a, c, false));

function vector(v: Value, ctx: FnCtx): Vector | null {
  const cells = v instanceof RefValue && v.cols === 1 ? columnVector(v, ctx) : null;
  if (cells) return cells;
  const m = toMatrix(v, ctx);
  if (m.length === 1) return listVector(m[0], false);
  return (m[0]?.length ?? 0) === 1 ? listVector(m.map((r) => r[0]), true) : null;
}

def(C, 'MATCH', 'MATCH(search_key, range, [search_type])', 'Relative position of an item in a range.', 2, 3, 'raw', (args, ctx) => {
  const needle = toScalar(args[0], ctx);
  if (isError(needle)) return needle;
  const vec = vector(args[1], ctx);
  if (!vec) return err('#N/A', 'MATCH range must be a single row or column.');
  const t = argNum(args[2], ctx, 1);
  if (isError(t)) return t;
  let i: number;
  if (t === 0) i = findExact(vec, needle, true);
  else if ((t as number) > 0) i = approxAsc(vec, needle, ctx);
  else i = approxDesc(vec, needle);
  return i < 0 ? err('#N/A', `Did not find value '${toText(needle)}' in MATCH evaluation.`) : i + 1;
});

function xfind(list: Vector, needle: Scalar, mode: number, search: number): number {
  const last = search === -1 || search === -2;
  if (mode === 0 || mode === 2) return findExact(list, needle, mode === 2, last);
  // exact or next smaller (-1) / next larger (1)
  list.charge?.();
  let best = -1;
  let found: Scalar = null;
  for (let n = 0; n < list.length; n++) {
    const i = last ? list.length - 1 - n : n;
    const v = list.at(i);
    if (!sameType(v, needle)) continue;
    const c = compareScalars(v, needle);
    if (c === 0) return i;
    if (mode === -1 ? c < 0 && (best < 0 || compareScalars(v, found) > 0) : c > 0 && (best < 0 || compareScalars(v, found) < 0)) {
      best = i;
      found = v;
    }
  }
  return best;
}

def(C, 'XLOOKUP', 'XLOOKUP(search_key, lookup_range, result_range, [missing_value], [match_mode], [search_mode])',
  'Searches a range and returns the corresponding item from a result range.', 3, 6, 'raw', (args, ctx) => {
    const needle = toScalar(args[0], ctx);
    if (isError(needle)) return needle;
    const vec = vector(args[1], ctx);
    if (!vec) return err('#VALUE!', 'XLOOKUP lookup range must be a single row or column.');
    const mode = argNum(args[4], ctx, 0);
    const search = argNum(args[5], ctx, 1);
    if (isError(mode)) return mode;
    if (isError(search)) return search;
    if (![0, -1, 1, 2].includes(mode as number)) return err('#VALUE!', 'Invalid match_mode.');
    if (![1, -1, 2, -2].includes(search as number)) return err('#VALUE!', 'Invalid search_mode.');
    const i = xfind(vec, needle, mode as number, search as number);
    if (i < 0) {
      if (args[3] !== undefined && args[3] !== null) return args[3];
      return err('#N/A', `Did not find value '${toText(needle)}' in XLOOKUP evaluation.`);
    }
    const ret = args[2];
    if (ret instanceof RefValue) {
      const r = clampRef(ret, ctx, false);
      if (!(args[1] instanceof RefValue) || args[1].rows !== ret.rows || args[1].sheetId !== ret.sheetId || !vec.vertical) {
        vec.readsEnd?.();
        dependsOnEnd(ret, ctx);
      }
      if (vec.vertical) {
        if (r.rows < vec.length && r.rows !== vec.length) return err('#VALUE!', 'Result range size does not match lookup range.');
        return new RefValue(r.sheetId, r.r1 + i, r.c1, r.r1 + i, r.c2);
      }
      if (r.cols < vec.length) return err('#VALUE!', 'Result range size does not match lookup range.');
      return new RefValue(r.sheetId, r.r1, r.c1 + i, r.r2, r.c1 + i);
    }
    const m = toMatrix(ret, ctx);
    if (vec.vertical) return m[i] ? [m[i]] : err('#VALUE!', 'Result range size does not match lookup range.');
    return m.map((row) => [row[i] ?? null]);
  });

def(C, 'XMATCH', 'XMATCH(search_key, lookup_range, [match_mode], [search_mode])', 'Position of an item (exact by default).', 2, 4, 'raw', (args, ctx) => {
  const needle = toScalar(args[0], ctx);
  if (isError(needle)) return needle;
  const vec = vector(args[1], ctx);
  if (!vec) return err('#VALUE!', 'XMATCH range must be a single row or column.');
  const mode = argNum(args[2], ctx, 0);
  const search = argNum(args[3], ctx, 1);
  if (isError(mode)) return mode;
  if (isError(search)) return search;
  const i = xfind(vec, needle, mode as number, search as number);
  return i < 0 ? err('#N/A', `Did not find value '${toText(needle)}' in XMATCH evaluation.`) : i + 1;
});

def(C, 'LOOKUP', 'LOOKUP(search_key, search_range, [result_range])', 'Approximate lookup in a sorted row or column.', 2, 3, 'raw', (args, ctx) => {
  const needle = toScalar(args[0], ctx);
  if (isError(needle)) return needle;
  let keys: Vector;
  let res: Vector;
  if (args[2] !== undefined) {
    const v = vector(args[1], ctx);
    const r = vector(args[2], ctx);
    if (!v || !r) return err('#N/A', 'LOOKUP ranges must be a single row or column.');
    keys = v;
    res = r;
  } else {
    const m = toMatrix(args[1], ctx), columns = m.length >= (m[0]?.length ?? 0);
    keys = listVector(columns ? column(m, 0) : m[0], columns);
    res = listVector(columns ? column(m, (m[0]?.length ?? 1) - 1) : m[m.length - 1], columns);
  }
  const i = approxAsc(keys, needle, ctx);
  return i < 0 || i >= res.length ? err('#N/A', `Did not find value '${toText(needle)}' in LOOKUP evaluation.`) : res.at(i);
});

def(C, 'INDEX', 'INDEX(reference, [row], [column])', 'Content of a cell by row and column offset.', 1, 3, 'raw', (args, ctx) => {
  const src = args[0];
  let r = argNum(args[1], ctx, 0);
  let c = argNum(args[2], ctx, 0);
  if (isError(r)) return r;
  if (isError(c)) return c;
  let rr = Math.trunc(r as number);
  let cc = Math.trunc(c as number);
  if (rr < 0 || cc < 0) return err('#VALUE!', 'INDEX row and column must be non-negative.');
  if (src instanceof RefValue) {
    const ref = clampRef(src, ctx);
    if (args[2] === undefined && ref.rows === 1 && ref.cols > 1) {
      cc = rr;
      rr = 0;
    }
    if (rr > ref.rows || cc > ref.cols) return err('#REF!', 'INDEX is out of range.');
    const r1 = rr === 0 ? ref.r1 : ref.r1 + rr - 1;
    const r2 = rr === 0 ? ref.r2 : r1;
    const c1 = cc === 0 ? ref.c1 : ref.c1 + cc - 1;
    const c2 = cc === 0 ? ref.c2 : c1;
    return new RefValue(ref.sheetId, r1, c1, r2, c2);
  }
  const m = toMatrix(src, ctx);
  if (args[2] === undefined && m.length === 1 && (m[0]?.length ?? 0) > 1) {
    cc = rr;
    rr = 0;
  }
  if (rr > m.length || cc > (m[0]?.length ?? 0)) return err('#REF!', 'INDEX is out of range.');
  if (rr === 0 && cc === 0) return m;
  if (rr === 0) return m.map((row) => [row[cc - 1]]);
  if (cc === 0) return [m[rr - 1]];
  return m[rr - 1][cc - 1];
});

def(C, 'OFFSET', 'OFFSET(reference, rows, cols, [height], [width])', 'A reference shifted from a starting cell.', 3, 5, 'raw', (args, ctx) => {
  const ref = args[0];
  if (!(ref instanceof RefValue)) return err('#VALUE!', 'OFFSET expects a reference.');
  const dr = argNum(args[1], ctx, 0), dc = argNum(args[2], ctx, 0);
  const h = argNum(args[3], ctx, ref.rows), w = argNum(args[4], ctx, ref.cols);
  for (const x of [dr, dc, h, w]) if (isError(x)) return x;
  const r1 = ref.r1 + Math.trunc(dr as number);
  const c1 = ref.c1 + Math.trunc(dc as number);
  const hh = Math.trunc(h as number), ww = Math.trunc(w as number);
  if (hh < 1 || ww < 1) return err('#REF!', 'OFFSET height and width must be positive.');
  const r2 = r1 + hh - 1, c2 = c1 + ww - 1;
  if (r1 < 0 || c1 < 0 || r2 >= MAX_ROWS || c2 >= MAX_COLS) return err('#REF!', 'OFFSET evaluates to an out of bounds range.');
  return new RefValue(ref.sheetId, r1, c1, r2, c2);
}, { volatile: true });

def(C, 'INDIRECT', 'INDIRECT(cell_reference_as_string, [is_A1_notation])', 'A reference specified by a string.', 1, 2, 'raw', (args, ctx) => {
  const t = toText(toScalar(args[0], ctx));
  if (isError(t)) return t;
  const a1 = args[1] === undefined ? true : toBool(toScalar(args[1], ctx));
  if (isError(a1)) return a1;
  const s = t.trim();
  if (!a1) {
    const m = /^(?:(?:'((?:[^']|'')+)'|([^!]+))!)?R(\[-?\d+\]|\d+)?C(\[-?\d+\]|\d+)?$/i.exec(s);
    if (!m) return err('#REF!', `Unable to parse R1C1 reference "${s}".`);
    const sheetName = m[1]?.replace(/''/g, "'") ?? m[2];
    const sheetId = sheetName ? ctx.host.sheetIdByName(sheetName) : ctx.sheetId;
    if (!sheetId) return err('#REF!', `Unknown sheet "${sheetName}".`);
    const part = (p: string | undefined, cur: number) => (p === undefined ? cur : p.startsWith('[') ? cur + Number(p.slice(1, -1)) : Number(p) - 1);
    const r = part(m[3], ctx.row);
    const c = part(m[4], ctx.col);
    if (r < 0 || c < 0) return err('#REF!', 'Reference out of range.');
    return new RefValue(sheetId, r, c, r, c);
  }
  const toks = tokenize(s).filter((x) => x.type !== 'ws');
  if (toks.length === 1 && toks[0].type === 'ref') {
    const ref = toks[0].ref!;
    const sheetId = ref.sheet !== undefined ? ctx.host.sheetIdByName(ref.sheet) : ctx.sheetId;
    if (!sheetId) return err('#REF!', `Unknown sheet "${ref.sheet}".`);
    return new RefValue(sheetId, Math.min(ref.r1, ref.r2), Math.min(ref.c1, ref.c2), Math.max(ref.r1, ref.r2), Math.max(ref.c1, ref.c2));
  }
  if (toks.length === 1 && toks[0].type === 'name') {
    const v = ctx.host.resolveName(toks[0].value as string, ctx.sheetId);
    if (v instanceof RefValue) return v;
  }
  return err('#REF!', `"${s}" is not a valid cell/range reference.`);
}, { volatile: true });

def(C, 'ROW', 'ROW([cell_reference])', 'Row number of a cell.', 0, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (r === undefined) return ctx.row + 1;
  if (!(r instanceof RefValue)) return err('#VALUE!', 'ROW expects a reference.');
  if (r.rows === 1) return r.r1 + 1;
  const rr = clampRef(r, ctx);
  return Array.from({ length: rr.rows }, (_, i) => [rr.r1 + i + 1]);
});
def(C, 'COLUMN', 'COLUMN([cell_reference])', 'Column number of a cell.', 0, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (r === undefined) return ctx.col + 1;
  if (!(r instanceof RefValue)) return err('#VALUE!', 'COLUMN expects a reference.');
  if (r.cols === 1) return r.c1 + 1;
  const rr = clampRef(r, ctx);
  return [Array.from({ length: rr.cols }, (_, i) => rr.c1 + i + 1)];
});
def(C, 'ROWS', 'ROWS(range)', 'Number of rows in a range.', 1, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (r instanceof RefValue) return r.rows;
  return toMatrix(r, ctx).length;
});
def(C, 'COLUMNS', 'COLUMNS(range)', 'Number of columns in a range.', 1, 1, 'raw', (args, ctx) => {
  const r = args[0];
  if (r instanceof RefValue) return r.cols;
  return toMatrix(r, ctx)[0]?.length ?? 0;
});
def(C, 'CHOOSE', 'CHOOSE(index, choice1, [choice2, ...])', 'Value from a list by index.', 2, Infinity, 'lazy', (args, ctx) => {
  const i = toNumber(toScalar(args[0](), ctx));
  if (isError(i)) return i;
  const k = Math.trunc(i);
  if (k < 1 || k >= args.length) return err('#VALUE!', 'CHOOSE index out of range.');
  return args[k]();
});
def(C, 'ADDRESS', 'ADDRESS(row, column, [absolute_relative_mode], [use_a1_notation], [sheet])', 'Cell reference as text.', 2, 5, 'raw', (args, ctx) => {
  const r = argNum(args[0], ctx, 1), c = argNum(args[1], ctx, 1), mode = argNum(args[2], ctx, 1);
  for (const x of [r, c, mode]) if (isError(x)) return x;
  const a1 = args[3] === undefined || args[3] === null ? true : toBool(toScalar(args[3], ctx));
  if (isError(a1)) return a1;
  const sheet = args[4] !== undefined && args[4] !== null ? toText(toScalar(args[4], ctx)) : '';
  if (isError(sheet)) return sheet;
  const row = Math.trunc(r as number), col = Math.trunc(c as number), m = Math.trunc(mode as number);
  if (row < 1 || col < 1 || m < 1 || m > 4) return err('#VALUE!', 'Invalid ADDRESS arguments.');
  const absR = m === 1 || m === 2, absC = m === 1 || m === 3;
  const ref = a1
    ? `${absC ? '$' : ''}${colToName(col - 1)}${absR ? '$' : ''}${row}`
    : `R${absR ? row : `[${row}]`}C${absC ? col : `[${col}]`}`;
  return (sheet ? quoteSheet(sheet) + '!' : '') + ref;
});

// ---------------------------------------------------------------- dynamic arrays

def(C, 'TRANSPOSE', 'TRANSPOSE(array)', 'Swaps rows and columns.', 1, 1, 'raw', (args, ctx) => {
  const m = toMatrix(args[0], ctx);
  if (!m.length) return m;
  return m[0].map((_, j) => m.map((row) => row[j]));
});

def(C, 'FILTER', 'FILTER(range, condition1, [condition2, ... or value_if_empty])', 'Rows (or columns) of a range that meet conditions.', 2, Infinity, 'raw', (args, ctx) => {
  const m = toMatrix(args[0], ctx);
  const h = m.length;
  const w = m[0]?.length ?? 0;
  // Excel's third argument is the value for an empty result. A condition has one value for each row or column.
  let conds = args.slice(1).map((a) => toMatrix(a, ctx));
  let empty: Matrix | undefined;
  if (conds.length === 2 && conds[1].length * (conds[1][0]?.length ?? 0) === 1 && conds[0].length * (conds[0][0]?.length ?? 0) > 1) {
    empty = conds[1];
    conds = conds.slice(0, 1);
  }
  const byRow = conds.every((c) => c.length === h && (c[0]?.length ?? 0) === 1);
  const byCol = !byRow && conds.every((c) => c.length === 1 && (c[0]?.length ?? 0) === w);
  if (!byRow && !byCol) return err('#VALUE!', 'FILTER has mismatched range sizes.');
  const keep = (k: number) => {
    for (const c of conds) {
      const v = byRow ? c[k][0] : c[0][k];
      if (isError(v)) return v;
      const b = toBool(v);
      if (isError(b) || !b) return false;
    }
    return true;
  };
  let out: Matrix;
  if (byRow) {
    out = [];
    for (let i = 0; i < h; i++) {
      const k = keep(i);
      if (isError(k)) return k;
      if (k) out.push(m[i]);
    }
  } else {
    const cols: number[] = [];
    for (let j = 0; j < w; j++) {
      const k = keep(j);
      if (isError(k)) return k;
      if (k) cols.push(j);
    }
    out = cols.length ? m.map((row) => cols.map((j) => row[j])) : [];
  }
  if (!out.length || !out[0].length) return empty ? empty[0][0] ?? '' : err('#N/A', 'No matches are found in FILTER evaluation.');
  return out;
});

def(C, 'SORT', 'SORT(range, [sort_column], [is_ascending], ...)', 'Sorts the rows of a range.', 1, Infinity, 'raw', (args, ctx) => {
  const m = toMatrix(args[0], ctx).map((r) => [...r]);
  ctx.host.charge?.(m.length * SORT_WORK);
  // Excel's fourth argument, a boolean, sorts columns instead of rows.
  if (args.length === 4) {
    const byColumn = toScalar(args[3], ctx);
    if (typeof byColumn === 'boolean') {
      args = args.slice(0, 3);
      if (byColumn) {
        const flipped = FUNCTIONS.get('SORT')!.impl as FnImpl;
        const turn = (x: Matrix) => x[0].map((_, j) => x.map((row) => row[j]));
        const sorted = flipped([turn(m), ...args.slice(1)], ctx);
        return Array.isArray(sorted) ? turn(sorted) : sorted;
      }
    }
  }
  const keys: { col: number; asc: boolean }[] = [];
  for (let i = 1; i < args.length; i += 2) {
    const c = argNum(args[i], ctx, 1);
    if (isError(c)) return c;
    let asc: boolean | Scalar = true;
    if (args[i + 1] !== undefined) {
      const sv = toScalar(args[i + 1], ctx);
      asc = typeof sv === 'number' ? sv !== -1 && sv !== 0 : toBool(sv);
      if (isError(asc)) return asc;
    }
    const col = Math.trunc(c as number);
    if (col < 1 || col > (m[0]?.length ?? 0)) return err('#VALUE!', 'SORT column is out of range.');
    keys.push({ col: col - 1, asc: asc as boolean });
  }
  if (!keys.length) keys.push({ col: 0, asc: true });
  m.sort((a, b) => {
    for (const k of keys) {
      const x = a[k.col], y = b[k.col];
      if (x === null && y !== null) return 1;
      if (y === null && x !== null) return -1;
      const c = compareScalars(x, y);
      if (c) return k.asc ? c : -c;
    }
    return 0;
  });
  return m;
});

for (const name of ['TAKE', 'DROP'] as const) {
  def(C, name, name+'(array, rows, [columns])', 'Select or exclude rows and columns from either edge.', 2, 3, 'raw', (args,ctx) => {
    const matrix = toMatrix(args[0],ctx);
    const bounds = (count:Value|undefined, length:number) => {
      if (count == null) return [0,length];
      const raw = toNumber(toScalar(count,ctx));
      if (isError(raw)) return raw;
      const n = Math.trunc(raw);
      const size = Math.min(Math.abs(n),length);
      if (name === 'TAKE') return n < 0 ? [length-size,length] : [0,size];
      return n < 0 ? [0,length-size] : [size,length];
    };
    const rows = bounds(args[1],matrix.length);
    if (isError(rows)) return rows;
    const cols = bounds(args[2],matrix[0]?.length ?? 0);
    if (isError(cols)) return cols;
    if (rows[1] === rows[0] || cols[1] === cols[0]) return err('#CALC!', 'The resulting array is empty.');
    return matrix.slice(...rows).map(row=>row.slice(...cols));
  });
}

for (const name of ['CHOOSECOLS','CHOOSEROWS'] as const) {
  def(C,name,name+'(array, index1, [index2, ...])','Select, reorder or repeat rows or columns.',2,255,'raw',(args,ctx)=>{
    const matrix=toMatrix(args[0],ctx);
    const columns=name==='CHOOSECOLS';
    const limit=columns ? matrix[0]?.length??0 : matrix.length;
    const indices:number[]=[];
    for (const arg of args.slice(1)) {
      for (const row of toMatrix(arg,ctx)) for (const value of row) {
        const number=toNumber(value);
        if (isError(number)) return number;
        const n=Math.trunc(number);
        if (!n || Math.abs(n)>limit) return err('#VALUE!', 'Index outside array.');
        if ((indices.length+1)*(columns ? matrix.length : matrix[0]?.length??0)>1_000_000)
          throw new LimitError('Selected array exceeds the calculation limit.');
        indices.push(n<0 ? limit+n : n-1);
      }
    }
    return columns ? matrix.map(row=>indices.map(index=>row[index])) : indices.map(index=>matrix[index].slice());
  });
}
