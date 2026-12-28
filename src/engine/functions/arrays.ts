// Functions that reshape arrays. LET, LAMBDA and their helpers are listed here and evaluated in evaluator.ts.
import {
  def, compareScalars, err, isError, LimitError, SORT_WORK, toBool, toMatrix, toNumber, toScalar, type FnCtx, type Matrix, type Scalar, type Value,
} from './registry';

const C = 'Lookup';
const LIMIT = 1_000_000;
const VALUE = (m: string) => err('#VALUE!', m);
const NA = () => err('#N/A', 'The arrays have different sizes.');
const tooLarge = (): never => {
  throw new LimitError('Array result exceeds the calculation limit.');
};
const width = (m: Matrix) => m[0]?.length ?? 0;
const transpose = (m: Matrix): Matrix => (m.length ? m[0].map((_, j) => m.map((row) => row[j])) : m);

function int(v: Value | undefined, ctx: FnCtx, d: number) {
  const s = v === undefined ? null : toScalar(v, ctx);
  const n = s === null ? d : toNumber(s);
  return isError(n) ? n : Math.trunc(n);
}

for (const vertical of [true, false]) {
  const name = vertical ? 'VSTACK' : 'HSTACK';
  def(C, name, `${name}(array1, [array2, ...])`, `Places arrays ${vertical ? 'below' : 'beside'} each other. Missing cells are #N/A.`, 1, Infinity, 'raw', (args, ctx) => {
    const parts = args.map((a) => (vertical ? toMatrix(a, ctx) : transpose(toMatrix(a, ctx))));
    const w = parts.reduce((a, m) => Math.max(a, width(m)), 0);
    if (w * parts.reduce((a, m) => a + m.length, 0) > LIMIT) return tooLarge();
    const out = parts.flatMap((m) => m.map((row) => [...row, ...Array(w - row.length).fill(NA())]));
    return vertical ? out : transpose(out);
  });
  const line = vertical ? 'TOCOL' : 'TOROW';
  def(C, line, `${line}(array, [ignore], [scan_by_column])`, `All values as one ${vertical ? 'column' : 'row'}. Ignore 1 skips blanks, 2 errors, 3 both.`, 1, 3, 'raw', (args, ctx) => {
    const ignore = int(args[1], ctx, 0), byColumn = int(args[2], ctx, 0);
    if (isError(ignore)) return ignore;
    if (isError(byColumn)) return byColumn;
    if (ignore < 0 || ignore > 3) return VALUE('Ignore must be 0 to 3.');
    const m = toMatrix(args[0], ctx);
    const list = (byColumn ? transpose(m) : m).flat().filter((x) => !(ignore & 1 && x === null) && !(ignore & 2 && isError(x)));
    if (!list.length) return err('#CALC!', 'The result is an empty array.');
    return vertical ? list.map((x) => [x]) : [list];
  });
  const wrap = vertical ? 'WRAPROWS' : 'WRAPCOLS';
  def(C, wrap, `${wrap}(vector, wrap_count, [pad_with])`, `Breaks a row or column into several ${vertical ? 'rows' : 'columns'}.`, 2, 3, 'raw', (args, ctx) => {
    const m = toMatrix(args[0], ctx), n = int(args[1], ctx, 0);
    if (isError(n)) return n;
    if (m.length !== 1 && width(m) !== 1) return VALUE('A single row or column is expected.');
    if (n < 1) return err('#NUM!', 'The wrap count must be positive.');
    const list = m.flat(), size = Math.min(n, list.length);
    const pad = args[2] === undefined ? NA() : toScalar(args[2], ctx);
    const out: Matrix = [];
    for (let i = 0; i < list.length; i += size) {
      const row = list.slice(i, i + size);
      out.push([...row, ...Array(size - row.length).fill(pad)]);
    }
    return vertical ? out : transpose(out);
  });
}

def(C, 'EXPAND', 'EXPAND(array, rows, [columns], [pad_with])', 'Pads an array to a given size.', 2, 4, 'raw', (args, ctx) => {
  const m = toMatrix(args[0], ctx);
  const h = int(args[1], ctx, m.length), w = int(args[2], ctx, width(m));
  if (isError(h)) return h;
  if (isError(w)) return w;
  if (h < m.length || w < width(m)) return VALUE('The new size is smaller than the array.');
  if (h * w > LIMIT) return tooLarge();
  ctx.host.charge?.(h * w * 2);
  const pad = args[3] === undefined ? NA() : toScalar(args[3], ctx);
  return Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_x, j): Scalar => (m[i] && j < width(m) ? m[i][j] : pad)));
});

def(C, 'SORTBY', 'SORTBY(array, by_array1, [order1], ...)', 'Sorts an array by the values of other arrays. Order 1 is ascending, -1 descending.', 2, Infinity, 'raw', (args, ctx) => {
  const m = toMatrix(args[0], ctx);
  const keys: { list: Scalar[]; order: number }[] = [];
  let byRow: boolean | undefined;
  for (let i = 1; i < args.length; i += 2) {
    const by = toMatrix(args[i], ctx), order = int(args[i + 1], ctx, 1);
    if (isError(order)) return order;
    const rows = width(by) === 1 && by.length === m.length;
    if ((!rows && !(by.length === 1 && width(by) === width(m))) || (byRow ??= rows) !== rows || Math.abs(order) !== 1)
      return VALUE('SORTBY needs keys as long as the array and an order of 1 or -1.');
    keys.push({ list: by.flat(), order });
  }
  const source = byRow ? m : transpose(m);
  ctx.host.charge?.(source.length * SORT_WORK);
  const order = source.map((_, i) => i).sort((a, b) => {
    for (const { list, order: sign } of keys) {
      const x = list[a], y = list[b];
      if (x === null || y === null) {
        if (x !== y) return x === null ? 1 : -1;
        continue;
      }
      const c = compareScalars(x, y);
      if (c) return c * sign;
    }
    return 0;
  });
  const out = order.map((i) => source[i]);
  return byRow ? out : transpose(out);
});

def(C, 'UNIQUE', 'UNIQUE(range, [by_column], [exactly_once])', 'Unique rows (or columns) of a range, in order of appearance.', 1, 3, 'raw', (args, ctx) => {
  const flags = [1, 2].map((i) => (args[i] === undefined ? false : toBool(toScalar(args[i], ctx))));
  const bad = flags.find(isError);
  if (bad) return bad;
  const m = toMatrix(args[0], ctx);
  const found = new Map<string, { row: Scalar[]; n: number }>();
  for (const row of flags[0] ? transpose(m) : m) {
    const key = JSON.stringify(row.map((v) => (typeof v === 'string' ? 's' + v.toLowerCase() : isError(v) ? 'e' + v.code : v)));
    const known = found.get(key);
    if (known) known.n++;
    else found.set(key, { row, n: 1 });
  }
  const out = [...found.values()].filter((x) => !flags[1] || x.n === 1).map((x) => x.row);
  if (!out.length) return err('#CALC!', 'The result is an empty array.');
  return flags[0] ? transpose(out) : out;
});

def('Info', 'AREAS', 'AREAS(reference)', 'Number of areas in a reference.', 1, 1, 'raw', () => 1);

/** Evaluated by the evaluator, which holds the names in scope. */
const special = (name: string, syntax: string, desc: string, min: number, max = Infinity) =>
  def('Logical', name, `${name}(${syntax})`, desc, min, max, 'lazy', () => err('#ERROR!', 'Not callable.'));
special('LET', 'name1, value1, [name2, value2, ...], calculation', 'Names intermediate results inside a formula.', 3);
special('LAMBDA', '[parameter1, ...], calculation', 'A reusable calculation. Call it with values in parentheses.', 1);
special('MAP', 'array1, [array2, ...], lambda', 'Applies a LAMBDA to each value.', 2);
special('REDUCE', 'initial_value, array, lambda', 'Combines all values with a LAMBDA.', 3, 3);
special('SCAN', 'initial_value, array, lambda', 'Combines values with a LAMBDA and keeps every step.', 3, 3);
special('BYROW', 'array, lambda', 'Applies a LAMBDA to each row.', 2, 2);
special('BYCOL', 'array, lambda', 'Applies a LAMBDA to each column.', 2, 2);
special('MAKEARRAY', 'rows, columns, lambda', 'Builds an array by calling a LAMBDA with each row and column number.', 3, 3);
