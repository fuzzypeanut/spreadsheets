// Mathematical and statistical functions.
import { roundDecimal, roundHalfAway } from '../format';
import {
  def, alias, collectNumbers, err, isError, makeCriteria, numResult, toMatrix, toNumber, toScalar, flatten, compareScalars, withoutSubtotals,
  RefValue, FUNCTIONS, FormulaError, LimitError, LIST_WORK, clampRef, dependsOnEnd, criterionValues, ordered, hasWild, SEARCH_WORK, compareRounded, totalsOf, type FnCtx, type Matrix, type Order, type Scalar, type Value,
} from './registry';
import { textToNumber } from '../format';

const M = 'Math';
const S = 'Statistical';

type N = number;

/** Define a scalar numeric function of fixed arity with optional defaults. */
function numFn(cat: string, name: string, syntax: string, desc: string, min: number, max: number, fn: (...a: N[]) => Scalar, defaults: N[] = []) {
  def(cat, name, syntax, desc, min, max, 'scalar', (args) => {
    const ns: N[] = [];
    for (let i = 0; i < max; i++) {
      const a = args[i];
      if (a === undefined || (a === null && i >= min)) {
        if (i < min) ns.push(0);
        else if (defaults[i - min] !== undefined) ns.push(defaults[i - min]);
        else break;
        continue;
      }
      const n = toNumber(a as Scalar);
      if (isError(n)) return n;
      ns.push(n);
    }
    const r = fn(...ns);
    return typeof r === 'number' ? numResult(r) : r;
  });
}

const NUM = (m = 'Invalid numeric argument.') => err('#NUM!', m);
const DIV0 = () => err('#DIV/0!', 'Division by zero.');

// ---------------------------------------------------------------- math

/** Sum and count of all numbers. They are added in the order of the arguments, so only the first range can use its totals. */
function sumOf(args: Value[], ctx: FnCtx): { sum: number; count: number } | Scalar {
  const first = totalsOf(args[0], ctx);
  if (first?.error) return first.error;
  const ns = collectNumbers(first ? args.slice(1) : args, ctx);
  if (isError(ns)) return ns;
  let sum = first?.sum ?? 0;
  for (const n of ns) sum += n;
  return { sum, count: (first?.count ?? 0) + ns.length };
}
const isTotal = (x: ReturnType<typeof sumOf>): x is { sum: number; count: number } => !!x && typeof x === 'object' && 'sum' in x;

def(M, 'SUM', 'SUM(value1, [value2, ...])', 'Returns the sum of a series of numbers and/or cells.', 1, Infinity, 'raw', (args, ctx) => {
  const t = sumOf(args, ctx);
  return isTotal(t) ? numResult(t.sum) : t;
});

def(M, 'PRODUCT', 'PRODUCT(value1, [value2, ...])', 'Multiplies a series of numbers.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  if (ns.length === 0) return 0;
  return numResult(ns.reduce((a, b) => a * b, 1));
});

def(M, 'SUMSQ', 'SUMSQ(value1, [value2, ...])', 'Returns the sum of the squares.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  return numResult(ns.reduce((a, b) => a + b * b, 0));
});

numFn(M, 'ABS', 'ABS(value)', 'Absolute value.', 1, 1, Math.abs);
numFn(M, 'ROUND', 'ROUND(value, [places])', 'Rounds half away from zero.', 1, 2, (x, d) => roundHalfAway(x, Math.trunc(d)), [0]);
numFn(M, 'ROUNDUP', 'ROUNDUP(value, [places])', 'Rounds away from zero.', 1, 2,
  (x, d) => roundDecimal(x, Math.trunc(d), Math.ceil), [0]);
numFn(M, 'ROUNDDOWN', 'ROUNDDOWN(value, [places])', 'Rounds toward zero.', 1, 2,
  (x, d) => roundDecimal(x, Math.trunc(d), Math.floor), [0]);
numFn(M, 'INT', 'INT(value)', 'Rounds down to the nearest integer.', 1, 1, Math.floor);
numFn(M, 'TRUNC', 'TRUNC(value, [places])', 'Truncates a number.', 1, 2,
  (x, d) => roundDecimal(x, Math.trunc(d), Math.floor), [0]);
numFn(M, 'MOD', 'MOD(dividend, divisor)', 'Remainder after division, with the sign of the divisor.', 2, 2, (a, b) => {
  if (b === 0) return DIV0();
  const r = a - b * Math.floor(a / b);
  return Math.abs(r) < 1e-12 * Math.abs(b) ? 0 : r;
});
numFn(M, 'POWER', 'POWER(base, exponent)', 'Raises a number to a power.', 2, 2, (a, b) => {
  if (a === 0 && b < 0) return DIV0();
  const r = Math.pow(a, b);
  return Number.isNaN(r) ? NUM() : r;
});
numFn(M, 'SQRT', 'SQRT(value)', 'Positive square root.', 1, 1, (x) => (x < 0 ? NUM('SQRT of a negative number.') : Math.sqrt(x)));
numFn(M, 'EXP', 'EXP(exponent)', 'e raised to a power.', 1, 1, Math.exp);
numFn(M, 'LN', 'LN(value)', 'Natural logarithm.', 1, 1, (x) => (x <= 0 ? NUM() : Math.log(x)));
numFn(M, 'LOG10', 'LOG10(value)', 'Base-10 logarithm.', 1, 1, (x) => (x <= 0 ? NUM() : Math.log10(x)));
numFn(M, 'LOG', 'LOG(value, [base])', 'Logarithm to a base (default 10).', 1, 2, (x, b) => (x <= 0 || b <= 0 || b === 1 ? NUM() : Math.log(x) / Math.log(b)), [10]);
def(M, 'PI', 'PI()', 'The number π.', 0, 0, 'raw', () => Math.PI);
def(M, 'RAND', 'RAND()', 'Random number between 0 and 1.', 0, 0, 'raw', () => Math.random(), { volatile: true });
def(M, 'RANDBETWEEN', 'RANDBETWEEN(low, high)', 'Random integer between two values.', 2, 2, 'scalar', (a) => {
  const lo = toNumber(a[0] as Scalar);
  const hi = toNumber(a[1] as Scalar);
  if (isError(lo)) return lo;
  if (isError(hi)) return hi;
  const l = Math.ceil(lo);
  const h = Math.floor(hi);
  if (l > h) return NUM();
  return l + Math.floor(Math.random() * (h - l + 1));
}, { volatile: true });
numFn(M, 'SIGN', 'SIGN(value)', 'Sign of a number (-1, 0, 1).', 1, 1, Math.sign);
numFn(M, 'CEILING', 'CEILING(value, [factor])', 'Rounds up to the nearest multiple of factor.', 1, 2, (x, f) => {
  if (f === 0) return 0;
  if (x > 0 && f < 0) return NUM();
  return Math.ceil(roundHalfAway(x / f, 9)) * f;
}, [1]);
numFn(M, 'FLOOR', 'FLOOR(value, [factor])', 'Rounds down to the nearest multiple of factor.', 1, 2, (x, f) => {
  if (f === 0) return DIV0();
  if (x > 0 && f < 0) return NUM();
  return Math.floor(roundHalfAway(x / f, 9)) * f;
}, [1]);
numFn(M, 'MROUND', 'MROUND(value, factor)', 'Rounds to the nearest multiple.', 2, 2, (x, f) => {
  if (f === 0) return 0;
  if (Math.sign(x) * Math.sign(f) < 0) return NUM();
  return roundHalfAway(x / f, 0) * f;
});
numFn(M, 'EVEN', 'EVEN(value)', 'Rounds up to the nearest even integer.', 1, 1, (x) => {
  const s = x < 0 ? -1 : 1;
  const c = Math.ceil(Math.abs(x));
  return s * (c % 2 ? c + 1 : c);
});
numFn(M, 'ODD', 'ODD(value)', 'Rounds up to the nearest odd integer.', 1, 1, (x) => {
  const s = x < 0 ? -1 : 1;
  const c = Math.ceil(Math.abs(x));
  return s * (c % 2 ? c : c + 1);
});
function fact(n: number): number {
  if (n > 170) return Infinity; // beyond the largest number, and an unbounded loop
  let r = 1;
  for (let i = 2; i <= n; i++) r *= i;
  return r;
}
numFn(M, 'FACT', 'FACT(value)', 'Factorial.', 1, 1, (x) => (x < 0 ? NUM() : fact(Math.floor(x))));
numFn(M, 'COMBIN', 'COMBIN(n, k)', 'Number of combinations.', 2, 2, (n, k) => {
  n = Math.trunc(n);
  k = Math.trunc(k);
  if (n < 0 || k < 0 || k > n) return NUM();
  k = Math.min(k, n - k);
  let r = 1;
  for (let i = 1; i <= k && Number.isFinite(r); i++) r = (r * (n - k + i)) / i;
  return Math.round(r);
});
function gcd2(a: number, b: number): number {
  while (b) [a, b] = [b, a % b];
  return a;
}
def(M, 'GCD', 'GCD(value1, ...)', 'Greatest common divisor.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  if (ns.some((n) => n < 0)) return NUM();
  return ns.map(Math.trunc).reduce(gcd2, 0);
});
def(M, 'LCM', 'LCM(value1, ...)', 'Least common multiple.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  if (ns.some((n) => n < 0)) return NUM();
  return ns.map(Math.trunc).reduce((a, b) => (a === 0 || b === 0 ? 0 : (a * b) / gcd2(a, b)), 1);
});
numFn(M, 'QUOTIENT', 'QUOTIENT(dividend, divisor)', 'Integer part of a division.', 2, 2, (a, b) => (b === 0 ? DIV0() : Math.trunc(a / b)));
numFn(M, 'DEGREES', 'DEGREES(angle)', 'Radians to degrees.', 1, 1, (x) => (x * 180) / Math.PI);
numFn(M, 'RADIANS', 'RADIANS(angle)', 'Degrees to radians.', 1, 1, (x) => (x * Math.PI) / 180);
numFn(M, 'SIN', 'SIN(angle)', 'Sine.', 1, 1, Math.sin);
numFn(M, 'COS', 'COS(angle)', 'Cosine.', 1, 1, Math.cos);
numFn(M, 'TAN', 'TAN(angle)', 'Tangent.', 1, 1, Math.tan);
numFn(M, 'ASIN', 'ASIN(value)', 'Inverse sine.', 1, 1, (x) => (Math.abs(x) > 1 ? NUM() : Math.asin(x)));
numFn(M, 'ACOS', 'ACOS(value)', 'Inverse cosine.', 1, 1, (x) => (Math.abs(x) > 1 ? NUM() : Math.acos(x)));
numFn(M, 'ATAN', 'ATAN(value)', 'Inverse tangent.', 1, 1, Math.atan);
numFn(M, 'ATAN2', 'ATAN2(x, y)', 'Angle from the x-axis to (x, y).', 2, 2, (x, y) => (x === 0 && y === 0 ? DIV0() : Math.atan2(y, x)));

def(M, 'SUMPRODUCT', 'SUMPRODUCT(array1, [array2, ...])', 'Sum of products of corresponding entries.', 1, Infinity, 'raw', (args, ctx) => {
  const ms = args.map((a) => toMatrix(a, ctx));
  const h = ms[0].length;
  const w = ms[0][0]?.length ?? 0;
  if (ms.some((m) => m.length !== h || (m[0]?.length ?? 0) !== w)) return err('#VALUE!', 'SUMPRODUCT arrays have different sizes.');
  let s = 0;
  for (let i = 0; i < h; i++)
    for (let j = 0; j < w; j++) {
      let p = 1;
      for (const m of ms) {
        const v = m[i][j];
        if (isError(v)) return v;
        p *= typeof v === 'number' ? v : 0;
      }
      s += p;
    }
  return numResult(s);
});

/** Iterate (criteriaRange, criterion) pairs; returns matching mask over the first range's shape. */
function criteriaMask(pairs: [Value, Value][], ctx: FnCtx): { mask: boolean[][]; h: number; w: number } | Scalar {
  let mask: boolean[][] | null = null;
  let h = 0;
  let w = 0;
  for (const [rng, crit] of pairs) {
    const m = toMatrix(rng, ctx);
    const c = toScalar(crit, ctx);
    const pred = makeCriteria(c);
    if (mask === null) {
      h = m.length;
      w = m[0]?.length ?? 0;
      mask = m.map((row) => row.map((v) => pred(v)));
    } else {
      if (m.length !== h || (m[0]?.length ?? 0) !== w) return err('#VALUE!', 'Criteria ranges must have the same size.');
      for (let i = 0; i < h; i++) for (let j = 0; j < w; j++) if (mask[i][j] && !pred(m[i][j])) mask[i][j] = false;
    }
  }
  return { mask: mask ?? [], h, w };
}

interface Matches {
  /** Matching cells of a column, counted from its first cell. */
  at: number[];
  h: number;
}

/** The cells of single columns that meet all criteria. Undefined for other ranges, or when `indexed` and only a scan finds them. */
function columnMatches(pairs: [Value, Value][], ctx: FnCtx, indexed = false): Matches | undefined {
  const { host } = ctx;
  if (!host.lists) return undefined;
  const columns: { ref: RefValue; crit: Scalar }[] = [];
  for (const [rng, crit] of pairs) {
    if (!(rng instanceof RefValue) || rng.cols !== 1) return undefined;
    const ref = clampRef(rng, ctx, false);
    // Whole columns always have the same size, but another range can be shorter or longer than their used part.
    const first = pairs[0][0] as RefValue;
    if (rng.rows !== first.rows || rng.sheetId !== first.sheetId) for (const [other] of pairs) if (other instanceof RefValue) dependsOnEnd(other, ctx);
    if (columns.length && ref.rows !== columns[0].ref.rows) return undefined;
    columns.push({ ref, crit: toScalar(crit, ctx) });
  }
  const h = columns[0].ref.rows;
  let at: number[] | undefined;
  for (const { ref, crit } of columns) {
    const values = host.shares!(ref) ? criterionValues(crit) : null;
    if (!values) continue;
    const lists = host.lists(ref.sheetId);
    host.chargeRange!(ref, LIST_WORK, true);
    const { r2 } = lists.used(ref);
    const rows = r2 < ref.r1 ? [] : lists.matching(ref.c1, ref.r1, r2, values);
    if (!at || rows.length < at.length) at = rows.map((r) => r - ref.r1);
  }
  if (!at && indexed) return undefined;
  if (indexed || columns.every(({ crit }) => makeCriteria(crit)(null))) for (const [rng] of pairs) dependsOnEnd(rng as RefValue, ctx);
  for (const { ref, crit } of columns) {
    host.charge!((at?.length ?? h) * (typeof crit === 'string' && hasWild(crit) ? SEARCH_WORK : 2));
    const pred = makeCriteria(crit), cell = cellsOf(ref, ctx), found: number[] = [];
    host.noteRead!(ref);
    if (at) {
      for (const i of at) if (pred(cell(i))) found.push(i);
    } else for (let i = 0; i < h; i++) if (pred(cell(i))) found.push(i);
    at = found;
  }
  return { at: at!, h };
}

/** Reads cells of a column, counted from its first cell. */
function cellsOf(ref: RefValue, ctx: FnCtx): (i: number) => Scalar {
  const lists = ctx.host.lists!(ref.sheetId);
  const { r2 } = lists.used(ref);
  const values = r2 < ref.r1 ? [] : lists.column(ref.c1, ref.r1, r2);
  return (i) => (ref.r1 + i > r2 ? null : values[ref.r1 + i]);
}

/** Numbers of the cells in `target` that lie where the criteria are met, or the first error among them. */
function matchedNumbers(target: Value, pairs: [Value, Value][], ctx: FnCtx): number[] | FormulaError | undefined {
  if (!(target instanceof RefValue)) return undefined;
  const found = columnMatches(pairs, ctx);
  if (!found) return undefined;
  ctx.host.charge!(found.at.length);
  const shaped = new RefValue(target.sheetId, target.r1, target.c1, target.r1 + found.h - 1, target.c1);
  ctx.host.readsBeyond?.(shaped);
  const cell = cellsOf(shaped, ctx);
  const out: number[] = [];
  for (const i of found.at) {
    let v = cell(i);
    // Only these cells of the range count. The engine notes when one of them has no result.
    if (v === null || isError(v)) v = ctx.host.getCellValue(target.sheetId, target.r1 + i, target.c1);
    if (isError(v)) return v;
    if (typeof v === 'number') out.push(v);
  }
  return out;
}

/** How many cells meet a criterion that compares numbers, from the sorted numbers of the range. */
function countCompared(range: Value, criterion: Value, ctx: FnCtx): number | undefined {
  if (!(range instanceof RefValue) || !ctx.host.shares?.(range)) return undefined;
  const crit = toScalar(criterion, ctx);
  const m = typeof crit === 'string' ? /^(<=|>=|<|>)([\s\S]+)$/.exec(crit) : null;
  const n = m && !m[2].startsWith('=') && !(m[1] === '<' && m[2].startsWith('>')) ? textToNumber(m[2]) : null;
  if (!m || n === null) return undefined;
  ctx.host.chargeRange!(range, LIST_WORK, true);
  const order = ctx.host.lists!(range.sheetId).order(range, true) as Order;
  ctx.host.noteRead!(range);
  const below = order.while((x) => compareRounded(x, n) < 0), upTo = order.while((x) => compareRounded(x, n) <= 0);
  return m[1] === '<' ? below : m[1] === '<=' ? upTo : m[1] === '>' ? order.size - upTo : order.size - below;
}

/** How many cells of a column differ from a value that an index finds. */
function countOthers(range: Value, criterion: Value, ctx: FnCtx): number | undefined {
  const crit = toScalar(criterion, ctx);
  if (typeof crit !== 'string' || !crit.startsWith('<>') || crit.startsWith('<>#')) return undefined;
  const equal = columnMatches([[range, '=' + crit.slice(2)]], ctx, true);
  return equal && equal.h - equal.at.length;
}

function countMatches(range: Value, criterion: Value, ctx: FnCtx): number | undefined {
  return countCompared(range, criterion, ctx) ?? countOthers(range, criterion, ctx) ?? columnMatches([[range, criterion]], ctx)?.at.length;
}

/** Resolve the sum range for SUMIF: same shape as the criteria range, anchored at its top-left. */
function shapeLike(target: Value, h: number, w: number, ctx: FnCtx): Matrix {
  if (target instanceof RefValue) {
    const shaped = new RefValue(target.sheetId, target.r1, target.c1, target.r1 + h - 1, target.c1 + w - 1);
    ctx.host.readsBeyond?.(shaped);
    return toMatrix(shaped, ctx);
  }
  return toMatrix(target, ctx);
}

export function clampedShape(v: Value, ctx: FnCtx): { h: number; w: number } {
  const m = toMatrix(v, ctx);
  return { h: m.length, w: m[0]?.length ?? 0 };
}

def(M, 'SUMIF', 'SUMIF(range, criterion, [sum_range])', 'Sum of cells that meet a criterion.', 2, 3, 'raw', (args, ctx) => {
  const ns = matchedNumbers(args[2] ?? args[0], [[args[0], args[1]]], ctx);
  if (isError(ns)) return ns;
  if (ns) return numResult(ns.reduce((a, b) => a + b, 0));
  const res = criteriaMask([[args[0], args[1]]], ctx);
  if (!res || typeof res !== 'object' || !('mask' in res)) return res as Scalar;
  const vals = args[2] !== undefined && args[2] !== null ? shapeLike(args[2], res.h, res.w, ctx) : toMatrix(args[0], ctx);
  let s = 0;
  for (let i = 0; i < res.h; i++)
    for (let j = 0; j < res.w; j++)
      if (res.mask[i][j]) {
        const v = vals[i]?.[j];
        if (isError(v)) return v;
        if (typeof v === 'number') s += v;
      }
  return numResult(s);
});

function pairsFrom(args: Value[], start: number): [Value, Value][] {
  const pairs: [Value, Value][] = [];
  for (let i = start; i + 1 < args.length; i += 2) pairs.push([args[i], args[i + 1]]);
  return pairs;
}

function ifsAggregate(name: string, agg: (ns: number[]) => Scalar) {
  def(name === 'SUMIFS' ? M : S, name, `${name}(${name === 'COUNTIFS' ? '' : 'range, '}criteria_range1, criterion1, ...)`,
    `${name.replace('IFS', '')} of cells that meet multiple criteria.`, name === 'COUNTIFS' ? 2 : 3, Infinity, 'raw', (args, ctx) => {
      const start = name === 'COUNTIFS' ? 0 : 1;
      if ((args.length - start) % 2 !== 0) return err('#N/A', `${name} expects criteria in range/criterion pairs.`);
      const pairs = pairsFrom(args, start);
      if (name === 'COUNTIFS') {
        const n = pairs.length === 1 ? countMatches(...pairs[0], ctx) : columnMatches(pairs, ctx)?.at.length;
        if (n !== undefined) return n;
      } else {
        const found = matchedNumbers(args[0], pairs, ctx);
        if (found) return isError(found) ? found : agg(found);
      }
      const res = criteriaMask(pairs, ctx);
      if (!res || typeof res !== 'object' || !('mask' in res)) return res as Scalar;
      if (name === 'COUNTIFS') {
        let c = 0;
        for (const row of res.mask) for (const b of row) if (b) c++;
        return c;
      }
      // Range matrices may be shared (cached), so reshape into a new value rather than mutating.
      let vals = toMatrix(args[0], ctx);
      if (vals.length !== res.h || (vals[0]?.length ?? 0) !== res.w) vals = shapeLike(args[0], res.h, res.w, ctx);
      const ns: number[] = [];
      for (let i = 0; i < res.h; i++)
        for (let j = 0; j < res.w; j++)
          if (res.mask[i][j]) {
            const v = vals[i]?.[j];
            if (isError(v)) return v;
            if (typeof v === 'number') ns.push(v);
          }
      return agg(ns);
    });
}
ifsAggregate('SUMIFS', (ns) => numResult(ns.reduce((a, b) => a + b, 0)));
ifsAggregate('COUNTIFS', () => 0);
ifsAggregate('AVERAGEIFS', (ns) => (ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : DIV0()));
ifsAggregate('MAXIFS', (ns) => (ns.length ? ns.reduce((a, b) => (b > a ? b : a)) : 0));
ifsAggregate('MINIFS', (ns) => (ns.length ? ns.reduce((a, b) => (b < a ? b : a)) : 0));

def(S, 'COUNTIF', 'COUNTIF(range, criterion)', 'Count of cells that meet a criterion.', 2, 2, 'raw', (args, ctx) => {
  const count = countMatches(args[0], args[1], ctx);
  if (count !== undefined) return count;
  const res = criteriaMask([[args[0], args[1]]], ctx);
  if (!res || typeof res !== 'object' || !('mask' in res)) return res as Scalar;
  let c = 0;
  for (const row of res.mask) for (const b of row) if (b) c++;
  return c;
});

def(S, 'AVERAGEIF', 'AVERAGEIF(range, criterion, [average_range])', 'Average of cells that meet a criterion.', 2, 3, 'raw', (args, ctx) => {
  const ns = matchedNumbers(args[2] ?? args[0], [[args[0], args[1]]], ctx);
  if (isError(ns)) return ns;
  if (ns) return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : DIV0();
  const res = criteriaMask([[args[0], args[1]]], ctx);
  if (!res || typeof res !== 'object' || !('mask' in res)) return res as Scalar;
  const vals = args[2] !== undefined && args[2] !== null ? shapeLike(args[2], res.h, res.w, ctx) : toMatrix(args[0], ctx);
  let s = 0;
  let n = 0;
  for (let i = 0; i < res.h; i++)
    for (let j = 0; j < res.w; j++)
      if (res.mask[i][j]) {
        const v = vals[i]?.[j];
        if (isError(v)) return v;
        if (typeof v === 'number') {
          s += v;
          n++;
        }
      }
  return n ? s / n : DIV0();
});

// ---------------------------------------------------------------- statistics

function statFn(name: string, syntax: string, desc: string, fn: (ns: number[]) => Scalar, opts: { a?: boolean } = {}) {
  def(S, name, syntax, desc, 1, Infinity, 'raw', (args, ctx) => {
    const ns = collectNumbers(args, ctx, opts.a ? { countBoolsInRanges: true, textAsZero: true } : {});
    if (isError(ns)) return ns;
    const r = fn(ns);
    return typeof r === 'number' ? numResult(r) : r;
  });
}
const mean = (ns: number[]) => ns.reduce((a, b) => a + b, 0) / ns.length;
function variance(ns: number[], sample: boolean): Scalar {
  const n = ns.length;
  if (n < (sample ? 2 : 1)) return DIV0();
  const m = mean(ns);
  let s = 0;
  for (const x of ns) s += (x - m) * (x - m);
  return s / (sample ? n - 1 : n);
}

def(S, 'AVERAGE', 'AVERAGE(value1, [value2, ...])', 'Numerical average, ignoring text.', 1, Infinity, 'raw', (args, ctx) => {
  const t = sumOf(args, ctx);
  return !isTotal(t) ? t : t.count ? numResult(t.sum / t.count) : DIV0();
});
statFn('AVERAGEA', 'AVERAGEA(value1, ...)', 'Average counting text as 0 and booleans as 1/0.', (ns) => (ns.length ? mean(ns) : DIV0()), { a: true });
for (const [name, desc, better] of [['MAX', 'Maximum', (a: number, b: number) => b > a], ['MIN', 'Minimum', (a: number, b: number) => b < a]] as const)
  def(S, name, `${name}(value1, [value2, ...])`, `${desc} value (0 if none).`, 1, Infinity, 'raw', (args, ctx) => {
    let best: number | undefined;
    for (const a of args) {
      const t = totalsOf(a, ctx);
      if (t?.error) return t.error;
      const ns = t ? (t.count ? [name === 'MAX' ? t.max : t.min] : []) : collectNumbers([a], ctx);
      if (isError(ns)) return ns;
      for (const n of ns) if (best === undefined || better(best, n)) best = n;
    }
    return numResult(best ?? 0);
  });
statFn('MAXA', 'MAXA(value1, ...)', 'Maximum counting text as 0.', (ns) => (ns.length ? ns.reduce((a, b) => (b > a ? b : a)) : 0), { a: true });
statFn('MINA', 'MINA(value1, ...)', 'Minimum counting text as 0.', (ns) => (ns.length ? ns.reduce((a, b) => (b < a ? b : a)) : 0), { a: true });
def(S, 'MEDIAN', 'MEDIAN(value1, ...)', 'Median value.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = args.length === 1 ? undefined : collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  const s = ordered(ns ? [ns] : args[0], ctx);
  if (isError(s)) return s;
  if (!s.size) return NUM();
  const h = s.size >> 1;
  return numResult(s.size % 2 ? s.at(h) : (s.at(h - 1) + s.at(h)) / 2);
});
statFn('MODE', 'MODE(value1, ...)', 'Most common value.', (ns) => {
  const counts = new Map<number, number>();
  let best: number | null = null;
  let bestC = 1;
  for (const x of ns) {
    const c = (counts.get(x) ?? 0) + 1;
    counts.set(x, c);
    if (c > bestC) {
      bestC = c;
      best = x;
    }
  }
  return best === null ? err('#N/A', 'No value repeats.') : best;
});
alias('MODE.SNGL', 'MODE');
statFn('STDEV', 'STDEV(value1, ...)', 'Sample standard deviation.', (ns) => {
  const v = variance(ns, true);
  return typeof v === 'number' ? Math.sqrt(v) : v;
});
statFn('STDEVP', 'STDEVP(value1, ...)', 'Population standard deviation.', (ns) => {
  const v = variance(ns, false);
  return typeof v === 'number' ? Math.sqrt(v) : v;
});
statFn('VAR', 'VAR(value1, ...)', 'Sample variance.', (ns) => variance(ns, true));
statFn('VARP', 'VARP(value1, ...)', 'Population variance.', (ns) => variance(ns, false));
alias('STDEV.S', 'STDEV');
alias('STDEV.P', 'STDEVP');
alias('VAR.S', 'VAR');
alias('VAR.P', 'VARP');

def(S, 'COUNT', 'COUNT(value1, [value2, ...])', 'Counts numeric values.', 1, Infinity, 'raw', (args, ctx) => {
  let c = 0;
  for (const a of args) {
    const t = totalsOf(a, ctx);
    if (t) c += t.count;
    else if (a instanceof RefValue || Array.isArray(a)) {
      for (const row of toMatrix(a, ctx)) for (const s of row) if (typeof s === 'number') c++;
    } else if (typeof a === 'number' || typeof a === 'boolean' || (typeof a === 'string' && !isError(toNumber(a)) && a.trim() !== '')) c++;
  }
  return c;
});
def(S, 'COUNTA', 'COUNTA(value1, [value2, ...])', 'Counts non-empty values.', 1, Infinity, 'raw', (args, ctx) => {
  let c = 0;
  for (const a of args) {
    const t = totalsOf(a, ctx);
    if (t) c += t.filled;
    else if (a instanceof RefValue || Array.isArray(a)) {
      for (const row of toMatrix(a, ctx)) for (const s of row) if (s !== null) c++;
    } else c++;
  }
  return c;
});
def(S, 'COUNTBLANK', 'COUNTBLANK(range)', 'Counts empty cells.', 1, 1, 'raw', (args, ctx) => {
  const value = args[0];
  const t = totalsOf(value, ctx);
  if (t && value instanceof RefValue) return value.rows * value.cols - t.filled + t.emptyText;
  const matrix = toMatrix(value, ctx);
  let count = value instanceof RefValue
    ? value.rows * value.cols - matrix.reduce((size,row)=>size+row.length,0)
    : 0;
  for (const row of matrix) for (const cell of row) if (cell === null || cell === '') count++;
  return count;
});

function kth(args: Value[], ctx: FnCtx, largest: boolean): Scalar {
  const s = ordered(args[0], ctx);
  if (isError(s)) return s;
  const k = toNumber(toScalar(args[1], ctx));
  if (isError(k)) return k;
  const kk = Math.ceil(k);
  if (kk < 1 || kk > s.size) return NUM('k is out of range.');
  return s.at(largest ? s.size - kk : kk - 1);
}
def(S, 'LARGE', 'LARGE(data, n)', 'nth largest value.', 2, 2, 'raw', (a, c) => kth(a, c, true));
def(S, 'SMALL', 'SMALL(data, n)', 'nth smallest value.', 2, 2, 'raw', (a, c) => kth(a, c, false));

def(S, 'RANK', 'RANK(value, data, [is_ascending])', 'Rank of a value in a data set.', 2, 3, 'raw', (args, ctx) => {
  const x = toNumber(toScalar(args[0], ctx));
  if (isError(x)) return x;
  const s = ordered(args[1], ctx);
  if (isError(s)) return s;
  const asc = args[2] !== undefined && args[2] !== null ? toNumber(toScalar(args[2], ctx)) : 0;
  if (isError(asc)) return asc;
  const below = s.while((n) => n < x), upTo = s.while((n) => n <= x);
  if (below === upTo) return err('#N/A', 'Value not found in data.');
  return 1 + (asc ? below : s.size - upTo);
});
alias('RANK.EQ', 'RANK');

function percentile(s: Order, p: number): Scalar {
  if (!s.size || p < 0 || p > 1) return NUM();
  const pos = (s.size - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return s.at(lo) + (s.at(hi) - s.at(lo)) * (pos - lo);
}
def(S, 'PERCENTILE', 'PERCENTILE(data, percentile)', 'Value at a given percentile (inclusive).', 2, 2, 'raw', (args, ctx) => {
  const ns = ordered(args[0], ctx);
  if (isError(ns)) return ns;
  const p = toNumber(toScalar(args[1], ctx));
  if (isError(p)) return p;
  return percentile(ns, p);
});
alias('PERCENTILE.INC', 'PERCENTILE');
def(S, 'QUARTILE', 'QUARTILE(data, quartile)', 'Quartile of a data set (inclusive).', 2, 2, 'raw', (args, ctx) => {
  const ns = ordered(args[0], ctx);
  if (isError(ns)) return ns;
  const q = toNumber(toScalar(args[1], ctx));
  if (isError(q)) return q;
  const qi = Math.trunc(q);
  if (qi < 0 || qi > 4) return NUM();
  return percentile(ns, qi / 4);
});
alias('QUARTILE.INC', 'QUARTILE');

def(S, 'CORREL', 'CORREL(data_y, data_x)', 'Pearson correlation coefficient.', 2, 2, 'raw', (args, ctx) => {
  const a = flatten([args[0]], ctx);
  const b = flatten([args[1]], ctx);
  if (a.length !== b.length) return err('#N/A', 'Arrays have different sizes.');
  const xs: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < a.length; i++) {
    if (isError(a[i])) return a[i];
    if (isError(b[i])) return b[i];
    if (typeof a[i] === 'number' && typeof b[i] === 'number') {
      xs.push(a[i] as number);
      ys.push(b[i] as number);
    }
  }
  if (xs.length < 2) return DIV0();
  const mx = mean(xs);
  const my = mean(ys);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) ** 2;
    syy += (ys[i] - my) ** 2;
  }
  if (sxx === 0 || syy === 0) return DIV0();
  return sxy / Math.sqrt(sxx * syy);
});

def(M, 'SUBTOTAL', 'SUBTOTAL(function_code, range1, ...)', 'Subtotal using a function code (1-11, 101-111). Skips nested subtotals. Hidden rows are included.', 2, Infinity, 'raw', (args, ctx) => {
  const code = toNumber(toScalar(args[0], ctx));
  if (isError(code)) return code;
  const names: Record<number, string> = { 1: 'AVERAGE', 2: 'COUNT', 3: 'COUNTA', 4: 'MAX', 5: 'MIN', 6: 'PRODUCT', 7: 'STDEV', 8: 'STDEVP', 9: 'SUM', 10: 'VAR', 11: 'VARP' };
  const fname = names[code > 100 ? code - 100 : code];
  if (!fname) return err('#VALUE!', 'Unknown SUBTOTAL function code.');
  const d = FUNCTIONS.get(fname)!;
  return (d.impl as (a: Value[], c: FnCtx) => Value)(args.slice(1).map((a) => withoutSubtotals(a, ctx)), ctx);
});


def(M, 'SEQUENCE', 'SEQUENCE(rows, [columns], [start], [step])', 'Array of sequential numbers.', 1, 4, 'raw', (args, ctx) => {
  const g = (i: number, d: number) => (args[i] === undefined || args[i] === null ? d : toNumber(toScalar(args[i], ctx)));
  const r = g(0, 1), c = g(1, 1), s = g(2, 1), st = g(3, 1);
  for (const x of [r, c, s, st]) if (isError(x)) return x;
  const rows = Math.trunc(r as number), cols = Math.trunc(c as number);
  if (rows < 1 || cols < 1) return err('#VALUE!', 'SEQUENCE size must be positive.');
  if (rows * cols > 1_000_000) throw new LimitError('SEQUENCE result too large.');
  ctx.host.charge?.(rows * cols * 2);
  const out: Matrix = [];
  for (let i = 0; i < rows; i++) {
    const row: Scalar[] = [];
    for (let j = 0; j < cols; j++) row.push((s as number) + (i * cols + j) * (st as number));
    out.push(row);
  }
  return out;
});

export const _compare = compareScalars;
