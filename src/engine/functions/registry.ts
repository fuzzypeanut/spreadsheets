// Function registry and shared coercion helpers.
import { err, FormulaError, isError, LimitError, RefValue, type ErrorCode, type Matrix, type Scalar, type Value } from '../types';
import { numberToText, textToNumber } from '../format';
import { compareRounded, round15, type Order, type SheetRanges, type Totals } from '../ranges';

export interface EvalHost {
  getCellValue(sheetId: string, row: number, col: number): Scalar;
  getCellFormula(sheetId: string, row: number, col: number): string | undefined;
  sheetIdByName(name: string): string | undefined;
  sheetNameById(id: string): string | undefined;
  sheetIds(): string[];
  usedBounds(sheetId: string): { rows: number; cols: number };
  resolveName(name: string, sheetId: string): Value | undefined;
  now(): Date;
  /** The cells filled by the formula in a cell, if it has one. */
  spillArea?(sheetId: string, row: number, col: number): RefValue | undefined;
  /** Optional fast bulk read of a rectangle. */
  readRect?(sheetId: string, r1: number, c1: number, r2: number, c2: number, whole?: RefValue): Matrix;
  /** Notes a range that is larger than those in the formula, so that its other cells count as well. */
  readsBeyond?(ref: RefValue): void;
  /** Notes that the result of the formula depends on where the used cells of a sheet end. */
  readsEnd?(ref: RefValue, down: boolean, right: boolean): void;
  /** Notes a range that was read through lists, so that cells without a result count. */
  noteRead?(ref: RefValue): void;
  /** Lists that formulas share: the values of columns, running totals, sorted numbers and the rows of each value. */
  lists?(sheetId: string): SheetRanges;
  /** Whether enough formulas read ranges with the same start to sort or index them. */
  shares?(ref: RefValue): boolean;
  hasSubtotals?(ref: RefValue): boolean;
  /** Count what a formula reads. They throw when the workbook is too expensive. */
  charge?(cells: number): void;
  chargeRange?(ref: RefValue, weight?: number, shared?: boolean): void;
}

export interface FnCtx {
  host: EvalHost;
  sheetId: string;
  row: number;
  col: number;
  /** Where lookups found their results, for the number format of the formula. */
  found?: Found;
}
export interface Found {
  /** The cell of the last VLOOKUP or HLOOKUP, which return a value. */
  cell?: RefValue;
  cells: Map<unknown, RefValue>;
  /** The arguments of IF that were calculated. */
  taken?: Set<unknown>;
}

export type FnImpl = (args: Value[], ctx: FnCtx) => Value;
export type LazyImpl = (args: (() => Value)[], ctx: FnCtx) => Value;

export type FormatHint = 'date' | 'datetime' | 'time' | 'currency' | 'percent';

export interface FnDef {
  name: string;
  min: number;
  max: number; // Infinity for variadic
  /** 'scalar' functions are lifted element-wise over arrays automatically. */
  kind: 'scalar' | 'raw' | 'lazy';
  impl: FnImpl | LazyImpl;
  volatile?: boolean;
  hint?: FormatHint;
  category: string;
  syntax: string;
  description: string;
}

export const FUNCTIONS = new Map<string, FnDef>();

export function def(
  category: string,
  name: string,
  syntax: string,
  description: string,
  min: number,
  max: number,
  kind: FnDef['kind'],
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  impl: (args: any[], ctx: FnCtx) => Value,
  extra: Partial<Pick<FnDef, 'volatile' | 'hint'>> = {},
): void {
  FUNCTIONS.set(name, { name, min, max, kind, impl, category, syntax, description, ...extra });
}

/** Alias another function under a new name. */
export function alias(name: string, target: string): void {
  const d = FUNCTIONS.get(target);
  if (d) FUNCTIONS.set(name, { ...d, name, syntax: d.syntax.replace(target, name) });
}

// ---------------------------------------------------------------- coercion

export const VALUE_ERR = (m?: string) => err('#VALUE!', m);

/** Materialize a value as a 2D matrix. Full-column/row references are clamped to the used area. */
export function toMatrix(v: Value, ctx: FnCtx): Matrix {
  if (v instanceof RefValue) return refToMatrix(v, ctx);
  if (Array.isArray(v)) {
    ctx.host.charge?.(v.length * (v[0]?.length ?? 0));
    return v;
  }
  return [[v]];
}

/** Only very large (whole column/row) references end at the used cells, so explicit ranges keep their shape. */
const wholeDown = (ref: RefValue) => ref.r2 - ref.r1 > 100_000;
const wholeRight = (ref: RefValue) => ref.c2 - ref.c1 > 1_000;
const isWhole = (ref: RefValue) => wholeDown(ref) || wholeRight(ref);

/** Tells the engine that the result depends on where the used cells of a sheet end. */
export function dependsOnEnd(ref: RefValue, ctx: FnCtx) {
  if (isWhole(ref)) ctx.host.readsEnd?.(ref, wholeDown(ref), wholeRight(ref));
}

/** `end` is false when more blank cells at the end would not change the result, or the caller finds that out. */
export function clampRef(ref: RefValue, ctx: FnCtx, end = true): RefValue {
  if (!isWhole(ref)) return ref;
  if (end) dependsOnEnd(ref, ctx);
  const b = ctx.host.usedBounds(ref.sheetId);
  const r2 = Math.min(ref.r2, Math.max(b.rows - 1, ref.r1));
  const c2 = Math.min(ref.c2, Math.max(b.cols - 1, ref.c1));
  return new RefValue(ref.sheetId, ref.r1, ref.c1, wholeDown(ref) ? r2 : ref.r2, wholeRight(ref) ? c2 : ref.c2);
}

export function refToMatrix(ref: RefValue, ctx: FnCtx): Matrix {
  const r = clampRef(ref, ctx);
  if (ctx.host.readRect) return ctx.host.readRect(r.sheetId, r.r1, r.c1, r.r2, r.c2, r === ref ? undefined : ref);
  const out: Matrix = [];
  for (let i = r.r1; i <= r.r2; i++) {
    const row: Scalar[] = new Array(r.c2 - r.c1 + 1);
    for (let j = r.c1; j <= r.c2; j++) row[j - r.c1] = ctx.host.getCellValue(r.sheetId, i, j);
    out.push(row);
  }
  return out;
}

/** Reduce a value to a single scalar (implicit intersection for ranges). */
export function toScalar(v: Value, ctx: FnCtx): Scalar {
  if (v instanceof RefValue) {
    if (v.isSingle) return ctx.host.getCellValue(v.sheetId, v.r1, v.c1);
    if (v.sheetId === ctx.sheetId) {
      if (v.c1 === v.c2 && ctx.row >= v.r1 && ctx.row <= v.r2) return ctx.host.getCellValue(v.sheetId, ctx.row, v.c1);
      if (v.r1 === v.r2 && ctx.col >= v.c1 && ctx.col <= v.c2) return ctx.host.getCellValue(v.sheetId, v.r1, ctx.col);
    }
    return VALUE_ERR('A range was used where a single value is expected.');
  }
  if (Array.isArray(v)) return v[0]?.[0] ?? null;
  return v;
}

export function toNumber(s: Scalar): number | FormulaError {
  if (typeof s === 'number') return s;
  if (s === null) return 0;
  if (typeof s === 'boolean') return s ? 1 : 0;
  if (isError(s)) return s;
  const t = s.trim();
  if (t === '') return VALUE_ERR(`Expected a number but found text "${s}".`);
  const n = textToNumber(t);
  if (n === null) return VALUE_ERR(`Expected a number but found text "${s}".`);
  return n;
}

export function toText(s: Scalar): string | FormulaError {
  if (s === null) return '';
  if (typeof s === 'string') return s;
  if (typeof s === 'number') return numberToText(s);
  if (typeof s === 'boolean') return s ? 'TRUE' : 'FALSE';
  return s;
}

export function toBool(s: Scalar): boolean | FormulaError {
  if (typeof s === 'boolean') return s;
  if (s === null) return false;
  if (typeof s === 'number') return s !== 0;
  if (isError(s)) return s;
  const up = s.trim().toUpperCase();
  if (up === 'TRUE') return true;
  if (up === 'FALSE') return false;
  return VALUE_ERR(`Expected TRUE/FALSE but found text "${s}".`);
}

export function toInt(s: Scalar): number | FormulaError {
  const n = toNumber(s);
  return typeof n === 'number' ? Math.trunc(n) : n;
}

/** Numbers for aggregate functions: ranges contribute only numbers; direct args are coerced. */
export function collectNumbers(args: Value[], ctx: FnCtx, opts: { countBoolsInRanges?: boolean; textAsZero?: boolean } = {}): number[] | FormulaError {
  const out: number[] = [];
  for (const a of args) {
    if (a instanceof RefValue && ctx.host.lists) {
      const lists = ctx.host.lists(a.sheetId);
      ctx.host.chargeRange!(a);
      const { r2, c2 } = lists.used(a);
      const columns = r2 < a.r1 ? [] : lists.columnsOf(a.r1, r2, a.c1, c2);
      ctx.host.noteRead!(a);
      for (let r = a.r1; r <= r2; r++)
        for (let j = 0; j < columns.length; j++) {
          const s = columns[j][r];
          if (typeof s === 'number') out.push(s);
          else if (isError(s)) return s;
          else if (typeof s === 'boolean' && opts.countBoolsInRanges) out.push(s ? 1 : 0);
          else if (typeof s === 'string' && opts.textAsZero) out.push(0);
        }
    } else if (a instanceof RefValue || Array.isArray(a)) {
      const m = toMatrix(a, ctx);
      for (const row of m)
        for (const s of row) {
          if (typeof s === 'number') out.push(s);
          else if (isError(s)) return s;
          else if (typeof s === 'boolean' && opts.countBoolsInRanges) out.push(s ? 1 : 0);
          else if (typeof s === 'string' && opts.textAsZero) out.push(0);
        }
    } else {
      if (a === null) continue;
      const n = toNumber(a);
      if (isError(n)) return n;
      out.push(n);
    }
  }
  return out;
}

/** Work for each cell when a list is sorted or indexed, compared with reading the cell. */
export const LIST_WORK = 8;
/** The same for sorting rows, and for a look at a cell with a pattern or as a key of a set. */
export const SORT_WORK = 20;
export const SEARCH_WORK = 4;

/** Totals of a range, when the engine keeps them. */
export function totalsOf(v: Value, ctx: FnCtx): Totals | undefined {
  if (!(v instanceof RefValue) || !ctx.host.shares?.(v)) return undefined;
  const lists = ctx.host.lists!(v.sheetId);
  ctx.host.chargeRange!(v, 1, true);
  const totals = lists.total(v);
  ctx.host.noteRead!(v);
  return totals;
}

/** The numbers of a range in ascending order, or its first error. */
export function ordered(v: Value, ctx: FnCtx): Order | FormulaError {
  if (v instanceof RefValue) {
    ctx.host.chargeRange?.(v, LIST_WORK, true);
    if (ctx.host.shares?.(v)) {
      const order = ctx.host.lists!(v.sheetId).order(v);
      ctx.host.noteRead!(v);
      return order;
    }
  }
  const ns = collectNumbers([v], ctx);
  if (isError(ns)) return ns;
  let sorted: number[] | undefined;
  return {
    size: ns.length,
    at: (i) => (sorted ??= [...ns].sort((a, b) => a - b))[i],
    while: (test) => ns.reduce((n, x) => (test(x) ? n + 1 : n), 0),
  };
}

/** Flatten values row-major. */
export function flatten(args: Value[], ctx: FnCtx): Scalar[] {
  const out: Scalar[] = [];
  for (const a of args) {
    if (a instanceof RefValue || Array.isArray(a)) for (const row of toMatrix(a, ctx)) for (const s of row) out.push(s);
    else out.push(a);
  }
  ctx.host.charge?.(out.length * SEARCH_WORK);
  return out;
}

export function num(v: Value, ctx: FnCtx): number | FormulaError {
  return toNumber(toScalar(v, ctx));
}
export function text(v: Value, ctx: FnCtx): string | FormulaError {
  return toText(toScalar(v, ctx));
}
export function bool(v: Value, ctx: FnCtx): boolean | FormulaError {
  return toBool(toScalar(v, ctx));
}

/** Return a number result, converting NaN/Infinity to #NUM!. */
export function numResult(n: number): Scalar {
  return Number.isFinite(n) ? n : err('#NUM!', 'The result is not a finite number.');
}

function nums(a: Scalar[], defaults: (number | undefined)[]): number[] | Scalar {
  const out: number[] = [];
  for (let i = 0; i < defaults.length; i++) {
    const v = a[i];
    if (v === undefined || (v === null && defaults[i] !== undefined)) {
      out.push(defaults[i] ?? 0);
      continue;
    }
    const n = toNumber(v);
    if (isError(n)) return n;
    out.push(n);
  }
  return out;
}

/** Scalar function with numeric args; `defaults[i] === undefined` means required. */
export function numeric(cat: string, name: string, syntax: string, desc: string, min: number, defaults: (number | undefined)[], fn: (...a: number[]) => Scalar, extra: Partial<Pick<FnDef, 'volatile' | 'hint'>> = {}) {
  def(cat, name, syntax, desc, min, defaults.length, 'scalar', (args) => {
    const ns = nums(args as Scalar[], defaults);
    if (!Array.isArray(ns)) return ns;
    const r = fn(...ns);
    return typeof r === 'number' ? numResult(r) : r;
  }, extra);
}

/** Cells of a reference without subtotals of their own, which would count twice. */
export function withoutSubtotals(v: Value, ctx: FnCtx, dropErrors = false): Value {
  const nested = v instanceof RefValue;
  if (nested && !dropErrors && ctx.host.hasSubtotals && !ctx.host.hasSubtotals(v)) return v;
  return toMatrix(v, ctx).map((row, i) => row.map((x, j) => {
    if (x === null || (dropErrors && isError(x))) return null;
    const f = nested ? ctx.host.getCellFormula(v.sheetId, v.r1 + i, v.c1 + j) : undefined;
    return f !== undefined && /\b(SUBTOTAL|AGGREGATE)\s*\(/i.test(f) ? null : x;
  }));
}
// ---------------------------------------------------------------- comparison

/** Type rank for ordering: numbers < text < booleans. */
function rank(s: Scalar): number {
  if (typeof s === 'number') return 0;
  if (typeof s === 'string') return 1;
  if (typeof s === 'boolean') return 2;
  return 3;
}

/** Compare two scalars like spreadsheet comparison operators. Returns -1/0/1. */
export function compareScalars(a: Scalar, b: Scalar): number {
  if (a === null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b === null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (typeof a === 'number' && typeof b === 'number') {
    const d = compareRounded(a, b);
    return d < 0 ? -1 : d > 0 ? 1 : 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (typeof a === 'boolean' && typeof b === 'boolean') return a === b ? 0 : a ? 1 : -1;
  return 0;
}

export function wildcardToRegExp(pattern: string, full = true): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '~' && i + 1 < pattern.length && '*?~'.includes(pattern[i + 1])) {
      re += '\\' + pattern[++i];
    } else if (ch === '*') re += '[\\s\\S]*';
    else if (ch === '?') re += '[\\s\\S]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(full ? `^${re}$` : re, 'i');
}

export const hasWild = (s: string) => /[*?~]/.test(s);

/**
 * Values that a cell can have when it meets a criterion for equality, or null for other criteria.
 * More cells can match these than makeCriteria accepts, but not fewer.
 */
export function criterionValues(crit: Scalar): { value: Scalar; asText: boolean }[] | null {
  const number = (n: number) => [{ value: n, asText: false }, { value: n, asText: true }];
  const only = (value: Scalar) => [{ value, asText: false }];
  if (typeof crit === 'number') return number(crit);
  if (typeof crit !== 'string') return crit === null ? null : only(crit);
  const operand = crit.startsWith('=') ? crit.slice(1) : crit;
  if (operand === '' || /^(<=|>=|<>|<|>)/.test(crit)) return null;
  const n = textToNumber(operand);
  if (n !== null) return number(n);
  const up = operand.toUpperCase();
  if (up === 'TRUE' || up === 'FALSE') return only(up === 'TRUE');
  if (up.startsWith('#')) return only(new FormulaError(up as ErrorCode));
  return hasWild(operand) ? null : only(operand);
}

/** Build a predicate for COUNTIF/SUMIF-style criteria. */
export function makeCriteria(crit: Scalar): (v: Scalar) => boolean {
  if (typeof crit === 'number') {
    return (v) => (typeof v === 'number' ? compareRounded(v, crit) === 0 : typeof v === 'string' && textToNumber(v) === crit);
  }
  if (typeof crit === 'boolean') return (v) => v === crit;
  if (crit === null) return (v) => v === null || v === '';
  if (isError(crit)) return (v) => isError(v) && v.code === crit.code;
  const m = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(crit)!;
  const op = m[1] ?? '';
  const operand = m[2];
  if (operand === '' && op === '') return (v) => v === null || v === '';
  if (operand === '' && op === '=') return (v) => v === null || v === '';
  if (operand === '' && op === '<>') return (v) => v !== null && v !== '';
  const up = operand.toUpperCase();
  const numOperand = textToNumber(operand);
  if (numOperand !== null) {
    const n = numOperand;
    return (v) => {
      let x: number | null = null;
      if (typeof v === 'number') x = v;
      else if (typeof v === 'string' && (op === '' || op === '=' || op === '<>')) x = textToNumber(v);
      if (x === null) return op === '<>';
      const c = compareRounded(x, n);
      switch (op) {
        case '': case '=': return c === 0;
        case '<>': return c !== 0;
        case '<': return c < 0;
        case '<=': return c <= 0;
        case '>': return c > 0;
        case '>=': return c >= 0;
      }
      return false;
    };
  }
  if (up === 'TRUE' || up === 'FALSE') {
    const b = up === 'TRUE';
    return (v) => (op === '<>' ? v !== b : v === b);
  }
  const errCode = up.startsWith('#') ? up : null;
  if (errCode && (op === '' || op === '=')) return (v) => isError(v) && v.code === errCode;
  if (op === '' || op === '=' || op === '<>') {
    const re = hasWild(operand) ? wildcardToRegExp(operand) : null;
    const low = operand.toLowerCase();
    const ascii = /^[\x00-\x7f]*$/.test(low);
    const eq = (v: Scalar) => typeof v === 'string' && (re ? re.test(v) : (!ascii || v.length === low.length) && v.toLowerCase() === low);
    return op === '<>' ? (v) => !eq(v) : eq;
  }
  const low = operand.toLowerCase();
  return (v) => {
    if (typeof v !== 'string') return false;
    const x = v.toLowerCase();
    switch (op) {
      case '<': return x < low;
      case '<=': return x <= low;
      case '>': return x > low;
      case '>=': return x >= low;
    }
    return false;
  };
}

export function isRangeLike(v: Value): boolean {
  return v instanceof RefValue || Array.isArray(v);
}

export { err, isError, FormulaError, LimitError, RefValue, compareRounded, round15 };
export type { Order };
export type { Matrix, Scalar, Value };
