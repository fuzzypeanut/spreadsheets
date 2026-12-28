// Less common mathematical, conversion, text, date and financial functions that Office workbooks use.
import { formatValue, roundDecimal, roundHalfAway, serialToParts } from '../format';
import {
  def, alias, err, isError, LimitError, collectNumbers, flatten, numeric, numResult, toMatrix, toNumber, toScalar, toText, withoutSubtotals, FUNCTIONS,
  RefValue, type FnCtx, type FnImpl, type Matrix, type Scalar, type Value,
} from './registry';

const M = 'Math';
const E = 'Engineering';
const T = 'Text';
const D = 'Date';
const F = 'Financial';
const I = 'Info';
const NUM = (m = 'Invalid numeric argument.') => err('#NUM!', m);
const VALUE = (m = 'Invalid argument.') => err('#VALUE!', m);
const DIV0 = () => err('#DIV/0!', 'Division by zero.');
const R = undefined; // a required argument

// ---------------------------------------------------------------- math

const real = (name: string, desc: string, fn: (x: number) => number) =>
  numeric(M, name, `${name}(value)`, desc, 1, [R], (x) => {
    const y = fn(x);
    return Number.isNaN(y) ? NUM() : y;
  });
real('SINH', 'Hyperbolic sine.', Math.sinh);
real('COSH', 'Hyperbolic cosine.', Math.cosh);
real('TANH', 'Hyperbolic tangent.', Math.tanh);
real('ASINH', 'Inverse hyperbolic sine.', Math.asinh);
real('ACOSH', 'Inverse hyperbolic cosine.', Math.acosh);
real('ATANH', 'Inverse hyperbolic tangent.', Math.atanh);
real('ACOT', 'Inverse cotangent.', (x) => Math.PI / 2 - Math.atan(x));
real('SQRTPI', 'Square root of a number times π.', (x) => Math.sqrt(x * Math.PI));
const reciprocal = (name: string, desc: string, fn: (x: number) => number) =>
  numeric(M, name, `${name}(angle)`, desc, 1, [R], (x) => (fn(x) === 0 ? DIV0() : 1 / fn(x)));
reciprocal('COT', 'Cotangent of an angle in radians.', Math.tan);
reciprocal('SEC', 'Secant of an angle in radians.', Math.cos);
reciprocal('CSC', 'Cosecant of an angle in radians.', Math.sin);

const multiple = (x: number, step: number, up: boolean) => {
  const q = roundHalfAway(x / step, 9);
  return (up ? Math.ceil(q) : Math.floor(q)) * step || 0;
};
for (const up of [true, false]) {
  const base = up ? 'CEILING' : 'FLOOR';
  const words = up ? 'up' : 'down';
  numeric(M, base + '.MATH', base + '.MATH(value, [factor], [mode])', `Rounds ${words} to a multiple. A mode other than 0 reverses the direction for negative numbers.`, 1, [R, 1, 0],
    (x, f, mode) => (f === 0 ? 0 : multiple(x, Math.abs(f), x < 0 && mode ? !up : up)));
  numeric(M, base + '.PRECISE', base + '.PRECISE(value, [factor])', `Rounds ${words} to a multiple, whatever the signs.`, 1, [R, 1], (x, f) => (f === 0 ? 0 : multiple(x, Math.abs(f), up)));
}
alias('ISO.CEILING', 'CEILING.PRECISE');
numeric(M, 'FACTDOUBLE', 'FACTDOUBLE(value)', 'Double factorial.', 1, [R], (x) => {
  if (x < -1) return NUM();
  if (x > 300) return NUM('The result is too large.');
  let r = 1;
  for (let i = Math.trunc(x); i > 1; i -= 2) r *= i;
  return r;
});
numeric(M, 'COMBINA', 'COMBINA(n, k)', 'Number of combinations with repetition.', 2, [R, R], (n, k) => {
  n = Math.trunc(n);
  k = Math.trunc(k);
  if (n < 0 || k < 0 || (n === 0 && k > 0)) return NUM();
  let r = 1;
  for (let i = 1; i <= k && Number.isFinite(r) && n > 1; i++) r = (r * (n - 1 + i)) / i;
  return Math.round(r);
});
def(M, 'MULTINOMIAL', 'MULTINOMIAL(value1, ...)', 'Factorial of a sum divided by the product of the factorials.', 1, Infinity, 'raw', (args, ctx) => {
  const ns = collectNumbers(args, ctx);
  if (isError(ns)) return ns;
  let r = 1, n = 0;
  for (const x of ns.map(Math.trunc)) {
    if (x < 0 || x > 1000) return NUM();
    for (let i = 1; i <= x; i++) r = (r * ++n) / i;
  }
  return numResult(Math.round(r));
});
def(M, 'SERIESSUM', 'SERIESSUM(x, n, m, coefficients)', 'Sum of a power series.', 4, 4, 'raw', (args, ctx) => {
  const p = args.slice(0, 3).map((a) => toNumber(toScalar(a, ctx)));
  const bad = p.find(isError);
  if (bad) return bad;
  const [x, n, m] = p as number[];
  const ns = collectNumbers([args[3]], ctx);
  return isError(ns) ? ns : numResult(ns.reduce((t, a, i) => t + a * x ** (n + i * m), 0));
});
const twoArrays = (name: string, desc: string, fn: (x: number, y: number) => number) =>
  def(M, name, `${name}(array_x, array_y)`, desc, 2, 2, 'raw', (args, ctx) => {
    const a = flatten([args[0]], ctx), b = flatten([args[1]], ctx);
    if (a.length !== b.length) return err('#N/A', 'Arrays have different sizes.');
    let total = 0;
    for (let i = 0; i < a.length; i++) {
      const x = a[i], y = b[i];
      if (isError(x)) return x;
      if (isError(y)) return y;
      if (typeof x === 'number' && typeof y === 'number') total += fn(x, y);
    }
    return numResult(total);
  });
twoArrays('SUMX2MY2', 'Sum of the differences of squares.', (x, y) => x * x - y * y);
twoArrays('SUMX2PY2', 'Sum of the sums of squares.', (x, y) => x * x + y * y);
twoArrays('SUMXMY2', 'Sum of the squares of differences.', (x, y) => (x - y) ** 2);

/** A matrix of numbers, or an error when a cell holds something else. */
function numbers(v: Value, ctx: FnCtx, square = false) {
  const m = toMatrix(v, ctx);
  if (square && (m.length !== m[0].length || m.length > 200)) return VALUE('A square matrix of at most 200 rows is expected.');
  // A square matrix is inverted or reduced, which takes a step for each number and row.
  if (square) ctx.host.charge?.(m.length ** 3);
  const bad = m.flat().find((x) => typeof x !== 'number');
  if (bad !== undefined) return isError(bad) ? bad : VALUE('Every cell of the matrix must be a number.');
  return m.map((row) => [...row]) as number[][];
}
def(M, 'MMULT', 'MMULT(matrix1, matrix2)', 'Matrix product.', 2, 2, 'raw', (args, ctx) => {
  const a = numbers(args[0], ctx), b = numbers(args[1], ctx);
  if (isError(a)) return a;
  if (isError(b)) return b;
  if (a[0].length !== b.length) return VALUE('The columns of the first matrix must match the rows of the second.');
  if (a.length * b.length * b[0].length > 20_000_000) return new LimitError('Matrix product exceeds the calculation limit.');
  ctx.host.charge?.(a.length * b.length * b[0].length);
  return a.map((row) => b[0].map((_, j) => numResult(row.reduce((t, x, k) => t + x * b[k][j], 0))));
});
/** Gauss-Jordan elimination with partial pivoting. Returns the determinant and turns `right` into the solution. */
function eliminate(a: number[][], right: number[][]): number {
  let det = 1;
  for (let i = 0; i < a.length; i++) {
    let p = i;
    for (let r = i + 1; r < a.length; r++) if (Math.abs(a[r][i]) > Math.abs(a[p][i])) p = r;
    if (!a[p][i]) return 0;
    if (p !== i) {
      [a[i], a[p]] = [a[p], a[i]];
      [right[i], right[p]] = [right[p], right[i]];
      det = -det;
    }
    const d = a[i][i];
    det *= d;
    for (const m of [a, right]) m[i] = m[i].map((x) => x / d);
    for (let r = 0; r < a.length; r++) {
      const f = a[r][i];
      if (r === i || !f) continue;
      a[r] = a[r].map((x, j) => x - f * a[i][j]);
      right[r] = right[r].map((x, j) => x - f * right[i][j]);
    }
  }
  return det;
}
const identity = (n: number) => Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_x, j) => (i === j ? 1 : 0)));
def(M, 'MDETERM', 'MDETERM(matrix)', 'Determinant of a square matrix.', 1, 1, 'raw', (args, ctx) => {
  const a = numbers(args[0], ctx, true);
  return isError(a) ? a : numResult(eliminate(a, a.map(() => [])));
});
def(M, 'MINVERSE', 'MINVERSE(matrix)', 'Inverse of a square matrix.', 1, 1, 'raw', (args, ctx) => {
  const a = numbers(args[0], ctx, true);
  if (isError(a)) return a;
  const out = identity(a.length);
  return eliminate(a, out) ? out : NUM('The matrix has no inverse.');
});
def(M, 'MUNIT', 'MUNIT(size)', 'Identity matrix.', 1, 1, 'raw', (args, ctx) => {
  const n = toNumber(toScalar(args[0], ctx));
  if (isError(n)) return n;
  if (n < 1 || n > 1000) return VALUE();
  ctx.host.charge?.(n * n * 2);
  return identity(Math.trunc(n));
});
def(M, 'RANDARRAY', 'RANDARRAY([rows], [columns], [min], [max], [whole_number])', 'Array of random numbers.', 0, 5, 'raw', (args, ctx) => {
  const p = [1, 1, 0, 1, 0].map((d, i) => {
    const v = args[i] === undefined ? null : toScalar(args[i], ctx);
    return v === null ? d : toNumber(v);
  });
  const bad = p.find(isError);
  if (bad) return bad;
  const [rows, cols, lo, hi, whole] = p as number[];
  if (rows < 1 || cols < 1 || lo > hi || (whole && !(Number.isInteger(lo) && Number.isInteger(hi)))) return VALUE();
  if (rows * cols > 1_000_000) return new LimitError('RANDARRAY result too large.');
  ctx.host.charge?.(rows * cols * 4);
  const one = () => (whole ? lo + Math.floor(Math.random() * (hi - lo + 1)) : lo + Math.random() * (hi - lo));
  return Array.from({ length: Math.trunc(rows) }, () => Array.from({ length: Math.trunc(cols) }, one));
}, { volatile: true });

const AGGREGATES = ['', 'AVERAGE', 'COUNT', 'COUNTA', 'MAX', 'MIN', 'PRODUCT', 'STDEV.S', 'STDEV.P', 'SUM', 'VAR.S', 'VAR.P', 'MEDIAN', 'MODE.SNGL', 'LARGE', 'SMALL', 'PERCENTILE.INC', 'QUARTILE.INC', 'PERCENTILE.EXC', 'QUARTILE.EXC'];
def(M, 'AGGREGATE', 'AGGREGATE(function_code, options, range1, ...)', 'Aggregate that can ignore errors and nested subtotals. Hidden rows are always included.', 3, Infinity, 'raw', (args, ctx) => {
  const p = args.slice(0, 2).map((a) => toNumber(toScalar(a, ctx)));
  const bad = p.find(isError);
  if (bad) return bad;
  const [code, options] = (p as number[]).map(Math.trunc);
  const name = AGGREGATES[code];
  if (!name || options < 0 || options > 7) return VALUE('Unknown AGGREGATE function code or option.');
  const errors = [2, 3, 6, 7].includes(options);
  const clean = (v: Value) => (options < 4 ? withoutSubtotals(v, ctx, errors) : toMatrix(v, ctx).map((row) => row.map((x) => (errors && isError(x) ? null : x))));
  if (code >= 14 && args.length !== 4) return VALUE('This AGGREGATE function needs one range and one number.');
  const data = code >= 14 ? [clean(args[2]), args[3]] : args.slice(2).map(clean);
  return (FUNCTIONS.get(name)!.impl as FnImpl)(data, ctx);
});

numeric(M, 'ROMAN', 'ROMAN(value)', 'Number as a classic Roman numeral.', 1, [R], (x) => {
  x = Math.trunc(x);
  if (x < 0 || x > 3999) return VALUE();
  let out = '';
  for (const [v, t] of ROMAN) for (; x >= v; x -= v) out += t;
  return out;
});
const ROMAN: [number, string][] = [[1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'], [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];

const textFn = (cat: string, name: string, syntax: string, desc: string, min: number, max: number, fn: (t: string, rest: Scalar[]) => Scalar) =>
  def(cat, name, `${name}(${syntax})`, desc, min, max, 'scalar', (args: Scalar[]) => {
    const t = toText(args[0]);
    return isError(t) ? t : fn(t, args.slice(1));
  });
textFn(M, 'ARABIC', 'roman_numeral', 'Value of a Roman numeral.', 1, 1, (t) => {
  const s = t.trim().toUpperCase().replace(/^-/, '');
  if (!/^[MDCLXVI]*$/.test(s) || s.length > 255) return VALUE();
  const v = [...s].map((c) => ROMAN.find(([, r]) => r === c)![0]);
  const n = v.reduce((a, x, i) => a + (x < (v[i + 1] ?? 0) ? -x : x), 0);
  return t.trim().startsWith('-') ? -n : n;
});

// ---------------------------------------------------------------- number bases

numeric(M, 'BASE', 'BASE(value, base, [min_length])', 'Number written in another base.', 2, [R, R, 0], (x, b, len) =>
  (x < 0 || x >= 2 ** 53 || b < 2 || b > 36 || len < 0 || len > 255 ? NUM() : Math.trunc(x).toString(Math.trunc(b)).toUpperCase().padStart(Math.trunc(len), '0')));
const parseBase = (t: string, base: number) => {
  const digits = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, base);
  const s = t.trim().toLowerCase();
  return s.length <= 255 && [...s].every((c) => digits.includes(c)) ? (s ? parseInt(s, base) : 0) : null;
};
textFn(M, 'DECIMAL', 'text, base', 'Number read from text in another base.', 2, 2, (t, [b]) => {
  const base = toNumber(b);
  if (isError(base)) return base;
  return base < 2 || base > 36 ? NUM() : parseBase(t, Math.trunc(base)) ?? NUM();
});
const BASES = { BIN: 2, OCT: 8, DEC: 10, HEX: 16 };
type Base = keyof typeof BASES;
for (const from of Object.keys(BASES) as Base[])
  for (const to of Object.keys(BASES) as Base[]) {
    if (from === to) continue;
    // Ten digits. The highest digit carries the sign (two's complement).
    const range = (b: Base) => (b === 'BIN' ? 2 ** 10 : BASES[b] ** 10);
    textFn(E, `${from}2${to}`, to === 'DEC' ? 'number' : 'number, [places]', `Converts from base ${BASES[from]} to base ${BASES[to]}.`, 1, to === 'DEC' ? 1 : 2, (t, [p]) => {
      let n: number;
      if (from === 'DEC') {
        const d = toNumber(t);
        if (isError(d)) return d;
        n = Math.trunc(d);
      } else {
        const d = t.length > 10 ? null : parseBase(t, BASES[from]);
        if (d === null) return NUM();
        n = d >= range(from) / 2 ? d - range(from) : d;
      }
      if (to === 'DEC') return n;
      if (n < -range(to) / 2 || n >= range(to) / 2) return NUM();
      const s = (n < 0 ? n + range(to) : n).toString(BASES[to]).toUpperCase();
      if (n < 0 || p === undefined || p === null) return s;
      const places = toNumber(p);
      if (isError(places)) return places;
      return places < s.length || places > 10 ? NUM() : s.padStart(Math.trunc(places), '0');
    });
  }
const bits = (name: string, desc: string, fn: (a: bigint, b: bigint) => bigint) =>
  numeric(E, name, `${name}(value1, value2)`, desc, 2, [R, R], (a, b) => {
    const ok = (x: number) => Number.isInteger(x) && x >= 0 && x < 2 ** 48;
    return ok(a) && ok(b) ? Number(fn(BigInt(a), BigInt(b))) : NUM();
  });
bits('BITAND', 'Bitwise AND.', (a, b) => a & b);
bits('BITOR', 'Bitwise OR.', (a, b) => a | b);
bits('BITXOR', 'Bitwise exclusive OR.', (a, b) => a ^ b);
const shift = (x: number, by: number) => {
  if (!Number.isInteger(x) || x < 0 || x >= 2 ** 48 || Math.abs(by) > 53) return NUM();
  const r = Math.floor(x * 2 ** Math.trunc(by));
  return r >= 2 ** 48 ? NUM() : r;
};
numeric(E, 'BITLSHIFT', 'BITLSHIFT(value, shift)', 'Shifts bits to the left.', 2, [R, R], shift);
numeric(E, 'BITRSHIFT', 'BITRSHIFT(value, shift)', 'Shifts bits to the right.', 2, [R, R], (x, by) => shift(x, -by));
numeric(E, 'DELTA', 'DELTA(value1, [value2])', '1 if two numbers are equal.', 1, [R, 0], (a, b) => (a === b ? 1 : 0));
numeric(E, 'GESTEP', 'GESTEP(value, [step])', '1 if a number reaches a threshold.', 1, [R, 0], (a, b) => (a >= b ? 1 : 0));

// ---------------------------------------------------------------- text

numeric(T, 'FIXED', 'FIXED(value, [places], [no_commas])', 'Number as text with a fixed number of decimals.', 1, [R, 2, 0], (x, d, plain) => {
  d = Math.trunc(d);
  if (d > 127) return VALUE();
  const places = Math.min(Math.max(d, 0), 30);
  return formatValue(roundHalfAway(x, d), (plain ? '0' : '#,##0') + (places ? '.' + '0'.repeat(places) : '')).text;
});
numeric(T, 'DOLLAR', 'DOLLAR(value, [places])', 'Number as US currency text.', 1, [R, 2], (x, d) => {
  d = Math.trunc(d);
  if (d > 127) return VALUE();
  const f = '$#,##0' + (d > 0 ? '.' + '0'.repeat(Math.min(d, 30)) : '');
  return formatValue(roundHalfAway(x, d), `${f};(${f})`).text;
});
textFn(T, 'NUMBERVALUE', 'text, [decimal_separator], [group_separator]', 'Number from text written with the given separators.', 1, 3, (t, rest) => {
  const seps = ['.', ','].map((d, i) => (rest[i] === undefined || rest[i] === null ? d : toText(rest[i])));
  const bad = seps.find(isError);
  if (bad) return bad;
  const [decimal, group] = (seps as string[]).map((x) => x[0]);
  if (!decimal || decimal === group) return VALUE();
  const s = t.replace(/\s/g, '');
  const at = s.indexOf(decimal);
  if (group && at >= 0 && s.includes(group, at)) return VALUE();
  const [, body, percent] = /^(.*?)(%*)$/.exec((group ? s.split(group).join('') : s).replace(decimal, '.'))!;
  if (!body) return percent ? VALUE() : 0;
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(body) ? Number(body) / 100 ** percent.length : VALUE();
});
textFn(T, 'ENCODEURL', 'text', 'Text encoded for use in a URL.', 1, 1, (t) => {
  try {
    return encodeURIComponent(t).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  } catch {
    return VALUE('The text is not valid Unicode.');
  }
});
textFn(T, 'HYPERLINK', 'url, [label]', 'Shows the label. The link itself is not active.', 1, 2, (t, [label]) => (label === undefined ? t : label));
def(T, 'TEXTSPLIT', 'TEXTSPLIT(text, column_delimiter, [row_delimiter], [ignore_empty], [match_mode], [pad_with])', 'Splits text into columns and rows.', 2, 6, 'raw', (args, ctx) => {
  const t = toText(toScalar(args[0], ctx));
  if (isError(t)) return t;
  const flags = [3, 4].map((i) => (args[i] === undefined ? 0 : toNumber(toScalar(args[i], ctx))));
  const bad = flags.find(isError);
  if (bad) return bad;
  const split = (s: string, by: Value | undefined): string[] | Scalar => {
    if (by === undefined || by === null) return [s];
    const ds = flatten([by], ctx).map(toText);
    const e = ds.find(isError);
    if (e) return e;
    if (ds.includes('')) return VALUE('A delimiter cannot be empty.');
    // Longer delimiters first, so that one containing another wins.
    const re = (ds as string[]).sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const parts = s.split(new RegExp(re, flags[1] ? 'gi' : 'g'));
    return flags[0] ? parts.filter((x) => x !== '') : parts;
  };
  const rows = split(t, args[2]);
  if (!Array.isArray(rows)) return rows;
  const out: Matrix = [];
  for (const row of rows) {
    const cols = split(row, args[1]);
    if (!Array.isArray(cols)) return cols;
    out.push(cols);
  }
  const width = out.reduce((a, r) => Math.max(a, r.length), 0);
  if (!width) return err('#CALC!', 'The result is an empty array.');
  const pad = args[5] === undefined ? err('#N/A', 'This row has fewer columns.') : toScalar(args[5], ctx);
  return out.map((row) => [...row, ...Array(width - row.length).fill(pad)]);
});

// ---------------------------------------------------------------- dates

const dayOf = (s: number) => Math.floor(s);
numeric(D, 'DAYS360', 'DAYS360(start_date, end_date, [european])', 'Days between dates in a year of twelve 30-day months.', 2, [R, R, 0], (s, e, eu) => {
  if (s < 0 || e < 0) return NUM();
  const a = serialToParts(s), b = serialToParts(e);
  let d1 = a.d, d2 = b.d, m2 = b.m;
  const lastOfFebruary = a.m === 2 && serialToParts(dayOf(s) + 1).m === 3;
  if (d1 === 31 || (!eu && lastOfFebruary)) d1 = 30;
  if (d2 === 31) {
    if (eu || d1 === 30) d2 = 30;
    else {
      d2 = 1;
      m2++;
    }
  }
  return (b.y - a.y) * 360 + (m2 - a.m) * 30 + d2 - d1;
});
numeric(D, 'ISOWEEKNUM', 'ISOWEEKNUM(date)', 'ISO 8601 week number.', 1, [R], (s) => {
  if (s < 0) return NUM();
  // The week belongs to the year of its Thursday.
  const thursday = dayOf(s) + 4 - (serialToParts(s).dow || 7);
  const y = serialToParts(thursday).y;
  return 1 + Math.floor((thursday - (Date.UTC(y, 0, 1) - Date.UTC(1899, 11, 30)) / 86_400_000) / 7);
});

/** Which weekdays are free, from Sunday, or an error. */
function weekend(v: Value | undefined, ctx: FnCtx): boolean[] | Scalar {
  const x = v === undefined ? null : toScalar(v, ctx);
  if (isError(x)) return x;
  if (typeof x === 'string') {
    if (!/^[01]{7}$/.test(x)) return VALUE('A weekend is a number or seven digits of 0 and 1.');
    return [6, 0, 1, 2, 3, 4, 5].map((i) => x[i] === '1');
  }
  const code = x === null ? 1 : Number(x);
  const days = Array(7).fill(false);
  if (code >= 1 && code <= 7) days[(code + 5) % 7] = days[(code + 6) % 7] = true;
  else if (code >= 11 && code <= 17) days[code - 11] = true;
  else return NUM('Unknown weekend code.');
  return days;
}
function holidays(v: Value | undefined, ctx: FnCtx): Set<number> | Scalar {
  const all = v === undefined ? [] : flatten([v], ctx).filter((x) => x !== null).map(toNumber);
  return all.find(isError) ?? new Set((all as number[]).map(dayOf));
}
const intl = (name: string, syntax: string, desc: string, fn: (a: number, b: number, free: (d: number) => boolean, week: boolean[]) => Scalar, hint?: 'date') =>
  def(D, name, `${name}(${syntax}, [weekend], [holidays])`, desc, 2, 4, 'raw', (args, ctx) => {
    const a = toNumber(toScalar(args[0], ctx)), b = toNumber(toScalar(args[1], ctx));
    if (isError(a)) return a;
    if (isError(b)) return b;
    const week = weekend(args[2], ctx);
    if (!Array.isArray(week)) return week;
    const off = holidays(args[3], ctx);
    if (!(off instanceof Set)) return off;
    return fn(a, b, (d) => week[serialToParts(d).dow] || off.has(d), week);
  }, hint ? { hint } : {});
intl('NETWORKDAYS.INTL', 'start_date, end_date', 'Working days between two dates with a chosen weekend.', (a, b, free) => {
  const sign = a > b ? -1 : 1;
  const [lo, hi] = [dayOf(Math.min(a, b)), dayOf(Math.max(a, b))];
  if (lo < 0 || hi - lo > 200_000) return NUM();
  let n = 0;
  for (let d = lo; d <= hi; d++) if (!free(d)) n++;
  return n * sign;
});
intl('WORKDAY.INTL', 'start_date, num_days', 'Date a number of working days away with a chosen weekend.', (a, n, free, week) => {
  let left = Math.trunc(n), d = dayOf(a);
  if (week.every(Boolean)) return VALUE('Every weekday is free.');
  if (d < 0 || Math.abs(left) > 100_000) return NUM();
  const step = Math.sign(left);
  while (left && d >= 0) {
    d += step;
    if (!free(d)) left -= step;
  }
  return d < 0 ? NUM() : d;
}, 'date');

// ---------------------------------------------------------------- financial

/** Balance after `n` periods, for a loan of `pv` repaid with `pay`. */
const balance = (r: number, n: number, pay: number, pv: number, type: number) => pv * (1 + r) ** n + (pay * (1 + r * type) * ((1 + r) ** n - 1)) / r;
for (const interest of [true, false]) {
  const name = interest ? 'CUMIPMT' : 'CUMPRINC';
  numeric(F, name, `${name}(rate, number_of_periods, present_value, first_period, last_period, end_or_beginning)`,
    `${interest ? 'Interest' : 'Principal'} paid between two periods of a loan.`, 6, [R, R, R, R, R, R], (r, n, pv, first, last, type) => {
      first = Math.ceil(first);
      last = Math.trunc(last);
      if (r <= 0 || n <= 0 || pv <= 0 || first < 1 || last < first || last > n || ![0, 1].includes(type)) return NUM();
      const pay = (-pv * r * (1 + r) ** n) / ((1 + r * type) * ((1 + r) ** n - 1));
      // Payments at the beginning of a period reduce the balance before interest is added.
      const before = (k: number) => (k === 0 ? pv : type ? balance(r, k - 1, pay, pv, 1) + pay : balance(r, k, pay, pv, 0));
      const principal = before(last) - before(first - 1);
      return interest ? pay * (last - first + 1) - principal : principal;
    }, { hint: 'currency' });
}
numeric(F, 'DB', 'DB(cost, salvage, life, period, [months])', 'Fixed-declining balance depreciation.', 4, [R, R, R, R, 12], (cost, salvage, life, period, months) => {
  period = Math.trunc(period);
  months = Math.trunc(months);
  if (cost < 0 || salvage < 0 || life <= 0 || life > 10_000 || period < 1 || months < 1 || months > 12 || period > life + (months < 12 ? 1 : 0)) return NUM();
  if (cost === 0) return 0;
  const rate = roundDecimal(1 - (salvage / cost) ** (1 / life), 3, Math.round);
  let total = 0, d = 0;
  for (let i = 1; i <= period; i++) {
    d = i === 1 ? (cost * rate * months) / 12 : i > life ? ((cost - total) * rate * (12 - months)) / 12 : (cost - total) * rate;
    total += d;
  }
  return d;
}, { hint: 'currency' });
def(F, 'MIRR', 'MIRR(cashflow_amounts, finance_rate, reinvest_rate)', 'Modified internal rate of return.', 3, 3, 'raw', (args, ctx) => {
  const ns = collectNumbers([args[0]], ctx);
  if (isError(ns)) return ns;
  const fr = toNumber(toScalar(args[1], ctx)), rr = toNumber(toScalar(args[2], ctx));
  if (isError(fr)) return fr;
  if (isError(rr)) return rr;
  const n = ns.length;
  const present = (rate: number, sign: number) => ns.reduce((t, x, i) => t + (x * sign > 0 ? x / (1 + rate) ** i : 0), 0);
  const paid = present(fr, -1), earned = present(rr, 1) * (1 + rr) ** (n - 1);
  return !paid || !earned ? DIV0() : numResult((earned / -paid) ** (1 / (n - 1)) - 1);
}, { hint: 'percent' });
numeric(F, 'RRI', 'RRI(number_of_periods, present_value, future_value)', 'Growth rate that turns one value into another.', 3, [R, R, R], (n, pv, fv) =>
  (n <= 0 || pv === 0 || fv / pv < 0 ? NUM() : (fv / pv) ** (1 / n) - 1), { hint: 'percent' });
numeric(F, 'PDURATION', 'PDURATION(rate, present_value, future_value)', 'Periods an investment needs to reach a value.', 3, [R, R, R], (r, pv, fv) =>
  (r <= 0 || pv <= 0 || fv <= 0 ? NUM() : Math.log(fv / pv) / Math.log1p(r)));
numeric(F, 'ISPMT', 'ISPMT(rate, period, number_of_periods, present_value)', 'Interest of a loan with equal principal payments.', 4, [R, R, R, R], (r, per, n, pv) => (n === 0 ? DIV0() : pv * r * (per / n - 1)), { hint: 'currency' });
for (const toDecimal of [true, false]) {
  const name = toDecimal ? 'DOLLARDE' : 'DOLLARFR';
  numeric(F, name, `${name}(price, denominator)`, toDecimal ? 'Price with a fractional part as a decimal number.' : 'Decimal price with a fractional part.', 2, [R, R], (x, d) => {
    d = Math.trunc(d);
    if (d < 0) return NUM();
    if (d === 0) return DIV0();
    const whole = Math.trunc(x), scale = 10 ** Math.ceil(Math.log10(d));
    return toDecimal ? whole + ((x - whole) * scale) / d : whole + ((x - whole) * d) / scale;
  });
}

// ---------------------------------------------------------------- info

def(I, 'ISREF', 'ISREF(value)', 'TRUE if the argument is a reference.', 1, 1, 'raw', (args) => args[0] instanceof RefValue);
def(I, 'SHEET', 'SHEET([reference])', 'Number of a sheet.', 0, 1, 'raw', (args, ctx) => {
  const a = args[0];
  if (typeof a === 'string') {
    const id = ctx.host.sheetIdByName(a);
    return id ? ctx.host.sheetIds().indexOf(id) + 1 : err('#N/A', 'No sheet has this name.');
  }
  if (a !== undefined && !(a instanceof RefValue)) return isError(a) ? a : VALUE();
  return ctx.host.sheetIds().indexOf(a ? a.sheetId : ctx.sheetId) + 1;
}, { volatile: true });
def(I, 'SHEETS', 'SHEETS()', 'Number of sheets in the workbook.', 0, 0, 'raw', (_a, ctx) => ctx.host.sheetIds().length, { volatile: true });
