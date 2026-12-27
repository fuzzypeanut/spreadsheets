// Which formulas calculate with whole arrays. This engine always does. Other spreadsheets only do so in a
// formula that is marked as an array formula, and otherwise take one cell of a range.
import { parseFormula, tokenize, type Node } from './parser';
import { FUNCTIONS } from './functions/registry';
import './evaluator';

/** These return arrays themselves. */
const RETURNS_ARRAY = new Set(['ARRAYFORMULA', 'BYCOL', 'BYROW', 'CHOOSECOLS', 'CHOOSEROWS', 'DROP', 'EXPAND', 'FILTER', 'FREQUENCY', 'HSTACK', 'LAMBDA', 'LET', 'MAKEARRAY', 'MAP', 'MINVERSE',
  'MMULT', 'MODE.MULT', 'MUNIT', 'RANDARRAY', 'SCAN', 'SEQUENCE', 'SORT', 'SORTBY', 'SPLIT', 'TAKE', 'TEXTSPLIT', 'TOCOL', 'TOROW', 'TRANSPOSE', 'UNIQUE', 'VSTACK', 'WRAPCOLS', 'WRAPROWS']);
/** These calculate their arguments as arrays in every spreadsheet. */
const TAKES_ARRAY = new Set(['CORREL', 'FORECAST', 'FREQUENCY', 'INTERCEPT', 'LOOKUP', 'MDETERM', 'MINVERSE', 'MMULT', 'PEARSON', 'RSQ', 'SLOPE', 'STEYX', 'SUMPRODUCT', 'SUMX2MY2', 'SUMX2PY2', 'SUMXMY2']);
const BRANCHES = new Set(['IF', 'IFERROR', 'IFNA', 'IFS', 'SWITCH', 'CHOOSE']);

type IsRange = (name: string) => boolean;
const wide = (n: Node & { t: 'ref' }) => n.ref.kind !== 'cell' && !(n.ref.r1 === n.ref.r2 && n.ref.c1 === n.ref.c2);
const elementWise = (n: Node & { t: 'fn' }) => FUNCTIONS.get(n.name)?.kind === 'scalar' || BRANCHES.has(n.name);
const operands = (n: Node): Node[] => (n.t === 'bin' ? [n.a, n.b] : n.t === 'un' || n.t === 'pct' ? [n.a] : n.t === 'fn' ? n.args : []);

function mayBeArray(n: Node, isRange: IsRange): boolean {
  switch (n.t) {
    case 'ref': return wide(n);
    case 'name': return isRange(n.name);
    case 'arr': case 'spill': case 'call': return true;
    case 'bin': case 'un': case 'pct': return operands(n).some((a) => mayBeArray(a, isRange));
    case 'fn': return RETURNS_ARRAY.has(n.name) || (elementWise(n) && n.args.some((a) => mayBeArray(a, isRange)));
  }
  return false;
}

/** True when another spreadsheet needs the array mark to get the same result. */
export function needsArray(formula: string, isRange: IsRange): boolean {
  const visit = (n: Node, native: boolean): boolean => {
    if (n.t === 'fn' && !elementWise(n)) return RETURNS_ARRAY.has(n.name) || n.args.some((a) => visit(a, TAKES_ARRAY.has(n.name)));
    if (n.t === 'at') return visit(n.a, false);
    if (n.t === 'call' || n.t === 'spill') return true;
    const parts = operands(n);
    // IF and its relatives need the mark even inside SUMPRODUCT.
    const exempt = native && !(n.t === 'fn' && BRANCHES.has(n.name));
    return (!exempt && parts.some((a) => mayBeArray(a, isRange))) || parts.some((a) => visit(a, native));
  };
  const ast = parseFormula(formula);
  return mayBeArray(ast, isRange) || visit(ast, false);
}

/**
 * Write out the implicit intersection of a formula without the array mark: =A1:A9*2 becomes =@A1:A9*2.
 * Arguments of functions that accept ranges stay as they are.
 */
export function withIntersection(formula: string, isRange: IsRange): string {
  const at: number[] = [];
  const visit = (n: Node): void => {
    if ((n.t === 'ref' && wide(n)) || (n.t === 'name' && isRange(n.name))) at.push(n.at);
    else if (n.t === 'bin' && n.op === ':') return;
    else if (n.t !== 'fn' || elementWise(n)) operands(n).forEach(visit);
  };
  visit(parseFormula(formula));
  return at.sort((a, b) => b - a).reduce((f, i) => f.slice(0, i) + '@' + f.slice(i), formula);
}

/** The opposite: leave out every @ that a formula without the array mark implies. */
export function withoutIntersection(formula: string, isRange: IsRange): string {
  if (!formula.includes('@')) return formula;
  const at = tokenize(formula).filter((t) => t.type === 'op' && t.text === '@').map((t) => t.start);
  const plain = at.reverse().reduce((f, i) => f.slice(0, i) + f.slice(i + 1), formula);
  return withIntersection(plain, isRange) === formula ? plain : formula;
}
