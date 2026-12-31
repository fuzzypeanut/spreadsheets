// Calculation engine: compiles formulas, tracks dependencies and recalculates
// incrementally (topological order, cycle detection, dynamic-array spilling).
//
// Cells use per-sheet local keys (row * 16384 + col). Formulas that read the same range share one node of the
// dependency graph. A range hangs on blocks of cells: rectangles whose sides are powers of two and that lie inside
// it. A cell then leads to the few blocks around it, and not to every formula that reads it.
import { parseFormula, ParseError, type Node, type RefInfo } from './parser';
import { canFill, evaluate, collectDeps, inferHint, resolveRef } from './evaluator';
import { err, FormulaError, isError, LimitError, RefValue, UNCALCULATED, MAX_COLS, MAX_ROWS, rectsIntersect, type Scalar, type Value, type Rect, type Matrix } from './types';
import { MarkedRows, RangePool, SheetRanges, SHARED_FROM } from './ranges';
import { toMatrix, type EvalHost, type FormatHint, type Found } from './functions/registry';
import { isDateFormat } from './format';

export interface RawCell {
  v?: number | string | boolean | null;
  f?: string;
  s?: { fmt?: string };
}

/** What the engine needs to know about the workbook. Implemented by the model. */
export interface EngineSource {
  sheetIds(): string[];
  sheetIdByName(name: string): string | undefined;
  sheetNameById(id: string): string | undefined;
  /** Sparse cell map of a sheet, keyed by row * 16384 + col. */
  sheetCells(sheetId: string): Map<number, RawCell> | undefined;
  usedBounds(sheetId: string): { rows: number; cols: number };
  forEachFormula(cb: (sheetId: string, row: number, col: number, formula: string) => void): void;
  getName(name: string): { sheetId: string; rect: Rect } | undefined;
}

const CLEAN = 0;
const PENDING = 1;
const COMPUTING = 2;

const FORMULA = 0;
const RANGE = 1;
const BLOCK = 2;

/** A node of the dependency graph: a formula, a range or a block of cells. */
interface GraphNode {
  kind: typeof FORMULA | typeof RANGE | typeof BLOCK;
  /** The node itself, so that a list of nodes reads like a list of links. */
  to: GraphNode;
  pass: number;
  pos: number;
}

/** An entry in the list of what depends on something. It knows its place, so that it can be removed at once. */
interface Link<T extends GraphNode> {
  to: T;
  list: Link<T>[];
  at: number;
}

function addLink<T extends GraphNode>(list: Link<T>[], to: T): Link<T> {
  const link = { to, list, at: list.length };
  list.push(link);
  return link;
}
function removeLink<T extends GraphNode>(link: Link<T>) {
  const last = link.list.pop()!;
  if (last === link) return;
  link.list[link.at] = last;
  last.at = link.at;
}

interface SheetState {
  id: string;
  formulas: Map<number, Compiled>;
  values: Map<number, Scalar>;
  deps: Map<number, Link<Compiled>[]>; // local key → formulas referencing that single cell
  spillOwner: Map<number, number>; // local key → anchor local key
  hints: Map<number, string>;
  index: RangeIndex;
  lists: SheetRanges;
  /** Formulas with SUBTOTAL or AGGREGATE. Other subtotals leave them out. */
  subtotals: Map<number, Set<number>>; // column → rows
  /** Formulas without a result because of the limit: those that it stopped, and those that read one. */
  marks: Map<number, MarkedRows>; // column → rows
  /** Cells with a value or a formula of their own, which no array can fill. Only kept once it was needed. */
  occupied?: Map<number, MarkedRows>; // column → rows
  /** Per column: pending formula count and a version bumped when values change. */
  pcols: Map<number, number>;
  cver: Map<number, number>;
}

interface Compiled extends GraphNode {
  id: number;
  k: number;
  st: SheetState;
  row: number;
  col: number;
  ast?: Node;
  parseError?: FormulaError;
  /** What it refers to. Without links while it refers to too many ranges. */
  refs: { st: SheetState; rect: Rect }[];
  links: Link<Compiled>[];
  ranges: Map<Link<Compiled>, RangeNode>;
  linked: boolean;
  /** Cells that it read by itself. For `priced` ranges the number depends on other formulas or on the size of the sheet. */
  cost: number;
  priced: PricedRange[];
  /** Whether the workbook allows that many. Only set when it is too expensive. */
  allowed?: boolean;
  /** Its value is the error for too much work. */
  limited: boolean;
  /** It has no result because of the limit, its own or that of a cell that it reads. */
  marked: boolean;
  /** One of its ranges is too large, whatever the rest of the workbook does. */
  tooLarge: boolean;
  volatile: boolean;
  state: number;
  spill?: Rect;
  blocked?: Rect;
}

interface PricedRange {
  st: SheetState;
  ref: Rect;
  /** Work for each cell, compared with reading it. */
  weight: number;
  /** Whether formulas share the work. */
  shared: boolean;
  cells: number;
}

interface RangeNode extends GraphNode, Rect {
  st: SheetState;
  key: string;
  users: Link<Compiled>[];
  blocks: { block: Block; link: Link<RangeNode> }[];
}

interface Family extends Rect {
  key: string;
  users: number;
}
const familyKey = (r: Rect) => `${r.r1},${r.c1},${r.c2}`;

interface Block extends GraphNode {
  key: number;
  level: number;
  ranges: Link<RangeNode>[];
}

/** Splits an interval into parts whose length is a power of two and whose start is a multiple of it. */
function parts(a: number, b: number): [level: number, index: number][] {
  const out: [number, number][] = [];
  while (a <= b) {
    let level = a ? 31 - Math.clz32(a & -a) : 30;
    while (2 ** level > b - a + 1) level--;
    out.push([level, a >> level]);
    a += 2 ** level;
  }
  return out;
}
const countBlocks = (r: Rect) => parts(r.r1, r.r2).length * parts(r.c1, r.c2).length;

/** The ranges of one sheet that formulas refer to. */
class RangeIndex {
  private nodes = new Map<string, RangeNode>();
  private blocks = new Map<number, Block>();
  /** Block sizes in use, with the number of blocks. */
  private levels = new Map<number, number>();
  get empty() {
    return !this.nodes.size;
  }
  /** How many blocks another formula with this range would add. */
  missing(r: Rect): number {
    return this.nodes.has(`${r.r1},${r.c1},${r.r2},${r.c2}`) ? 0 : countBlocks(r);
  }
  /** Ranges that start in the same cells, by the number of formulas. These can share their work. */
  families(): Map<string, Family> {
    const out = new Map<string, Family>();
    for (const n of this.nodes.values()) {
      const key = familyKey(n);
      const f = out.get(key);
      if (f) {
        f.users += n.users.length;
        f.r2 = Math.max(f.r2, n.r2);
      } else out.set(key, { key, users: n.users.length, r1: n.r1, c1: n.c1, r2: n.r2, c2: n.c2 });
    }
    return out;
  }
  add(st: SheetState, r: Rect, user: Compiled): { node: RangeNode; link: Link<Compiled> } {
    const key = `${r.r1},${r.c1},${r.r2},${r.c2}`;
    let node = this.nodes.get(key);
    if (!node) {
      node = { r1: r.r1, c1: r.c1, r2: r.r2, c2: r.c2, st, key, users: [], blocks: [], kind: RANGE, pass: 0, pos: 0 } as unknown as RangeNode;
      node.to = node;
      this.nodes.set(key, node);
      const cols = parts(r.c1, r.c2);
      for (const [rl, ri] of parts(r.r1, r.r2))
        for (const [cl, ci] of cols) {
          const level = rl * 16 + cl;
          const id = level * 2 ** 35 + ri * MAX_COLS + ci;
          let block = this.blocks.get(id);
          if (!block) {
            block = { key: id, level, ranges: [], kind: BLOCK, pass: 0, pos: 0 } as unknown as Block;
            block.to = block;
            this.blocks.set(id, block);
            this.levels.set(level, (this.levels.get(level) ?? 0) + 1);
          }
          node.blocks.push({ block, link: addLink(block.ranges, node) });
        }
    }
    return { node, link: addLink(node.users, user) };
  }
  /** Called after the link of a formula was removed. Returns the number of blocks that went with the range. */
  release(node: RangeNode): number {
    if (node.users.length) return 0;
    this.nodes.delete(node.key);
    for (const { block, link } of node.blocks) {
      removeLink(link);
      if (block.ranges.length) continue;
      this.blocks.delete(block.key);
      const n = this.levels.get(block.level)! - 1;
      if (n) this.levels.set(block.level, n);
      else this.levels.delete(block.level);
    }
    return node.blocks.length;
  }
  around(row: number, col: number, out: (block: Block) => void) {
    for (const level of this.levels.keys()) {
      const block = this.blocks.get(level * 2 ** 35 + (row >> (level >> 4)) * MAX_COLS + (col >> (level & 15)));
      if (block) out(block);
    }
  }
  clear() {
    this.nodes.clear();
    this.blocks.clear();
    this.levels.clear();
  }
}

const CIRCULAR = () => err('#REF!', 'Circular dependency detected.');

const HINT_FORMATS: Record<FormatHint, string> = {
  date: 'm/d/yyyy',
  datetime: 'm/d/yyyy h:mm:ss',
  time: 'h:mm:ss AM/PM',
  currency: '$#,##0.00',
  percent: '0.00%',
};

export interface RecalcStats {
  evaluated: number;
  ms: number;
}

function colName(c: number): string {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

type Seed = { st: SheetState; k: number };

/** What the formulas of a workbook can use together. Tests lower the numbers. */
export const LIMITS = {
  /** Links between ranges and blocks of cells. They take memory, and each formula of a hostile file can need hundreds. */
  links: 750_000,
  /**
   * Cells that formulas may read by themselves, without a list that they share. Other work counts as a number of cells,
   * and so does every formula. The calculation blocks the page, so this many have to end within about ten seconds.
   */
  reads: 240_000_000,
  /** What every formula counts, for parsing it and for its place in the graph. */
  formula: 520,
  /** Cells of all ranges with shared lists. */
  shared: 4_000_000,
};
/** A formula that reads no more than this is always calculated and does not count. */
const FREE_READS = 1000;
/** Work for each cell of a matrix, compared with reading it from a list. */
const MATRIX_WORK = 2;
/** Formulas with volatile functions are calculated again with every edit, so what they read counts more. */
const VOLATILE_WORK = 8;
const FREE_LINKS = 4;
const TOO_MANY_RANGES = 'The formulas of this workbook refer to too many different ranges. This one was not calculated.';

/** Where the arrays of a sheet end, with and without the one that reaches furthest. */
interface SpillArea {
  rows: number;
  nextRows: number;
  cols: number;
  nextCols: number;
}
function addArea(area: SpillArea, { r2, c2 }: Rect) {
  area.nextRows = Math.max(area.nextRows, Math.min(area.rows, r2 + 1));
  area.rows = Math.max(area.rows, r2 + 1);
  area.nextCols = Math.max(area.nextCols, Math.min(area.cols, c2 + 1));
  area.cols = Math.max(area.cols, c2 + 1);
}

/** Cells that wait for each other through OFFSET, INDIRECT or arrays before the calculation goes on without nesting. */
const MAX_NESTED = 40;
/** Stops the formulas that wait for a cell. They are calculated again after it. */
class Suspended {
  /** The formula that is needed first, then those that wait for it, from the innermost. */
  readonly chain: Compiled[];
  constructor(needed: Compiled) {
    this.chain = [needed];
  }
}

export class Engine implements EvalHost {
  private sheets = new Map<string, SheetState>();
  private byId: (Compiled | undefined)[] = [];
  private freeIds: number[] = [];
  private volatile = new Set<number>();
  private spilled = new Set<number>();
  private blocked = new Set<number>();
  private spillChanged: Seed[] = [];
  private evalCount = 0;
  private pass = 0;
  private pool = new RangePool();
  /** Links between ranges and blocks in use. */
  private links = 0;
  private unlinked = new Set<Compiled>();
  private priced = new Set<Compiled>();
  /** Other formulas or larger sheets change what the priced ranges cost. */
  private repriced = false;
  private bounds = '';
  private families: Map<string, number> | undefined;
  /** How many formulas are being calculated, each because the one before needs it. */
  private nested = 0;
  /** The formula that is being calculated. */
  private current: Compiled | undefined;
  /** Formulas that read more than FREE_READS cells, and the sum of what they read. */
  private costly = new Set<Compiled>();
  private reads = 0;
  /** Formulas that are not calculated, because the workbook is too expensive. */
  private limited = new Set<Compiled>();
  /** How many formulas have no result because of the limit. */
  private marks = 0;
  /** Set when the formula that is being calculated reads one of them. */
  private missed = false;
  /** Those that could fill more cells than their own, and the cells that are empty only because of that. */
  private readonly fillers = new Set<Compiled>();
  private areas: { st: SheetState; rect: Rect }[] = [];
  /** Which formulas are calculated has to be decided again. */
  private unsettled = false;
  private settling = false;
  private settledBudget = 0;
  /** Where the used cells of the sheets end, for the formulas that depend on it. */
  private readonly ends = new Map<string, string>();
  private endsMoved = false;
  private readonly triedAgain = new Set<Compiled>();
  private readonly endReaders = new Map<Compiled, Map<string, string>>();
  /** Formulas with OFFSET or INDIRECT. */
  private readonly dynamic = new Set<Compiled>();
  /** Set when a calculation went on after its first pass. */
  private followed = false;
  /** Cells read since the decision started. */
  private spent = 0;
  private spillBounds = new Map<string, SpillArea>();
  private rangeCache = new Map<string, Matrix>();
  private rangeCacheCells = 0;
  /** Override the clock (tests). */
  clock: () => Date = () => new Date();

  constructor(private src: EngineSource) {}

  private st(sheetId: string): SheetState {
    let s = this.sheets.get(sheetId);
    if (!s) {
      s = { id: sheetId, formulas: new Map(), values: new Map(), deps: new Map(), spillOwner: new Map(), hints: new Map(), index: new RangeIndex(), subtotals: new Map(), marks: new Map(), pcols: new Map(), cver: new Map() } as unknown as SheetState;
      const state = s;
      s.lists = new SheetRanges({
        read: (row, col) => this.read(state, this.src.sheetCells(sheetId), row * MAX_COLS + col),
        used: () => this.usedBounds(sheetId),
      }, this.pool);
      this.sheets.set(sheetId, s);
    }
    return s;
  }

  // ------------------------------------------------------------ reading values

  private fval(c: Compiled): Scalar {
    if (c.state === PENDING) this.compute(c);
    else if (c.state === COMPUTING) return CIRCULAR();
    return c.st.values.get(c.k) ?? null;
  }

  private read(s: SheetState, cells: Map<number, RawCell> | undefined, k: number): Scalar {
    const c = s.formulas.get(k);
    if (c) return this.fval(c);
    const cell = cells?.get(k);
    if (cell && cell.v !== undefined && cell.v !== null) return cell.v;
    if (s.spillOwner.size) {
      const a = s.spillOwner.get(k);
      if (a !== undefined) {
        const anchor = s.formulas.get(a);
        if (anchor && anchor.state === PENDING) this.compute(anchor);
        return s.values.get(k) ?? null;
      }
    }
    return null;
  }

  getCellValue(sheetId: string, row: number, col: number): Scalar {
    const v = this.read(this.st(sheetId), this.src.sheetCells(sheetId), row * MAX_COLS + col);
    if (this.marks && !this.missed) this.missed = v instanceof LimitError ? !!v.owner : v === null && this.inArea(sheetId, { r1: row, c1: col, r2: row, c2: col });
    return v;
  }

  private inArea(sheetId: string, rect: Rect): boolean {
    return this.areas.some((a) => a.st.id === sheetId && rectsIntersect(a.rect, rect));
  }
  /** Whether an empty cell of a rectangle is in one of the areas. An array cannot fill the others. */
  private emptyInArea(sheetId: string, rect: Rect): boolean {
    for (const { st, rect: a } of this.areas) {
      if (st.id !== sheetId || !rectsIntersect(a, rect)) continue;
      const occupied = this.occupied(st), r1 = Math.max(a.r1, rect.r1), r2 = Math.min(a.r2, rect.r2);
      for (let col = Math.max(a.c1, rect.c1); col <= Math.min(a.c2, rect.c2); col++) if (!occupied.get(col)?.full(r1, r2)) return true;
    }
    return false;
  }
  private occupied(st: SheetState): Map<number, MarkedRows> {
    if (!st.occupied) {
      st.occupied = new Map();
      for (const [k, cell] of this.src.sheetCells(st.id) ?? []) this.occupy(st, k, cell);
    }
    return st.occupied;
  }
  private occupy(st: SheetState, k: number, cell: RawCell | undefined) {
    const col = k % MAX_COLS, on = !!cell && (cell.f !== undefined || (cell.v !== undefined && cell.v !== null));
    let rows = st.occupied!.get(col);
    if (!rows) {
      if (!on) return;
      st.occupied!.set(col, (rows = new MarkedRows()));
    }
    rows.set(Math.floor(k / MAX_COLS), on);
  }
  /** Whether the limit kept a cell of a rectangle from its result, or perhaps from being filled by an array. */
  uncalculated(sheetId: string, rect: Rect): boolean {
    if (!this.marks) return false;
    const marks = this.st(sheetId).marks;
    if (marks.size <= rect.c2 - rect.c1) {
      for (const [col, rows] of marks) if (col >= rect.c1 && col <= rect.c2 && rows.any(rect.r1, rect.r2)) return true;
    } else for (let col = rect.c1; col <= rect.c2; col++) if (marks.get(col)?.any(rect.r1, rect.r2)) return true;
    return this.emptyInArea(sheetId, rect);
  }
  noteRead(ref: RefValue) {
    if (this.marks && !this.missed) this.missed = this.uncalculated(ref.sheetId, ref);
  }
  /** Calculates something outside of the cells. The result is an error when it reads a formula without one. */
  watch<T>(calculate: () => T): T | LimitError {
    const outer = this.missed;
    this.missed = false;
    try {
      const v = calculate();
      return this.missed ? UNCALCULATED : v;
    } finally {
      this.missed = outer;
    }
  }
  private mark(c: Compiled, on: boolean) {
    if (c.marked === on) return;
    c.marked = on;
    this.marks += on ? 1 : -1;
    let rows = c.st.marks.get(c.col);
    if (!rows) c.st.marks.set(c.col, (rows = new MarkedRows()));
    rows.set(c.row, on);
    if (!rows.size) c.st.marks.delete(c.col);
    if (!on) this.fillers.delete(c);
    else if (c.ast && canFill(c.ast, (name) => this.src.getName(name)?.rect)) this.fillers.add(c);
  }

  /**
   * Bulk read of a rectangle (hot path for range functions). Large reads are cached
   * while none of their columns has pending formulas; column versions invalidate the cache.
   */
  readRect(sheetId: string, r1: number, c1: number, r2: number, c2: number, whole?: RefValue): Matrix {
    const requested = (r2 - r1 + 1) * (c2 - c1 + 1);
    if (requested > 1_000_000) {
      if (this.current) this.current.tooLarge = true;
      throw new LimitError('This range has more than 1,000,000 cells, which is too many for this formula.');
    }
    if (whole) this.chargeRange(whole, MATRIX_WORK);
    else this.charge(requested * MATRIX_WORK);
    const out = this.matrix(sheetId, r1, c1, r2, c2);
    this.noteRead(new RefValue(sheetId, r1, c1, r2, c2));
    return out;
  }
  private matrix(sheetId: string, r1: number, c1: number, r2: number, c2: number): Matrix {
    const s = this.st(sheetId);
    let key = '';
    if ((r2 - r1 + 1) * (c2 - c1 + 1) >= 2048 && c2 - c1 < 16) {
      key = `${sheetId}|${r1}|${r2}`;
      for (let c = c1; c <= c2; c++) {
        if (s.pcols.has(c)) {
          key = '';
          break;
        }
        key += `|${c}:${s.cver.get(c) ?? 0}`;
      }
      if (key) {
        const hit = this.rangeCache.get(key);
        if (hit) return hit;
      }
    }
    const used = s.lists.used({ r1, c1, r2, c2 });
    const columns = used.r2 >= r1 ? s.lists.columnsOf(r1, used.r2, c1, used.c2) : [];
    const width = c2 - c1 + 1;
    const out: Matrix = new Array(r2 - r1 + 1);
    for (let r = r1; r <= r2; r++) {
      const row: Scalar[] = new Array(width);
      for (let j = 0; j < width; j++) row[j] = r <= used.r2 && j < columns.length ? columns[j][r] : null;
      out[r - r1] = row;
    }
    if (key) {
      const n = (r2 - r1 + 1) * (c2 - c1 + 1);
      if (this.rangeCacheCells + n > 3_000_000) {
        this.rangeCache.clear();
        this.rangeCacheCells = 0;
      }
      this.rangeCacheCells += n;
      this.rangeCache.set(key, out);
    }
    return out;
  }

  // ------------------------------------------------------------ shared ranges

  lists(sheetId: string): SheetRanges {
    return this.st(sheetId).lists;
  }

  /**
   * How many formulas share the lists of a range, or 0 when it has none. Enough formulas must have a range that starts
   * in the same cells. Lists need memory, so when there are too many, those with the most formulas come first.
   */
  private sharing(st: SheetState, ref: Rect): number {
    if (!this.families) {
      const all: { id: string; f: Family; cells: number }[] = [];
      this.families = new Map();
      for (const s of this.sheets.values())
        for (const f of s.index.families().values()) {
          const { r2, c2 } = s.lists.used(f);
          if (f.users >= SHARED_FROM && r2 >= f.r1 && c2 >= f.c1) all.push({ id: `${s.id}|${f.key}`, f, cells: (r2 - f.r1 + 1) * (c2 - f.c1 + 1) });
        }
      all.sort((a, b) => b.f.users - a.f.users || (a.id < b.id ? -1 : 1));
      let cells = 0;
      for (const { id, f, cells: n } of all) if (cells + n <= LIMITS.shared) {
        cells += n;
        this.families.set(id, f.users);
      }
    }
    return this.families.get(`${st.id}|${familyKey(ref)}`) ?? 0;
  }
  shares(ref: RefValue): boolean {
    return this.sharing(this.st(ref.sheetId), ref) > 0;
  }

  /** Cells that all formulas together may read. */
  private get budget(): number {
    return Math.max(LIMITS.reads / 24, LIMITS.reads - this.formulaCount() * LIMITS.formula);
  }

  private price({ st, ref, weight, shared }: PricedRange): number {
    const { r2, c2 } = st.lists.used(ref);
    const cells = Math.max(0, r2 - ref.r1 + 1) * Math.max(0, c2 - ref.c1 + 1);
    // The formulas whose ranges start in the same cells pay for the list together.
    return shared ? (cells * weight) / Math.max(1, this.sharing(st, ref)) + Math.max(0, c2 - ref.c1) + 2 : cells * weight;
  }

  /** Counts the work for a range that a formula reads by itself, or its part of the work for a list that formulas share. */
  chargeRange(ref: RefValue, weight = 1, shared = false) {
    const c = this.current;
    if (!c) return;
    const range: PricedRange = { st: this.st(ref.sheetId), ref, weight, shared, cells: 0 };
    range.cells = this.price(range);
    if (range.cells > 64 || ref.r2 - ref.r1 > 1000) c.priced.push(range);
    this.charge(range.cells);
  }

  /** Counts cells that a formula reads. Throws the error of the formula when the workbook is too expensive. */
  charge(cells: number) {
    const c = this.current;
    if (!c) return;
    if (c.volatile) cells *= VOLATILE_WORK;
    c.cost += cells;
    if (c.cost <= FREE_READS) return;
    if (this.settling && (this.spent += cells) > 2 * this.budget) throw new LimitError();
    // A formula that is too expensive for an empty workbook must not take the time of the others.
    if (c.cost > this.budget) {
      c.tooLarge = true;
      throw new LimitError();
    }
    if (c.allowed) return;
    if (c.allowed === false || this.reads + c.cost > (this.settling ? this.budget : this.budget / 4)) throw new LimitError();
  }

  /** Number of formulas without a result, because they, the workbook or a formula that they read are too expensive. */
  get limitedCount(): number {
    return this.marks;
  }

  hasSubtotals(ref: RefValue): boolean {
    for (const [col, rows] of this.st(ref.sheetId).subtotals) {
      if (col < ref.c1 || col > ref.c2) continue;
      this.charge(rows.size);
      for (const row of rows) if (row >= ref.r1 && row <= ref.r2) return true;
    }
    return false;
  }

  private bump(s: SheetState, row: number, col: number, r2 = row) {
    s.cver.set(col, (s.cver.get(col) ?? 0) + 1);
    s.lists.changed(row, col, r2);
  }
  private incPending(s: SheetState, col: number) {
    s.pcols.set(col, (s.pcols.get(col) ?? 0) + 1);
  }
  private decPending(s: SheetState, col: number) {
    const n = (s.pcols.get(col) ?? 1) - 1;
    if (n <= 0) s.pcols.delete(col);
    else s.pcols.set(col, n);
  }

  getCellFormula(sheetId: string, row: number, col: number): string | undefined {
    return this.src.sheetCells(sheetId)?.get(row * MAX_COLS + col)?.f;
  }
  sheetIdByName(name: string) {
    return this.src.sheetIdByName(name);
  }
  sheetNameById(id: string) {
    return this.src.sheetNameById(id);
  }
  sheetIds() {
    return this.src.sheetIds();
  }
  usedBounds(sheetId: string) {
    const b = this.src.usedBounds(sheetId);
    if (!this.spilled.size) return b;
    let area = this.spillBounds.get(sheetId);
    if (!area) {
      area = { rows: 0, nextRows: 0, cols: 0, nextCols: 0 };
      for (const id of this.spilled) {
        const c = this.byId[id];
        if (c?.spill && c.st.id === sheetId) addArea(area, c.spill);
      }
      this.spillBounds.set(sheetId, area);
    }
    // The array of the formula that is being calculated does not count. It would grow with every calculation.
    const own = this.current?.st.id === sheetId ? this.current.spill : undefined;
    const rows = own && own.r2 + 1 === area.rows ? area.nextRows : area.rows;
    const cols = own && own.c2 + 1 === area.cols ? area.nextCols : area.cols;
    return { rows: Math.max(b.rows, rows), cols: Math.max(b.cols, cols) };
  }
  readsBeyond({ sheetId, r1, c1, r2, c2 }: RefValue) {
    const c = this.current;
    if (!c || this.volatile.has(c.id)) return;
    const end = Math.min(r2, MAX_ROWS - 1), right = Math.min(c2, MAX_COLS - 1);
    if (c.refs.some(({ st, rect }) => st.id === sheetId && rect.r1 <= r1 && rect.c1 <= c1 && rect.r2 >= end && rect.c2 >= right)) return;
    // The size is only known now, for example through a name in LET. The formula is then followed like one with OFFSET.
    this.volatile.add(c.id);
    this.dynamic.add(c);
    this.followed = true;
  }
  readsEnd({ sheetId }: RefValue, down: boolean, right: boolean) {
    if (!this.current) return;
    // An array without a result could reach further than the used cells.
    if (this.areas.some(({ st, rect }) => st.id === sheetId && ((down && rect.r2 === MAX_ROWS - 1) || (right && rect.c2 === MAX_COLS - 1)))) this.missed = true;
    const { rows, cols } = this.usedBounds(sheetId), end = `${rows},${cols}`;
    if (this.ends.get(sheetId) !== end) {
      this.ends.set(sheetId, end);
      this.endsMoved = true;
    }
    let read = this.endReaders.get(this.current);
    if (!read) this.endReaders.set(this.current, (read = new Map()));
    if (!read.has(sheetId)) read.set(sheetId, end);
  }
  /** Formulas that read a sheet to its end when it was at another place. An array that spills can move it. */
  private readPastEnd(): Seed[] {
    for (const [id, end] of this.ends) {
      const { rows, cols } = this.usedBounds(id);
      if (end === `${rows},${cols}`) continue;
      this.ends.set(id, `${rows},${cols}`);
      this.endsMoved = true;
    }
    if (!this.endsMoved) return [];
    this.endsMoved = false;
    const out: Seed[] = [];
    // Arrays that reach the end would make each other longer with every pass. One that did not fit is tried again once.
    for (const [c, read] of this.endReaders) if (!c.spill && !(c.blocked && this.triedAgain.has(c))) for (const [id, end] of read) if (this.ends.get(id) !== end) {
      if (c.blocked) this.triedAgain.add(c);
      out.push({ st: c.st, k: c.k });
      break;
    }
    return out;
  }
  resolveName(name: string): Value | undefined {
    const n = this.src.getName(name);
    if (!n) return undefined;
    return new RefValue(n.sheetId, n.rect.r1, n.rect.c1, n.rect.r2, n.rect.c2);
  }
  now() {
    return this.clock();
  }

  // ------------------------------------------------------------ public API

  value(sheetId: string, row: number, col: number): Scalar {
    return this.getCellValue(sheetId, row, col);
  }

  /** Display format inferred for a formula cell (e.g. a date from DATE()). */
  inferredFormat(sheetId: string, row: number, col: number): string | undefined {
    const s = this.sheets.get(sheetId);
    if (s?.formulas.has(row * MAX_COLS + col)) this.getCellValue(sheetId, row, col); // calculates the cell first if it is pending
    return s && s.hints.size ? s.hints.get(row * MAX_COLS + col) : undefined;
  }

  /** The anchor cell of a spilled value, if any. */
  spillAnchor(sheetId: string, row: number, col: number): [number, number] | undefined {
    const a = this.sheets.get(sheetId)?.spillOwner.get(row * MAX_COLS + col);
    return a === undefined ? undefined : [Math.floor(a / MAX_COLS), a % MAX_COLS];
  }

  spillArea(sheetId: string, row: number, col: number): RefValue | undefined {
    this.getCellValue(sheetId, row, col); // calculates the cell first if it is pending
    const c = this.sheets.get(sheetId)?.formulas.get(row * MAX_COLS + col);
    if (!c || c.blocked) return undefined;
    const r = c.spill ?? { r1: row, c1: col, r2: row, c2: col };
    return new RefValue(sheetId, r.r1, r.c1, r.r2, r.c2);
  }

  /** Formulas whose value can change without an edit, as "sheet:key". */
  volatileCells(): Set<string> {
    const pass = ++this.pass;
    const queue: GraphNode[] = [];
    const add = (n: GraphNode) => {
      if (n.pass === pass) return;
      n.pass = pass;
      queue.push(n);
    };
    for (const id of this.volatile) add(this.byId[id]!);
    const out = new Set<string>();
    for (const n of queue) {
      if (n.kind !== FORMULA) {
        for (const link of this.leadsTo(n)) add(link.to);
        continue;
      }
      const c = n as Compiled;
      const area = c.spill ?? { r1: c.row, c1: c.col, r2: c.row, c2: c.col };
      for (let r = area.r1; r <= area.r2; r++)
        for (let cc = area.c1; cc <= area.c2; cc++) {
          out.add(`${c.st.id}:${r * MAX_COLS + cc}`);
          this.cellDependents(c.st, r * MAX_COLS + cc, add);
        }
    }
    return out;
  }

  isFormula(sheetId: string, row: number, col: number): boolean {
    return !!this.sheets.get(sheetId)?.formulas.has(row * MAX_COLS + col);
  }

  formulaCount(): number {
    return this.byId.length - this.freeIds.length;
  }

  /** Rebuild everything from the source (after structural changes). */
  rebuild(): RecalcStats {
    for (const s of this.sheets.values()) {
      s.formulas.clear();
      s.values.clear();
      s.deps.clear();
      s.spillOwner.clear();
      s.hints.clear();
      s.index.clear();
      s.lists.clear();
      s.subtotals.clear();
      s.marks.clear();
      s.occupied = undefined;
      s.pcols.clear();
      s.cver.clear();
    }
    this.byId = [];
    this.freeIds = [];
    this.links = 0;
    this.families = undefined;
    this.unlinked.clear();
    this.ends.clear();
    this.endReaders.clear();
    this.dynamic.clear();
    this.endsMoved = false;
    this.priced.clear();
    this.pool.kept = 0;
    this.costly.clear();
    this.reads = 0;
    this.limited.clear();
    this.marks = 0;
    this.fillers.clear();
    this.areas = [];
    this.unsettled = false;
    this.spillBounds.clear();
    this.volatile.clear();
    this.spilled.clear();
    this.blocked.clear();
    this.rangeCache.clear();
    this.rangeCacheCells = 0;
    const seeds: Seed[] = [];
    this.src.forEachFormula((sheetId, row, col, f) => {
      const c = this.compile(sheetId, row, col, f);
      seeds.push({ st: c.st, k: c.k });
    });
    return this.settle(this.recalc(seeds));
  }

  /** Incrementally update after the given cells changed in the source. */
  update(cells: { sheetId: string; row: number; col: number }[]): RecalcStats {
    const seeds: Seed[] = [];
    for (const { sheetId, row, col } of cells) {
      const s = this.st(sheetId);
      this.bump(s, row, col);
      const k = row * MAX_COLS + col;
      const raw = this.src.sheetCells(sheetId)?.get(k);
      const old = s.formulas.get(k);
      if (old) this.uncompile(old);
      if (s.occupied) this.occupy(s, k, raw);
      if (raw?.f !== undefined) this.compile(sheetId, row, col, raw.f);
      else {
        s.values.delete(k);
        s.hints.delete(k);
      }
      seeds.push({ st: s, k });
      const owner = s.spillOwner.get(k);
      if (owner !== undefined && owner !== k) seeds.push({ st: s, k: owner });
      for (const id of this.blocked) {
        const b = this.byId[id];
        if (b?.blocked && b.st === s && row >= b.blocked.r1 && row <= b.blocked.r2 && col >= b.blocked.c1 && col <= b.blocked.c2) seeds.push({ st: s, k: b.k });
      }
    }
    return this.settle(this.recalc(seeds));
  }

  /** Recompute volatile functions (NOW, RAND, ...). */
  recalcVolatile(): RecalcStats {
    return this.settle(this.recalc([]));
  }

  // ------------------------------------------------------------ compile

  private compile(sheetId: string, row: number, col: number, f: string): Compiled {
    const st = this.st(sheetId);
    const k = row * MAX_COLS + col;
    const id = this.freeIds.length ? this.freeIds.pop()! : this.byId.length;
    const c = { id, k, st, row, col, ast: undefined, refs: [], links: [], ranges: new Map(), linked: true, cost: 0, priced: [], limited: false, marked: false, tooLarge: false, kind: FORMULA, volatile: false, state: CLEAN, pass: 0, pos: 0 } as unknown as Compiled;
    c.to = c;
    this.byId[id] = c;
    try {
      c.ast = parseFormula(f);
    } catch (e) {
      c.parseError = err('#ERROR!', `Formula parse error. ${e instanceof ParseError ? e.message : ''}`.trim());
    }
    if (c.ast) {
      const deps = collectDeps(c.ast);
      c.volatile = deps.volatile;
      const ctx = { host: this, sheetId, row, col };
      for (const ref of deps.refs) {
        const rv = resolveRef(ref, ctx);
        if (rv instanceof RefValue) c.refs.push({ st: this.st(rv.sheetId), rect: rv });
      }
      for (const name of deps.names) {
        const n = this.src.getName(name);
        if (n) c.refs.push({ st: this.st(n.sheetId), rect: n.rect });
      }
      const area = (x: RefInfo | string) => (typeof x === 'string' ? this.resolveName(x) : resolveRef(x, ctx));
      for (const { target, like } of deps.shaped) {
        const t = area(target), l = area(like);
        if (!(t instanceof RefValue) || !(l instanceof RefValue) || (t.rows >= l.rows && t.cols >= l.cols)) continue;
        c.refs.push({ st: this.st(t.sheetId), rect: new RefValue(t.sheetId, t.r1, t.c1, Math.min(MAX_ROWS, t.r1 + l.rows) - 1, Math.min(MAX_COLS, t.c1 + l.cols) - 1) });
      }
      const need = this.missingLinks(c);
      if (need > FREE_LINKS && this.links + need > LIMITS.links) {
        c.linked = false;
        this.unlinked.add(c);
      } else this.connect(c);
      if (this.unlinked.size) this.unsettled = true;
      if (c.volatile) this.volatile.add(id);
      if (c.volatile && /\b(OFFSET|INDIRECT)\s*\(/i.test(f)) this.dynamic.add(c);
    }
    st.formulas.set(k, c);
    if (/\b(SUBTOTAL|AGGREGATE)\s*\(/i.test(f)) {
      const rows = st.subtotals.get(col);
      if (rows) rows.add(row);
      else st.subtotals.set(col, new Set([row]));
    }
    return c;
  }

  private missingLinks(c: Compiled): number {
    let n = 0;
    for (const { st, rect } of c.refs) if (rect.r1 !== rect.r2 || rect.c1 !== rect.c2) n += st.index.missing(rect);
    return n;
  }
  /** Adds a formula to the dependency graph. */
  private connect(c: Compiled) {
    c.linked = true;
    this.unlinked.delete(c);
    this.repriced = true;
    for (const { st, rect } of c.refs) {
      if (rect.r1 === rect.r2 && rect.c1 === rect.c2) {
        const k = rect.r1 * MAX_COLS + rect.c1;
        let list = st.deps.get(k);
        if (!list) st.deps.set(k, (list = []));
        c.links.push(addLink(list, c));
      } else {
        const { node, link } = st.index.add(st, rect, c);
        if (node.users.length === 1) this.links += node.blocks.length;
        this.families = undefined;
        c.links.push(link);
        c.ranges.set(link, node);
      }
    }
  }
  private disconnect(c: Compiled) {
    // A formula can refer to the same range twice. The range goes with the last link.
    for (const link of c.links) {
      removeLink(link);
      const node = c.ranges.get(link);
      if (node) this.links -= node.st.index.release(node);
    }
    c.links = [];
    if (c.ranges.size) this.families = undefined;
    // Its links are free for others now.
    if (this.unlinked.size) this.unsettled = true;
    c.ranges.clear();
    c.linked = false;
    this.repriced = true;
  }

  private refHint(ref: RefInfo | RefValue, sheetId: string): FormatHint | undefined {
    const sid = ref instanceof RefValue ? ref.sheetId : ref.sheet !== undefined ? this.src.sheetIdByName(ref.sheet) : sheetId;
    if (!sid) return undefined;
    const k = ref.r1 * MAX_COLS + ref.c1;
    const fmt = this.src.sheetCells(sid)?.get(k)?.s?.fmt ?? this.sheets.get(sid)?.hints.get(k);
    if (!fmt || fmt === 'General') return undefined;
    if (isDateFormat(fmt)) return /[hs]/i.test(fmt.replace(/"[^"]*"/g, '')) ? (/[dy]/i.test(fmt) ? 'datetime' : 'time') : 'date';
    if (/[$€£¥]/.test(fmt)) return 'currency';
    if (fmt.includes('%')) return 'percent';
    return undefined;
  }

  private uncompile(c: Compiled) {
    if (c.linked) this.disconnect(c);
    const subtotals = c.st.subtotals.get(c.col);
    if (subtotals?.delete(c.row) && !subtotals.size) c.st.subtotals.delete(c.col);
    this.priced.delete(c);
    if (this.unlinked.delete(c)) this.unsettled = true;
    if (this.costly.delete(c)) {
      this.reads -= c.cost;
      if (this.limited.size) this.unsettled = true;
    }
    this.limited.delete(c);
    this.mark(c, false);
    this.volatile.delete(c.id);
    this.endReaders.delete(c);
    this.dynamic.delete(c);
    this.clearSpill(c);
    this.blocked.delete(c.id);
    if (c.state === PENDING) this.decPending(c.st, c.col);
    c.st.formulas.delete(c.k);
    c.st.values.delete(c.k);
    c.st.hints.delete(c.k);
    this.byId[c.id] = undefined;
    this.freeIds.push(c.id);
  }

  /** What depends on the cell (st, k) directly: formulas, and blocks that lead to ranges. */
  private cellDependents(st: SheetState, k: number, out: (n: GraphNode) => void) {
    const list = st.deps.get(k);
    if (list) for (const link of list) out(link.to);
    if (!st.index.empty) st.index.around(Math.floor(k / MAX_COLS), k % MAX_COLS, out);
  }

  // ------------------------------------------------------------ recalc

  private recalc(seeds: Seed[], depth = 0): RecalcStats {
    const t0 = performance.now();
    if (depth === 0) {
      this.evalCount = 0;
      this.triedAgain.clear();
    }
    const pass = ++this.pass;
    const queue: GraphNode[] = [];
    const dirty: Compiled[] = [];
    const add = (n: GraphNode) => {
      if (n.pass === pass) return;
      n.pass = pass;
      n.pos = queue.length;
      queue.push(n);
      if (n.kind !== FORMULA) return;
      const c = n as Compiled;
      if (c.state !== PENDING) {
        c.state = PENDING;
        this.incPending(c.st, c.col);
        // Lists must not give the old value to a formula that reads the cell before its turn.
        c.st.lists.changed(c.row, c.col);
      }
      dirty.push(c);
    };
    for (const s of seeds) {
      const f = s.st.formulas.get(s.k);
      if (f) add(f);
      else this.cellDependents(s.st, s.k, add);
    }
    if (depth === 0) for (const id of this.volatile) add(this.byId[id]!);

    // Breadth-first walk collecting what depends on each formula, range and block.
    const succ: { to: GraphNode }[][] = [];
    for (let qi = 0; qi < queue.length; qi++) {
      const n = queue[qi];
      if (n.kind !== FORMULA) {
        succ[qi] = this.leadsTo(n);
        for (const { to } of succ[qi]) add(to);
        continue;
      }
      const c = n as Compiled;
      const edges: GraphNode[] = [];
      const link = (to: GraphNode) => {
        edges.push(to);
        add(to);
      };
      this.cellDependents(c.st, c.k, link);
      if (c.spill) {
        // Neighbouring cells lead to the same blocks.
        const found = new Set(edges);
        const once = (to: GraphNode) => {
          if (found.has(to)) return;
          found.add(to);
          link(to);
        };
        for (let r = c.spill.r1; r <= c.spill.r2; r++)
          for (let cc = c.spill.c1; cc <= c.spill.c2; cc++) {
            const k = r * MAX_COLS + cc;
            if (k !== c.k) this.cellDependents(c.st, k, once);
          }
      }
      succ[qi] = edges;
    }
    // Kahn's algorithm.
    const indeg = new Int32Array(queue.length);
    for (let i = 0; i < queue.length; i++) for (const { to } of succ[i]) indeg[to.pos]++;
    const ready: number[] = [];
    for (let i = 0; i < queue.length; i++) if (indeg[i] === 0) ready.push(i);
    const processed = new Uint8Array(queue.length);
    let done = 0;
    // The order and the cycles are known before the first formula is calculated. So OFFSET and INDIRECT never read a cell
    // in a cycle before it has its error.
    const order: Compiled[] = [];
    const finish = (i: number) => {
      done++;
      for (const { to } of succ[i]) if (--indeg[to.pos] === 0) ready.push(to.pos);
    };
    for (;;) {
      while (ready.length) {
        const i = ready.pop()!;
        if (processed[i]) continue;
        processed[i] = 1;
        const n = queue[i];
        if (n.kind === FORMULA) order.push(n as Compiled);
        finish(i);
      }
      if (done >= queue.length) break;
      // Remaining formulas are in or behind cycles.
      const remaining: number[] = [];
      for (let i = 0; i < queue.length; i++) if (!processed[i]) remaining.push(i);
      const cyclic = this.findCycles(remaining, succ, processed);
      if (!cyclic.length) {
        for (const i of remaining) {
          processed[i] = 1;
          const n = queue[i];
          if (n.kind === FORMULA) order.push(n as Compiled);
          done++;
        }
        break;
      }
      for (const i of cyclic) {
        processed[i] = 1;
        if (queue[i].kind !== FORMULA) continue;
        const c = queue[i] as Compiled;
        c.st.values.set(c.k, CIRCULAR());
        if (c.state === PENDING) this.decPending(c.st, c.col);
        c.state = CLEAN;
        this.clearSpill(c);
        c.blocked = undefined;
        this.blocked.delete(c.id);
        c.priced = [];
        this.account(c, 0, false);
        this.mark(c, false);
        this.bump(c.st, c.row, c.col);
      }
      for (const i of cyclic) finish(i);
    }
    for (const c of order) if (c.state === PENDING) this.compute(c);
    for (const c of dirty)
      if (c.state === PENDING) {
        c.state = CLEAN;
        this.decPending(c.st, c.col);
      }

    // One pass for both, so that the number of passes does not grow with every level.
    const next = this.spillChanged;
    this.spillChanged = [];
    if (this.endReaders.size) next.push(...this.readPastEnd());
    if (next.length && depth < 8) {
      this.followed = true;
      this.recalc(next, depth + 1);
    }
    return { evaluated: this.evalCount, ms: performance.now() - t0 };
  }

  private leadsTo(n: GraphNode): Link<GraphNode>[] {
    return n.kind === RANGE ? (n as RangeNode).users : (n as Block).ranges;
  }

  /** Records what a formula read. */
  private account(c: Compiled, cost: number, limited: boolean) {
    if (this.costly.delete(c)) this.reads -= c.cost;
    c.cost = cost;
    if (cost > FREE_READS) {
      this.costly.add(c);
      this.reads += cost;
    }
    if (c.priced.length) this.priced.add(c);
    else this.priced.delete(c);
    c.limited = limited;
    if (limited) this.limited.add(c);
    else this.limited.delete(c);
  }

  /**
   * Decides which formulas are calculated when the workbook is too expensive: in the order of sheets, rows and columns,
   * until the limit is reached. The order of the edits does not decide it, so reopening gives the same result. Only at the
   * edge of the limit can a few formulas differ, because what a stopped formula would read is not known exactly.
   * The calculation before this stops at a quarter of the limit. So little work is lost when it took another order.
   */
  private settle(stats: RecalcStats): RecalcStats {
    const { budget } = this;
    const bounds = this.src.sheetIds().map((id) => Object.values(this.src.usedBounds(id)).join()).join(';');
    if (this.repriced || bounds !== this.bounds) {
      this.bounds = bounds;
      this.repriced = false;
      this.families = undefined;
      let changed = false;
      for (const c of this.priced) {
        let cost = c.cost;
        for (const range of c.priced) {
          const times = c.volatile ? VOLATILE_WORK : 1;
          cost -= range.cells * times;
          cost += (range.cells = this.price(range)) * times;
        }
        if (cost === c.cost) continue;
        this.account(c, cost, c.limited);
        changed = true;
      }
      if (changed && this.limited.size) this.unsettled = true;
    }
    if (budget !== this.settledBudget && this.limited.size) this.unsettled = true;
    this.settledBudget = budget;
    this.followDynamic();
    if (!this.unsettled && !this.fillers.size && !this.areas.length && (this.limited.size || this.reads <= this.budget)) return stats;
    const t0 = performance.now();
    const place = new Map(this.src.sheetIds().map((id, i) => [id, i]));
    const inOrder = (formulas: Iterable<Compiled>) => [...formulas].sort((a, b) => place.get(a.st.id)! - place.get(b.st.id)! || a.k - b.k);
    this.settling = true;
    this.spent = 0;
    if (this.unlinked.size) {
      const all: Compiled[] = [];
      for (const s of this.sheets.values()) for (const c of s.formulas.values()) if (c.refs.length) all.push(c);
      const seen = new Set<string>();
      const wrong: Compiled[] = [];
      let links = 0;
      for (const c of inOrder(all)) {
        const fresh = c.refs.map(({ st, rect: r }) => ({ key: `${st.id}|${r.r1},${r.c1},${r.r2},${r.c2}`, n: r.r1 === r.r2 && r.c1 === r.c2 ? 0 : countBlocks(r) })).filter(({ key }) => !seen.has(key));
        const need = fresh.reduce((n, x) => n + x.n, 0);
        const fits = need <= FREE_LINKS || links + need <= LIMITS.links;
        if (fits) {
          links += need;
          for (const { key } of fresh) seen.add(key);
        }
        if (fits !== c.linked) wrong.push(c);
      }
      const add = wrong.filter((c) => !c.linked);
      for (const c of wrong) {
        if (!c.linked) continue;
        this.disconnect(c);
        this.unlinked.add(c);
      }
      for (const c of add) this.connect(c);
      this.repriced = false;
      this.recalc(wrong, 1);
    }
    // What a stopped formula would have read is only known in part. The others show by how much that is too low.
    let ratio = 1;
    let share = 1 / 64;
    let order: Compiled[] = [];
    for (let round = 0; round < 50 && this.spent <= 2 * this.budget; round++) {
      if (order.length !== this.costly.size || !order.every((c) => this.costly.has(c))) order = inOrder(this.costly);
      const batch: Compiled[] = [];
      let reads = 0, expected = 0, end = order.length, full = false;
      for (let i = 0; i < order.length && !full; i++) {
        const c = order[i];
        if (c.tooLarge) continue;
        if (reads + c.cost > this.budget) full = true;
        else if (!c.limited) reads += c.cost;
        else {
          if (batch.length && expected + c.cost * ratio > (this.budget - reads) * share) break;
          expected += c.cost * ratio;
          batch.push(c);
        }
        if (full) end = i;
      }
      if (batch.length) {
        const before = batch.reduce((n, c) => n + c.cost, 0);
        for (const c of batch) c.allowed = true;
        this.recalc(batch, 1);
        ratio = Math.max(1, batch.reduce((n, c) => n + c.cost, 0) / before);
        share = 1;
        continue;
      }
      const change: Compiled[] = [];
      for (let i = end; i < order.length; i++) {
        order[i].allowed = false;
        if (!order[i].limited) change.push(order[i]);
      }
      if (!change.length) break;
      this.recalc(change, 1);
    }
    this.followed = true;
    this.spent = 0;
    this.followDynamic();
    if (this.fillers.size || this.areas.length) {
      this.spent = 0;
      this.findAreas();
    }
    for (const c of this.costly) c.allowed = undefined;
    this.settling = false;
    this.unsettled = false;
    return { evaluated: this.evalCount, ms: stats.ms + performance.now() - t0 };
  }

  /** Formulas that could read or fill cells of these areas. */
  private near(areas: { st: SheetState; rect: Rect }[]): Seed[] {
    const out: Seed[] = [];
    const meets = (st: SheetState, r: Rect) => areas.some((a) => a.st === st && rectsIntersect(a.rect, r));
    for (const st of this.sheets.values())
      for (const c of st.formulas.values()) {
        const own = c.spill ?? c.blocked, ends = this.endReaders.get(c);
        // An array can have lost its result only to one of the areas, perhaps its own.
        const lost = c.marked && !c.limited && this.fillers.has(c);
        if (lost || this.dynamic.has(c) || c.refs.some((x) => meets(x.st, x.rect)) || (own && meets(st, own)) || (ends && areas.some((a) => ends.has(a.st.id)))) out.push({ st, k: c.k });
      }
    return out;
  }

  /**
   * Finds the cells that are empty only because the formula that could fill them has no result, and calculates what reads
   * them again. That can leave more formulas without a result.
   */
  private findAreas() {
    const change = (next: { st: SheetState; rect: Rect }[]) => {
      const both = [...this.areas, ...next];
      this.areas = next;
      this.recalc(this.near(both), 1);
    };
    // It starts without any, or two formulas could keep each other from their results.
    if (this.areas.length) change([]);
    const name = (areas: { st: SheetState; rect: Rect }[]) => areas.map(({ st, rect: r }) => `${st.id},${r.r1},${r.c1},${r.r2},${r.c2}`).join(';');
    for (let round = 0; round < 16; round++) {
      const next = this.openAreas();
      if (name(next) === name(this.areas)) return;
      change(next);
    }
    change([...this.sheets.values()].map((st) => ({ st, rect: { r1: 0, c1: 0, r2: MAX_ROWS - 1, c2: MAX_COLS - 1 } })));
  }
  private openAreas(): { st: SheetState; rect: Rect }[] {
    const out: { st: SheetState; rect: Rect }[] = [];
    for (const st of this.sheets.values()) {
      const value = (c: Compiled) => (n: Node) => evaluateAt(this, n, st.id, c.row, c.col);
      const fillers = [...this.fillers].filter((c) => c.st === st && canFill(c.ast!, (name) => this.src.getName(name)?.rect, value(c)));
      if (!fillers.length) continue;
      const occupied = this.occupied(st), used = [...occupied.keys()].sort((a, b) => a - b), { rows } = this.src.usedBounds(st.id);
      let areas: Rect[] = [], steps = 0;
      for (const c of fillers.sort((a, b) => a.col - b.col || a.row - b.row)) {
        // An array cannot pass the first cell in its row or column that has something in it.
        const below = occupied.get(c.col)?.next(c.row + 1, rows - 1);
        let right = occupied.get(c.col + 1)?.has(c.row) ? c.col + 1 : undefined;
        for (let i = 0; right === undefined && i < used.length && steps < 5_000_000; i++, steps++) if (used[i] > c.col && occupied.get(used[i])!.has(c.row)) right = used[i];
        const r2 = (below ?? MAX_ROWS) - 1, c2 = (right ?? MAX_COLS) - 1;
        if (r2 === c.row && c2 === c.col) continue;
        const last = areas[areas.length - 1];
        if (last && last.c1 === c.col && last.c2 === c2 && last.r2 >= c.row - 1) last.r2 = Math.max(last.r2, r2);
        else areas.push({ r1: c.row, c1: c.col, r2, c2 });
      }
      // Every read looks at all areas, so there cannot be many. Neighbours are put together.
      const size = Math.ceil(areas.length / 32);
      if (size > 1) areas = Array.from({ length: Math.ceil(areas.length / size) }, (_, i) => areas.slice(i * size, (i + 1) * size).reduce((a, b) => ({ r1: Math.min(a.r1, b.r1), c1: Math.min(a.c1, b.c1), r2: Math.max(a.r2, b.r2), c2: Math.max(a.c2, b.c2) })));
      out.push(...areas.map((rect) => ({ st, rect })));
    }
    return out;
  }

  /**
   * Calculates the formulas with OFFSET or INDIRECT again after cells changed in a later pass. The graph does not know
   * that they read those cells.
   */
  private followDynamic() {
    for (let i = 0; i < 4 && this.followed && this.dynamic.size; i++) {
      this.followed = false;
      // The limit has already stopped the formulas that are not allowed.
      const seeds = [...this.dynamic].filter((c) => c.allowed !== false).map(({ st, k }) => ({ st, k }));
      if (seeds.length) this.recalc(seeds, 1);
    }
    this.followed = false;
  }

  /** Tarjan's SCC (iterative) over queue positions; returns positions on cycles. */
  private findCycles(nodes: number[], succ: { to: GraphNode }[][], processed: Uint8Array): number[] {
    const inSet = new Set(nodes);
    const index = new Map<number, number>();
    const low = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    const out: number[] = [];
    let idx = 0;
    for (const start of nodes) {
      if (index.has(start)) continue;
      const work: { v: number; at: number }[] = [];
      const push = (v: number) => {
        index.set(v, idx);
        low.set(v, idx);
        idx++;
        stack.push(v);
        onStack.add(v);
        work.push({ v, at: 0 });
      };
      push(start);
      while (work.length) {
        const top = work[work.length - 1];
        if (top.at < succ[top.v].length) {
          const w = succ[top.v][top.at++].to.pos;
          if (!inSet.has(w) || processed[w]) continue;
          if (!index.has(w)) push(w);
          else if (onStack.has(w)) low.set(top.v, Math.min(low.get(top.v)!, index.get(w)!));
          continue;
        }
        work.pop();
        if (work.length) {
          const parent = work[work.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(top.v)!));
        }
        if (low.get(top.v) === index.get(top.v)) {
          const comp: number[] = [];
          let w: number;
          do {
            w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
          } while (w !== top.v);
          const self = succ[top.v].some(({ to }) => to.pos === top.v);
          if (comp.length > 1 || self) for (const x of comp) out.push(x);
        }
      }
    }
    return out;
  }

  /**
   * Calculates a formula. It can need others that the graph does not know, and those can need more. A long chain of them
   * would overflow the stack, so the formulas that wait are then kept in a list and start again.
   */
  private compute(c: Compiled) {
    if (this.nested >= MAX_NESTED) throw new Suspended(c);
    if (this.nested) return this.computeNow(c);
    const waiting = [c];
    while (waiting.length) {
      try {
        this.computeNow(waiting[waiting.length - 1]);
        waiting.pop();
      } catch (e) {
        if (!(e instanceof Suspended)) throw e;
        waiting.pop();
        waiting.push(...e.chain.reverse());
      }
    }
  }

  private computeNow(c: Compiled) {
    if (c.state === PENDING) this.decPending(c.st, c.col);
    c.state = COMPUTING;
    this.evalCount++;
    const found: Found = { cells: new Map() };
    const ctx = { host: this, sheetId: c.st.id, row: c.row, col: c.col, found };
    const outer = this.current, outerMissed = this.missed;
    let missed = false;
    this.missed = false;
    const { cost, limited } = c;
    if (this.costly.delete(c)) this.reads -= cost;
    c.cost = 0;
    c.priced = [];
    c.tooLarge = false;
    this.endReaders.delete(c);
    this.current = c;
    this.nested++;
    let stopped = !c.linked;
    let result: Value;
    try {
      result = c.linked ? c.parseError ?? evaluate(c.ast!, ctx) : new LimitError(TOO_MANY_RANGES);
      if (result instanceof RefValue) {
        result = result.isSingle ? this.getCellValue(result.sheetId, result.r1, result.c1) : toMatrix(result, ctx);
        if (result === null) result = 0;
      }
    } catch (e) {
      if (e instanceof Suspended) {
        // It stays in the state COMPUTING, so that a cell that needs it finds the cycle.
        this.evalCount--;
        c.cost = cost;
        e.chain.push(c);
        throw e;
      }
      stopped ||= e instanceof LimitError;
      if (e instanceof LimitError && e.fixed) c.tooLarge = true;
      result = isError(e) ? e : err('#ERROR!', `Calculation failed: ${(e as Error).message}`);
    } finally {
      this.nested--;
      this.current = outer;
      missed = this.missed;
      this.missed = outerMissed;
    }
    // Whatever the function made of the missing value, it is not the result.
    if (missed && !(result instanceof LimitError && !result.owner)) result = UNCALCULATED;
    // An array that needs cells which another one could fill may not fit.
    else if (this.areas.length && Array.isArray(result) && (result.length > 1 || result[0]?.length > 1)
      && this.emptyInArea(c.st.id, { r1: c.row, c1: c.col, r2: c.row + result.length - 1, c2: c.col + result[0].length - 1 })) result = UNCALCULATED;
    this.mark(c, result instanceof LimitError);
    if (result instanceof LimitError && !result.owner) result.owner = c;
    // While the limit is shared out, a formula that was stopped keeps what it read when it was not.
    this.account(c, stopped && this.settling ? Math.max(cost, c.cost) : c.cost, stopped);
    if (stopped && c.linked && !c.tooLarge) this.unsettled = true;
    else if (this.limited.size && (c.cost > FREE_READS || cost > FREE_READS || limited)) this.unsettled = true;
    c.state = CLEAN;
    // Only now it is known which cell a lookup returned, and the cells that the formula reads have their formats.
    const hint = c.ast && inferHint(c.ast, (ref) => this.refHint(ref, c.st.id), found.cells);
    if (hint) c.st.hints.set(c.k, HINT_FORMATS[hint]);
    else c.st.hints.delete(c.k);
    this.bump(c.st, c.row, c.col);
    const values = c.st.values;
    if (Array.isArray(result)) {
      const h = result.length;
      const w = result[0]?.length ?? 0;
      if (h === 0 || w === 0) {
        this.clearSpill(c);
        values.set(c.k, err('#CALC!', 'The result is an empty array.'));
      } else if (h === 1 && w === 1) {
        this.clearSpill(c);
        values.set(c.k, result[0][0] ?? 0);
      } else this.spill(c, result);
      return;
    }
    if (c.spill) this.clearSpill(c);
    if (c.blocked) {
      c.blocked = undefined;
      this.blocked.delete(c.id);
    }
    values.set(c.k, result === null ? 0 : result);
  }

  private clearSpill(c: Compiled) {
    const old = c.spill;
    if (!old) return;
    const s = c.st;
    for (let r = old.r1; r <= old.r2; r++)
      for (let cc = old.c1; cc <= old.c2; cc++) {
        const k = r * MAX_COLS + cc;
        if (k !== c.k && s.spillOwner.get(k) === c.k) {
          s.spillOwner.delete(k);
          s.values.delete(k);
          this.spillChanged.push({ st: s, k });
        }
      }
    for (let cc = old.c1; cc <= old.c2; cc++) this.bump(s, old.r1, cc, old.r2);
    c.spill = undefined;
    this.spilled.delete(c.id);
    const area = this.spillBounds.get(s.id);
    if (area && (old.r2 + 1 >= area.nextRows || old.c2 + 1 >= area.nextCols)) this.spillBounds.delete(s.id);
  }

  private spill(c: Compiled, m: Scalar[][]) {
    const h = m.length;
    const w = m[0].length;
    const s = c.st;
    const rect = { r1: c.row, c1: c.col, r2: c.row + h - 1, c2: c.col + w - 1 };
    const cells = this.src.sheetCells(s.id);
    let blocker: string | null = h * w > 2_000_000 ? 'the result is too large' : null;
    for (let r = rect.r1; r <= rect.r2 && !blocker; r++)
      for (let cc = rect.c1; cc <= rect.c2; cc++) {
        const k = r * MAX_COLS + cc;
        if (k === c.k) continue;
        const raw = cells?.get(k);
        const owner = s.spillOwner.get(k);
        if ((raw && ((raw.v !== undefined && raw.v !== null) || raw.f !== undefined)) || (owner !== undefined && owner !== c.k)) {
          blocker = `it would overwrite data in ${colName(cc)}${r + 1}`;
          break;
        }
      }
    this.clearSpill(c);
    if (blocker) {
      c.blocked = rect;
      this.blocked.add(c.id);
      s.values.set(c.k, err('#SPILL!', `Array result was not expanded because ${blocker}.`));
      return;
    }
    c.blocked = undefined;
    this.blocked.delete(c.id);
    c.spill = rect;
    this.spilled.add(c.id);
    const area = this.spillBounds.get(s.id);
    if (area) addArea(area, rect);
    for (let i = 0; i < h; i++)
      for (let j = 0; j < w; j++) {
        if (i === 0 && j === 0) continue;
        const k = (c.row + i) * MAX_COLS + c.col + j;
        s.spillOwner.set(k, c.k);
        s.values.set(k, m[i][j] ?? null);
        this.spillChanged.push({ st: s, k });
      }
    s.values.set(c.k, m[0][0] ?? 0);
    for (let j = 0; j < w; j++) this.bump(s, c.row, c.col + j, rect.r2);
  }
}

/** Evaluate a stand-alone formula (conditional formatting, validation) at a position. */
export function evaluateAt(engine: Engine, ast: Node, sheetId: string, row: number, col: number, dr = 0, dc = 0): Scalar {
  try {
    return engine.watch(() => {
      let v = evaluate(ast, { host: engine, sheetId, row, col, dr, dc });
      if (v instanceof RefValue) v = v.isSingle ? engine.getCellValue(v.sheetId, v.r1, v.c1) : err('#VALUE!');
      if (Array.isArray(v)) v = v[0]?.[0] ?? null;
      return v as Scalar;
    });
  } catch (e) {
    return e instanceof LimitError ? e : err('#ERROR!');
  }
}

export { isError };
