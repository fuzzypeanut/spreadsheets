// Expression evaluator: turns an AST into a Value.
import type { Node, RefInfo } from './parser';
import { err, FormulaError, isError, LimitError, RefValue, MAX_COLS, MAX_ROWS, type Matrix, type Rect, type Scalar, type Value } from './types';
import { FUNCTIONS, toMatrix, toNumber, toText, compareScalars, round15, type FnCtx, type FnImpl, type LazyImpl, type FormatHint, type Found } from './functions/registry';
import './functions/math';
import './functions/text';
import './functions/lookup';
import './functions/datefin';
import './functions/statistics';
import './functions/extended';
import './functions/arrays';

export interface EvalCtx extends FnCtx {
  /** Shift applied to relative references (used by conditional formatting / validation rules). */
  dr?: number;
  dc?: number;
  /** Names defined by LET and LAMBDA parameters, in upper case. */
  scope?: Map<string, Value>;
  /** LAMBDA calls left for this formula. */
  budget?: { calls: number };
}

/** A LAMBDA that nobody called yet. A cell shows it as an error. */
class Lambda extends FormulaError {
  constructor(readonly params: string[], readonly body: Node, readonly ctx: EvalCtx) {
    super('#CALC!', 'A LAMBDA needs values in parentheses.');
  }
}

export function resolveRef(ref: RefInfo, ctx: EvalCtx): RefValue | FormulaError {
  const sheetId = ref.sheet !== undefined ? ctx.host.sheetIdByName(ref.sheet) : ctx.sheetId;
  if (!sheetId) return err('#REF!', `Unresolved sheet name '${ref.sheet}'.`);
  let { r1, c1, r2, c2 } = ref;
  const dr = ctx.dr ?? 0;
  const dc = ctx.dc ?? 0;
  if (dr && ref.kind !== 'cols') {
    if (!ref.ar1) r1 += dr;
    if (!ref.ar2) r2 += dr;
  }
  if (dc && ref.kind !== 'rows') {
    if (!ref.ac1) c1 += dc;
    if (!ref.ac2) c2 += dc;
  }
  if (r1 < 0 || c1 < 0 || r2 < 0 || c2 < 0 || r1 >= MAX_ROWS || r2 >= MAX_ROWS || c1 >= MAX_COLS || c2 >= MAX_COLS)
    return err('#REF!', 'Reference out of range.');
  return new RefValue(sheetId, Math.min(r1, r2), Math.min(c1, c2), Math.max(r1, r2), Math.max(c1, c2));
}

/** Dereference a value for use as an operand: single cells become scalars, ranges become matrices. */
export function deref(v: Value, ctx: FnCtx): Scalar | Matrix {
  if (v instanceof RefValue) {
    if (v.isSingle) return ctx.host.getCellValue(v.sheetId, v.r1, v.c1);
    return toMatrix(v, ctx);
  }
  return v;
}

function arith(op: string, a: Scalar, b: Scalar): Scalar {
  if (isError(a)) return a;
  if (isError(b)) return b;
  if (op === '&') {
    const x = toText(a), y = toText(b);
    if (isError(x)) return x;
    if (isError(y)) return y;
    return x + y;
  }
  if (op === '=' || op === '<>' || op === '<' || op === '>' || op === '<=' || op === '>=') {
    const c = compareScalars(a, b);
    switch (op) {
      case '=': return c === 0;
      case '<>': return c !== 0;
      case '<': return c < 0;
      case '>': return c > 0;
      case '<=': return c <= 0;
      case '>=': return c >= 0;
    }
  }
  const x = toNumber(a);
  if (isError(x)) return x;
  const y = toNumber(b);
  if (isError(y)) return y;
  let r: number;
  switch (op) {
    case '+': r = x + y; break;
    case '-': r = x - y; break;
    case '*': r = x * y; break;
    case '/':
      if (y === 0) return err('#DIV/0!', 'Function DIVIDE parameter 2 cannot be zero.');
      r = x / y;
      break;
    case '^':
      if (x === 0 && y === 0) return err('#NUM!', '0^0 is undefined.');
      if (x === 0 && y < 0) return err('#DIV/0!', 'Division by zero.');
      r = Math.pow(x, y);
      break;
    default:
      return err('#ERROR!', `Unknown operator ${op}`);
  }
  if (!Number.isFinite(r)) return err('#NUM!', 'The result is not a finite number.');
  // Keep results like 0.1+0.2 tidy without losing real precision.
  return op === '+' || op === '-' ? round15(r) : r;
}

/** Work for each value of an array, each call of a function for one, and each call of a LAMBDA, compared with reading a cell. */
const ARRAY_WORK = 4;
const LIFT_WORK = 8;
const CALL_WORK = 100;

/** Element-wise application with broadcasting of single rows/columns. */
function lift2(a: Scalar | Matrix, b: Scalar | Matrix, ctx: EvalCtx, f: (x: Scalar, y: Scalar) => Scalar): Scalar | Matrix {
  if (!Array.isArray(a) && !Array.isArray(b)) return f(a, b);
  const A = Array.isArray(a) ? a : [[a]];
  const B = Array.isArray(b) ? b : [[b]];
  const h = Math.max(A.length, B.length);
  const w = Math.max(A[0]?.length ?? 0, B[0]?.length ?? 0);
  const pick = (M: Matrix, i: number, j: number): Scalar => {
    const mi = M.length === 1 ? 0 : i;
    const mj = (M[0]?.length ?? 0) === 1 ? 0 : j;
    if (mi >= M.length || mj >= (M[0]?.length ?? 0)) return err('#N/A', 'Array sizes do not match.');
    return M[mi][mj];
  };
  if (h * w > 1_000_000) throw new LimitError('Array result exceeds the calculation limit.');
  ctx.host.charge?.(h * w * ARRAY_WORK);
  const out: Matrix = [];
  for (let i = 0; i < h; i++) {
    const row: Scalar[] = [];
    for (let j = 0; j < w; j++) row.push(f(pick(A, i, j), pick(B, i, j)));
    out.push(row);
  }
  return out;
}

function lift1(a: Scalar | Matrix, ctx: EvalCtx, f: (x: Scalar) => Scalar): Scalar | Matrix {
  if (Array.isArray(a)) ctx.host.charge?.(a.length * (a[0]?.length ?? 0) * ARRAY_WORK);
  return Array.isArray(a) ? a.map((r) => r.map(f)) : f(a);
}

export function evaluate(node: Node, ctx: EvalCtx): Value {
  switch (node.t) {
    case 'num':
      return node.v;
    case 'str':
      return node.v;
    case 'bool':
      return node.v;
    case 'err':
      return err(node.v, node.v === '#REF!' ? 'Reference does not exist.' : undefined);
    case 'missing':
      return null;
    case 'ref':
      return resolveRef(node.ref, ctx);
    case 'name': {
      const local = ctx.scope?.get(node.name.toUpperCase());
      if (local !== undefined) return local;
      const v = ctx.host.resolveName(node.name, ctx.sheetId);
      return v === undefined ? err('#NAME?', `Unknown range name: '${node.name.toUpperCase()}'.`) : v;
    }
    case 'arr':
      return node.rows.map((r) => r.map((n) => evaluate(n, ctx) as Scalar));
    case 'un': {
      const v = deref(evaluate(node.a, ctx), ctx);
      if (node.op === '+') return v;
      return lift1(v, ctx, (x) => {
        if (isError(x)) return x;
        const n = toNumber(x);
        return isError(n) ? n : n === 0 ? 0 : -n;
      });
    }
    case 'pct': {
      const v = deref(evaluate(node.a, ctx), ctx);
      return lift1(v, ctx, (x) => {
        if (isError(x)) return x;
        const n = toNumber(x);
        return isError(n) ? n : n / 100;
      });
    }
    case 'bin': {
      if (node.op === ':') {
        const a = evaluate(node.a, ctx);
        const b = evaluate(node.b, ctx);
        if (isError(a)) return a;
        if (isError(b)) return b;
        if (!(a instanceof RefValue) || !(b instanceof RefValue) || a.sheetId !== b.sheetId)
          return err('#VALUE!', 'Range operator expects references on the same sheet.');
        const all = new RefValue(a.sheetId, Math.min(a.r1, b.r1), Math.min(a.c1, b.c1), Math.max(a.r2, b.r2), Math.max(a.c2, b.c2));
        ctx.host.readsBeyond?.(all);
        return all;
      }
      const a = deref(evaluate(node.a, ctx), ctx);
      const b = deref(evaluate(node.b, ctx), ctx);
      return lift2(a, b, ctx, (x, y) => arith(node.op, x, y));
    }
    case 'at': {
      const v = evaluate(node.a, ctx);
      if (Array.isArray(v)) return v[0]?.[0] ?? null;
      if (!(v instanceof RefValue) || v.isSingle) return v;
      const row = ctx.row + (ctx.dr ?? 0), col = ctx.col + (ctx.dc ?? 0);
      if (v.c1 === v.c2 && row >= v.r1 && row <= v.r2) return new RefValue(v.sheetId, row, v.c1, row, v.c1);
      if (v.r1 === v.r2 && col >= v.c1 && col <= v.c2) return new RefValue(v.sheetId, v.r1, col, v.r1, col);
      return err('#VALUE!', 'The range does not cross the row or column of this cell.');
    }
    case 'spill': {
      const v = evaluate(node.a, ctx);
      if (isError(v)) return v;
      const area = v instanceof RefValue && v.isSingle ? ctx.host.spillArea?.(v.sheetId, v.r1, v.c1) : undefined;
      return area ?? err('#REF!', 'No array spills from this cell.');
    }
    case 'call':
      return call(evaluate(node.fn, ctx), node.args.map((a) => () => evaluate(a, ctx)));
    case 'fn': {
      const local = ctx.scope?.get(node.name);
      if (local instanceof Lambda) return call(local, node.args.map((a) => () => evaluate(a, ctx)));
      const special = SPECIAL[node.name];
      if (special && arity(node.name, node.args.length) === null) return special(node.args, ctx);
      if (!ctx.found || !LOOKUPS.has(node.name)) return callFunction(node.name, node.args, ctx);
      ctx.found.cell = undefined;
      const v = callFunction(node.name, node.args, ctx), cell = v instanceof RefValue ? v : /^[VH]LOOKUP$/.test(node.name) ? ctx.found.cell : undefined;
      if (cell) ctx.found.cells.set(node, cell);
      return v;
    }
  }
}

/** Evaluate a LAMBDA. A missing argument is an empty value. */
function call(f: Value, args: (() => Value)[]): Value {
  if (!(f instanceof Lambda)) return isError(f) ? f : err('#VALUE!', 'A LAMBDA is expected.');
  if (args.length !== f.params.length) return err('#VALUE!', `The LAMBDA expects ${f.params.length} arguments, but got ${args.length}.`);
  const budget = f.ctx.budget!;
  if (--budget.calls < 0) throw new LimitError('The formula exceeds the calculation limit.');
  f.ctx.host.charge?.(CALL_WORK);
  const scope = new Map(f.ctx.scope);
  f.params.forEach((name, i) => scope.set(name, args[i]()));
  return evaluate(f.body, { ...f.ctx, scope });
}

/** Call a LAMBDA whose result fills one cell of an array. */
function callOne(f: Value, args: Value[], ctx: EvalCtx): Scalar {
  const r = deref(call(f, args.map((a) => () => a)), ctx);
  if (!Array.isArray(r)) return r instanceof Lambda ? err('#CALC!', r.message) : r;
  return r.length === 1 && r[0].length === 1 ? r[0][0] : err('#CALC!', 'The LAMBDA must return one value.');
}

const localName = (n: Node) => (n.t === 'name' ? n.name.toUpperCase() : null);
const MAX_CALLS = 1_000_000;
const limited = (ctx: EvalCtx): EvalCtx => (ctx.budget ? ctx : { ...ctx, budget: { calls: MAX_CALLS } });

/** Functions that define names or call a LAMBDA. */
const SPECIAL: Record<string, (args: Node[], ctx: EvalCtx) => Value> = {
  LET(args, ctx) {
    if (args.length % 2 === 0) return err('#N/A', 'LET expects pairs of a name and a value, then a calculation.');
    const inner = { ...limited(ctx), scope: new Map(ctx.scope) };
    for (let i = 0; i < args.length - 1; i += 2) {
      const name = localName(args[i]);
      if (!name) return err('#NAME?', 'LET expects a name.');
      // A LAMBDA keeps the names that were defined before it.
      inner.scope.set(name, evaluate(args[i + 1], { ...inner, scope: new Map(inner.scope) }));
    }
    return evaluate(args[args.length - 1], inner);
  },
  LAMBDA(args, ctx) {
    const params = args.slice(0, -1).map(localName);
    if (params.includes(null) || new Set(params).size !== params.length) return err('#VALUE!', 'LAMBDA parameters must be different names.');
    return new Lambda(params as string[], args[args.length - 1], limited(ctx));
  },
  MAP(args, ctx) {
    ctx = limited(ctx);
    const f = evaluate(args[args.length - 1], ctx);
    const arrays = args.slice(0, -1).map((a) => toMatrix(evaluate(a, ctx), ctx));
    const h = Math.max(...arrays.map((m) => m.length)), w = Math.max(...arrays.map((m) => m[0].length));
    return Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_x, j) =>
      callOne(f, arrays.map((m) => (m[i] && j < m[i].length ? m[i][j] : err('#N/A', 'Array sizes do not match.'))), ctx)));
  },
  REDUCE(args, ctx) {
    ctx = limited(ctx);
    const f = evaluate(args[2], ctx);
    let total = evaluate(args[0], ctx);
    for (const row of toMatrix(evaluate(args[1], ctx), ctx)) for (const x of row) total = call(f, [() => total, () => x]);
    return total;
  },
  SCAN(args, ctx) {
    ctx = limited(ctx);
    const f = evaluate(args[2], ctx);
    let total: Value = evaluate(args[0], ctx);
    return toMatrix(evaluate(args[1], ctx), ctx).map((row) => row.map((x) => (total = callOne(f, [total, x], ctx)) as Scalar));
  },
  BYROW(args, ctx) {
    ctx = limited(ctx);
    const f = evaluate(args[1], ctx);
    return toMatrix(evaluate(args[0], ctx), ctx).map((row) => [callOne(f, [[row]], ctx)]);
  },
  BYCOL(args, ctx) {
    ctx = limited(ctx);
    const f = evaluate(args[1], ctx);
    const m = toMatrix(evaluate(args[0], ctx), ctx);
    return [m[0].map((_, j) => callOne(f, [m.map((row) => [row[j]])], ctx))];
  },
  MAKEARRAY(args, ctx) {
    ctx = limited(ctx);
    const size = [0, 1].map((i) => toNumber(deref(evaluate(args[i], ctx), ctx) as Scalar));
    const bad = size.find(isError);
    if (bad) return bad;
    const [h, w] = (size as number[]).map(Math.trunc);
    if (!(h >= 1 && w >= 1)) return err('#VALUE!', 'The size must be positive.');
    if (h * w > MAX_CALLS) throw new LimitError('Array result exceeds the calculation limit.');
    ctx.host.charge?.(h * w * CALL_WORK);
    const f = evaluate(args[2], ctx);
    return Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_x, j) => callOne(f, [i + 1, j + 1], ctx)));
  },
};

/** An error when a function does not accept this number of arguments. */
function arity(name: string, n: number): FormulaError | null {
  const def = FUNCTIONS.get(name)!;
  if (n >= def.min && n <= def.max) return null;
  const range = def.max === Infinity ? `at least ${def.min}` : def.min === def.max ? `${def.min}` : `between ${def.min} and ${def.max}`;
  return err('#N/A', `Wrong number of arguments to ${name}. Expected ${range} arguments, but got ${n} arguments.`);
}

function callFunction(name: string, argNodes: Node[], ctx: EvalCtx): Value {
  const def = FUNCTIONS.get(name) ?? FUNCTIONS.get(name.replace(/^_XLFN\.|^_XLWS\./, ''));
  if (!def) return err('#NAME?', `Unknown function: '${name}'.`);
  const wrong = arity(def.name, argNodes.length);
  if (wrong) return wrong;
  if (def.kind === 'lazy') {
    const thunks = argNodes.map((a) => () => {
      if (ctx.found && def.name === 'IF') (ctx.found.taken ??= new Set()).add(a);
      return evaluate(a, ctx);
    });
    return (def.impl as LazyImpl)(thunks, ctx);
  }
  const args = argNodes.map((a) => evaluate(a, ctx));
  if (def.kind === 'raw') return (def.impl as FnImpl)(args, ctx);
  // Scalar function: dereference and lift over arrays.
  const ds = args.map((a) => deref(a, ctx));
  if (!ds.some(Array.isArray)) {
    for (const d of ds) if (isError(d as Scalar) && !ERROR_TOLERANT.has(name)) return d as Scalar;
    return (def.impl as FnImpl)(ds as Scalar[], ctx);
  }
  const h = Math.max(...ds.map((d) => (Array.isArray(d) ? d.length : 1)));
  const w = Math.max(...ds.map((d) => (Array.isArray(d) ? d[0]?.length ?? 1 : 1)));
  if (h * w > 1_000_000) throw new LimitError('Array result exceeds the calculation limit.');
  ctx.host.charge?.(h * w * LIFT_WORK);
  const out: Matrix = [];
  for (let i = 0; i < h; i++) {
    const row: Scalar[] = [];
    for (let j = 0; j < w; j++) {
      const sargs = ds.map((d) => {
        if (!Array.isArray(d)) return d;
        const mi = d.length === 1 ? 0 : i;
        const mj = (d[0]?.length ?? 0) === 1 ? 0 : j;
        return d[mi]?.[mj] ?? err('#N/A', 'Array sizes do not match.');
      });
      const e = sargs.find((x) => isError(x));
      row.push(e && !ERROR_TOLERANT.has(name) ? (e as Scalar) : ((def.impl as FnImpl)(sargs, ctx) as Scalar));
    }
    out.push(row);
  }
  return out;
}

/** Scalar functions that inspect errors themselves rather than propagating them. */
const ERROR_TOLERANT = new Set(['T', 'N', 'VALUE']);

/** Collect static references, named ranges and volatility of a formula. */
export interface Deps {
  refs: RefInfo[];
  names: string[];
  volatile: boolean;
  /** Ranges that a function reads in the shape of another one, from their first cell: SUMIF(A1:A9,1,B1) reads B1:B9. */
  shaped: { target: RefInfo | string; like: RefInfo | string }[];
  hint?: FormatHint;
}
/** The arguments of functions that give a range the shape of another one: the range, then the other. */
const SHAPED: Record<string, [number, number]> = { SUMIF: [2, 0], AVERAGEIF: [2, 0], SUMIFS: [0, 1], AVERAGEIFS: [0, 1], MAXIFS: [0, 1], MINIFS: [0, 1] };

export function collectDeps(node: Node): Deps {
  const d: Deps = { refs: [], names: [], volatile: false, shaped: [] };
  // Names bound by LET and LAMBDA are not named ranges.
  let bound = new Set<string>();
  const walk = (n: Node) => {
    switch (n.t) {
      case 'ref': d.refs.push(n.ref); break;
      case 'name': if (!bound.has(n.name.toUpperCase())) d.names.push(n.name); break;
      case 'un': case 'pct': case 'at': case 'spill': walk(n.a); break;
      case 'call': walk(n.fn); n.args.forEach(walk); break;
      case 'bin': walk(n.a); walk(n.b); break;
      case 'fn': {
        const def = FUNCTIONS.get(n.name);
        if (def?.volatile) d.volatile = true;
        const shape = SHAPED[n.name];
        if (shape) {
          const [target, like] = shape.map((i) => {
            const a = n.args[i];
            return a?.t === 'ref' ? a.ref : a?.t === 'name' && !bound.has(a.name.toUpperCase()) ? a.name : undefined;
          });
          if (target && like) d.shaped.push({ target, like });
        }
        const outer = bound;
        if (n.name === 'LET' || n.name === 'LAMBDA') {
          bound = new Set(bound);
          n.args.forEach((a, i) => {
            const name = i < n.args.length - 1 && (n.name === 'LAMBDA' || i % 2 === 0) ? localName(a) : null;
            // A LET value may still use a named range that the name after it hides.
            if (name) {
              if (n.name === 'LET') walk(n.args[i + 1]);
              bound.add(name);
            } else if (n.name === 'LAMBDA' || i === n.args.length - 1) walk(a);
          });
        } else n.args.forEach(walk);
        bound = outer;
        break;
      }
      case 'arr': n.rows.forEach((r) => r.forEach(walk)); break;
    }
  };
  walk(node);
  return d;
}

/** Functions whose result can fill several cells whatever they are given. */
const FILLS = new Set(['SEQUENCE', 'OFFSET', 'INDIRECT', 'SPLIT', 'MODE.MULT', 'FREQUENCY', 'MMULT', 'MINVERSE', 'MUNIT', 'RANDARRAY', 'TEXTSPLIT', 'VSTACK', 'HSTACK',
  'EXPAND', 'CHOOSECOLS', 'CHOOSEROWS', 'LAMBDA', 'MAP', 'REDUCE', 'SCAN', 'BYROW', 'BYCOL', 'MAKEARRAY']);
/** Functions whose result fills several cells only when an argument does. The other functions give one value. */
const FILLS_LIKE_ARGUMENTS = new Set(['IF', 'IFS', 'IFERROR', 'IFNA', 'SWITCH', 'CHOOSE', 'ISBLANK', 'ISNUMBER', 'ISTEXT', 'ISNONTEXT', 'ISLOGICAL', 'ISERROR', 'ISERR',
  'ISNA', 'ISEVEN', 'ISODD', 'ARRAYFORMULA', 'XLOOKUP', 'INDEX', 'ROW', 'COLUMN', 'TRANSPOSE', 'FILTER', 'SORT', 'SORTBY', 'TAKE', 'DROP', 'TOCOL', 'TOROW', 'WRAPROWS',
  'WRAPCOLS', 'UNIQUE']);

/** Functions that give a position, which is 1 or more, and those that never give less than 0. */
const POSITIONS = new Set(['MATCH', 'XMATCH', 'ROW', 'COLUMN', 'ROWS', 'COLUMNS']);
const COUNTS = new Set(['COUNT', 'COUNTA', 'COUNTBLANK', 'COUNTIF', 'COUNTIFS', 'LEN', 'ABS']);

/** What is known about the value that a name of LET or LAMBDA has. */
interface Local {
  fills: boolean;
  /** The lowest number that it can be. */
  least: number;
  shape?: Rect;
}

/**
 * Whether the result of a formula could fill more than one cell. `value` calculates a small part of it that reads single
 * cells: INDEX gives a whole column for row 0, and one cell for any other.
 */
export function canFill(node: Node, name: (name: string) => Rect | undefined, value?: (node: Node) => Scalar): boolean {
  type Locals = Map<string, Local>;
  const line = (r: Rect | undefined, down: boolean) => !!r && (down ? r.c1 === r.c2 : r.r1 === r.r2);
  const shape = (n: Node | undefined, locals: Locals): Rect | undefined => {
    if (n?.t === 'ref') return { r1: n.ref.r1, c1: n.ref.c1, r2: n.ref.r2, c2: n.ref.c2 };
    if (n?.t !== 'name') return undefined;
    const local = locals.get(n.name.toUpperCase());
    return local ? local.shape : name(n.name);
  };
  /** The lowest number that a part can be. An error or a text is not a row or column. */
  const least = (n: Node, locals: Locals): number => {
    switch (n.t) {
      case 'num': return n.v;
      case 'name': return locals.get(n.name.toUpperCase())?.least ?? -Infinity;
      case 'fn': return locals.has(n.name) ? -Infinity : POSITIONS.has(n.name) ? 1 : COUNTS.has(n.name) ? 0 : -Infinity;
      case 'bin': {
        const a = least(n.a, locals), b = least(n.b, locals);
        return n.op === '+' ? a + b : n.op === '*' && a >= 0 && b >= 0 ? a * b : -Infinity;
      }
    }
    return -Infinity;
  };
  const small = (n: Node, locals: Locals): boolean => {
    switch (n.t) {
      case 'num': case 'str': case 'bool': return true;
      case 'ref': return n.ref.r1 === n.ref.r2 && n.ref.c1 === n.ref.c2;
      case 'un': case 'pct': return small(n.a, locals);
      case 'bin': return n.op !== ':' && small(n.a, locals) && small(n.b, locals);
      case 'fn': {
        const def = FUNCTIONS.get(n.name);
        return !!def && !def.volatile && !locals.has(n.name) && (def.kind === 'scalar' || n.name === 'ROW' || n.name === 'COLUMN') && n.args.every((a) => small(a, locals));
      }
    }
    return false;
  };
  const one = (n: Node | undefined, locals: Locals): boolean => {
    if (!n || fills(n, locals)) return false;
    if (least(n, locals) >= 1) return true;
    const x = value && small(n, locals) ? value(n) : undefined;
    return typeof x === 'number' && x >= 1;
  };
  const fills = (n: Node, locals: Locals): boolean => {
    switch (n.t) {
      case 'ref': case 'name': {
        const local = n.t === 'name' && locals.get(n.name.toUpperCase());
        if (local) return local.fills;
        const r = shape(n, locals);
        return !r || r.r1 !== r.r2 || r.c1 !== r.c2;
      }
      case 'un': case 'pct': return fills(n.a, locals);
      case 'bin': return n.op === ':' || fills(n.a, locals) || fills(n.b, locals);
      case 'arr': return n.rows.length > 1 || n.rows[0]?.length > 1;
      case 'spill': case 'call': return true;
      case 'fn': {
        const def = FUNCTIONS.get(n.name) ?? FUNCTIONS.get(n.name.replace(/^_XLFN\.|^_XLWS\./, '')), args = n.args;
        // A name of LET can hold a LAMBDA, which counts as something that fills.
        if (!def || locals.get(n.name)?.fills) return true;
        if (n.name === 'LET') {
          const inner = new Map(locals);
          for (let i = 0; i < args.length - 1; i += 2) {
            const local = localName(args[i]), x = args[i + 1];
            if (!local) return true;
            inner.set(local, { fills: fills(x, inner), least: least(x, inner), shape: shape(x, inner) });
          }
          return fills(args[args.length - 1], inner);
        }
        if (FILLS.has(def.name)) return true;
        if (def.name === 'INDEX' && one(args[1], locals)) {
          const r = shape(args[0], locals);
          // A row or column of 0 stands for all of them.
          if (args.length === 2 ? line(r, true) || line(r, false) : one(args[2], locals)) return false;
        }
        if (def.name === 'XLOOKUP' && [true, false].some((down) => line(shape(args[1], locals), down) && line(shape(args[2], locals), down)))
          return [args[0], ...args.slice(3)].some((a) => fills(a, locals));
        return (def.kind === 'scalar' || FILLS_LIKE_ARGUMENTS.has(def.name)) && args.some((a) => fills(a, locals));
      }
    }
    return false;
  };
  return fills(node, new Map());
}

const LOOKUPS = new Set(['VLOOKUP', 'HLOOKUP', 'XLOOKUP', 'INDEX']);
/** The arguments that a result takes its format from, not those that only select: the dates of SUMIF(dates, ">0", amounts). */
const FORMAT_FROM: Record<string, (args: Node[], found: Found) => Node[]> = {
  ...Object.fromEntries(['MAX', 'MIN', 'SUM', 'AVERAGE', 'MEDIAN', 'IFERROR'].map((name) => [name, (args: Node[]) => args])),
  ...Object.fromEntries(['ROUND', 'LARGE', 'SMALL', 'SUMIFS', 'AVERAGEIFS', 'MAXIFS', 'MINIFS'].map((name) => [name, (args: Node[]) => args.slice(0, 1)])),
  ...Object.fromEntries(['SUMIF', 'AVERAGEIF'].map((name) => [name, (args: Node[]) => [args[2] ?? args[0]]])),
  IF: (args, found) => args.slice(1).filter((a) => found.taken?.has(a)),
};

/** Infer a display format for the result of a formula that was just calculated. */
export function inferHint(node: Node, refHint: (ref: RefInfo | RefValue) => FormatHint | undefined, found: Found): FormatHint | undefined {
  switch (node.t) {
    case 'fn': {
      const def = FUNCTIONS.get(node.name);
      if (def?.hint) return def.hint;
      if (LOOKUPS.has(node.name)) {
        const cell = found.cells.get(node);
        return cell && refHint(cell);
      }
      for (const a of FORMAT_FROM[node.name]?.(node.args, found) ?? []) {
        const h = inferHint(a, refHint, found);
        if (h) return h;
      }
      return undefined;
    }
    case 'ref':
      return refHint(node.ref);
    case 'bin': {
      if (node.op === '+' || node.op === '-') {
        const a = inferHint(node.a, refHint, found);
        const b = inferHint(node.b, refHint, found);
        if (node.op === '-' && (a === 'date' || a === 'datetime') && (b === 'date' || b === 'datetime')) return undefined;
        return a ?? b;
      }
      if (node.op === '*' || node.op === '/') {
        const a = inferHint(node.a, refHint, found);
        return a === 'currency' ? a : undefined;
      }
      return undefined;
    }
    case 'un':
      return inferHint(node.a, refHint, found);
  }
  return undefined;
}

export { toText };
