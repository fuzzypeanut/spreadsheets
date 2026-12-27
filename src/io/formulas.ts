// Formulas as Excel stores them in a file, and as the editor shows them.
import { tokenize, type Token } from '../engine/parser';
import { FUNCTIONS } from '../engine/functions/registry';
import { colToName, quoteSheet, type Rect } from '../engine/types';
import '../engine/evaluator';

/** Functions of Excel 2007 and earlier. Excel stores every later function with a prefix. */
const PLAIN = new Set(('ABS ACCRINT ACCRINTM ACOS ACOSH ADDRESS AMORDEGRC AMORLINC AND AREAS ASC ASIN ASINH ATAN ATAN2 ATANH AVEDEV AVERAGE AVERAGEA AVERAGEIF AVERAGEIFS ' +
  'BAHTTEXT BESSELI BESSELJ BESSELK BESSELY BETADIST BETAINV BIN2DEC BIN2HEX BIN2OCT BINOMDIST CEILING CELL CHAR CHIDIST CHIINV CHITEST CHOOSE CLEAN CODE COLUMN COLUMNS COMBIN COMPLEX ' +
  'CONCATENATE CONFIDENCE CONVERT CORREL COS COSH COUNT COUNTA COUNTBLANK COUNTIF COUNTIFS COVAR CRITBINOM CUMIPMT CUMPRINC DATE DATEDIF DATEVALUE DAY DAYS360 DB DDB DEC2BIN DEC2HEX DEC2OCT ' +
  'DEGREES DELTA DEVSQ DISC DOLLAR DOLLARDE DOLLARFR DURATION EDATE EFFECT EOMONTH ERF ERFC ERROR.TYPE EVEN EXACT EXP EXPONDIST FACT FACTDOUBLE FALSE FDIST FIND FINV FISHER FISHERINV FIXED ' +
  'FLOOR FORECAST FREQUENCY FTEST FV GAMMADIST GAMMAINV GAMMALN GCD GEOMEAN GESTEP GROWTH HARMEAN HEX2BIN HEX2DEC HEX2OCT HLOOKUP HOUR HYPERLINK HYPGEOMDIST IF IFERROR INDEX INDIRECT INFO INT ' +
  'INTERCEPT IPMT IRR ISBLANK ISERR ISERROR ISEVEN ISLOGICAL ISNA ISNONTEXT ISNUMBER ISODD ISPMT ISREF ISTEXT KURT LARGE LCM LEFT LEN LINEST LN LOG LOG10 LOGEST LOGINV LOGNORMDIST LOOKUP LOWER ' +
  'MATCH MAX MAXA MDETERM MEDIAN MID MIN MINA MINUTE MINVERSE MIRR MMULT MOD MODE MONTH MROUND MULTINOMIAL N NA NEGBINOMDIST NETWORKDAYS NOMINAL NORMDIST NORMINV NORMSDIST NORMSINV NOT NOW NPER ' +
  'NPV OCT2BIN OCT2DEC OCT2HEX ODD OFFSET OR PEARSON PERCENTILE PERCENTRANK PERMUT PI PMT POISSON POWER PPMT PROB PRODUCT PROPER PV QUARTILE QUOTIENT RADIANS RAND RANDBETWEEN RANK RATE REPLACE ' +
  'REPT RIGHT ROMAN ROUND ROUNDDOWN ROUNDUP ROW ROWS RSQ SEARCH SECOND SERIESSUM SIGN SIN SINH SKEW SLN SLOPE SMALL SQRT SQRTPI STANDARDIZE STDEV STDEVA STDEVP STDEVPA STEYX SUBSTITUTE SUBTOTAL ' +
  'SUM SUMIF SUMIFS SUMPRODUCT SUMSQ SUMX2MY2 SUMX2PY2 SUMXMY2 SYD T TAN TANH TDIST TEXT TIME TIMEVALUE TINV TODAY TRANSPOSE TREND TRIM TRIMMEAN TRUE TRUNC TTEST TYPE UPPER VALUE VAR VARA VARP ' +
  'VARPA VDB VLOOKUP WEEKDAY WEEKNUM WEIBULL WORKDAY XIRR XNPV YEAR YEARFRAC ZTEST').split(' '));
/** These newer functions have no prefix. */
const UNPREFIXED = new Set(['NETWORKDAYS.INTL', 'WORKDAY.INTL', 'ISO.CEILING']);
const WORKSHEET = new Set(['FILTER', 'SORT']);
/** Functions that Excel does not have. */
const FOREIGN = new Set(['SPLIT', 'ARRAYFORMULA']);

const nameOf = (t: Token) => (t.value as string).toUpperCase();
/** Index of the parenthesis that closes the one at `open`. */
function closing(toks: Token[], open: number): number {
  for (let i = open, depth = 0; i < toks.length; i++) {
    if (toks[i].type === 'lp') depth++;
    else if (toks[i].type === 'rp' && --depth === 0) return i;
  }
  return toks.length - 1;
}

/** Names that LET and LAMBDA define in a formula. */
function parameters(toks: Token[]): Set<string> {
  const out = new Set<string>();
  toks.forEach((t, i) => {
    if (t.type !== 'func' || !['LET', 'LAMBDA'].includes(nameOf(t))) return;
    const open = toks.findIndex((x, j) => j > i && x.type === 'lp');
    const end = closing(toks, open);
    let depth = 0, arg = 0, only: Token | null = null, count = 0;
    for (let j = open; j <= end; j++) {
      const x = toks[j];
      if (x.type === 'ws') continue;
      if (depth === 1 && x.type === 'comma') {
        if (count === 1 && only?.type === 'name' && (nameOf(t) === 'LAMBDA' || arg % 2 === 0)) out.add(nameOf(only));
        arg++;
        count = 0;
        continue;
      }
      if (x.type === 'lp') depth++;
      if (x.type === 'rp') depth--;
      if (j === open) continue;
      only = x;
      count++;
    }
  });
  return out;
}

export function toExcelFormula(f: string, foreign?: Set<string>): string {
  const toks = tokenize(f);
  const names = parameters(toks);
  const parts = toks.map((t) => {
    if (t.type === 'name') return names.has(nameOf(t)) ? '_xlpm.' + t.text : t.text;
    if (t.type !== 'func') return t.text;
    const name = nameOf(t);
    if (names.has(name)) return '_xlpm.' + t.text;
    if (FOREIGN.has(name)) foreign?.add(name);
    if (PLAIN.has(name) || UNPREFIXED.has(name) || FOREIGN.has(name) || !FUNCTIONS.has(name)) return t.text;
    return (WORKSHEET.has(name) ? '_xlfn._xlws.' : '_xlfn.') + t.text;
  });
  for (let i = toks.length - 1; i >= 0; i--) {
    if (toks[i].type !== 'op') continue;
    if (toks[i].text === '#' && i > 0) {
      parts[i - 1] = `_xlfn.ANCHORARRAY(${parts[i - 1]})`;
      parts[i] = '';
    } else if (toks[i].text === '@') {
      let from = i + 1;
      while (toks[from]?.type === 'ws') from++;
      const open = toks[from]?.type === 'func' ? toks.findIndex((x, j) => j > from && x.type === 'lp') : toks[from]?.type === 'lp' ? from : -1;
      const end = open < 0 ? from : closing(toks, open);
      parts[i] = '_xlfn.SINGLE(';
      if (end < parts.length) parts[end] += ')';
    }
  }
  return parts.join('');
}

/** Prefixes apply only to names, never to strings or sheet names. */
export function fromExcelFormula(f: string): string {
  f = f.replace(/^=/, '');
  if (!/_xl/i.test(f)) return f;
  const toks = tokenize(f);
  const parts = toks.map((t) => (t.type === 'func' || t.type === 'name' ? t.text.replace(/^(?:_(?:xlfn|xlws|xlpm|xleta)\.)+/i, '') : t.text));
  toks.forEach((t, i) => {
    if (t.type !== 'func') return;
    const special = /^_xlfn\.(SINGLE|ANCHORARRAY)$/i.exec(t.text)?.[1].toUpperCase();
    if (!special) return;
    const open = toks.findIndex((x, j) => j > i && x.type === 'lp'), end = closing(toks, open);
    const inside = toks.slice(open + 1, end).filter((x) => x.type !== 'ws');
    const plain = inside.length === 1 && (inside[0].type === 'ref' || inside[0].type === 'name');
    if (special === 'SINGLE') {
      parts[i] = '@';
      if (plain) parts[open] = parts[end] = '';
    } else if (plain && inside[0].type === 'ref') {
      parts[i] = parts[open] = '';
      parts[end] = '#';
    }
  });
  return parts.join('');
}

export function unknownFunctions(toks: Token[]): string[] {
  const unknown = toks.filter((t) => t.type === 'func' && !FUNCTIONS.has(nameOf(t))).map(nameOf);
  if (!unknown.length) return unknown;
  const names = parameters(toks);
  return unknown.filter((name) => !names.has(name));
}

/**
 * True when a formula reads another workbook, a DDE server or a service. A structured table reference
 * (Table1[Amount]) also uses brackets, but only directly after a name.
 */
export function readsExternalData(f: string): boolean {
  const brackets = /[|[]/.test(f);
  for (let i = 0; brackets && i < f.length; i++) {
    if (f[i] === '|') return true;
    if (f[i] === '"' || f[i] === "'") {
      // A doubled quote inside the text reads as two adjacent texts, which is the same here.
      const end = f.indexOf(f[i], i + 1);
      if (end < 0) return false;
      if (f[i] === "'" && f.slice(i, end).includes('[')) return true;
      i = end;
    } else if (f[i] === '[') {
      if (!/[\p{L}\p{N}_.\\]/u.test(f[i - 1] ?? '')) return true;
      i = bracketEnd(f, i);
    }
  }
  return /(WEBSERVICE|RTD|DDE|CALL|REGISTER\.ID|SQL\.REQUEST)\s*\(/i.test(f) &&
    tokenize(f).some((t) => t.type === 'func' && /^(?:_xlfn\.)?(WEBSERVICE|RTD|DDE|CALL|REGISTER\.ID|SQL\.REQUEST)$/i.test(t.text));
}

/** Position of the bracket that closes the one at `i`. An apostrophe escapes the next character. */
function bracketEnd(f: string, i: number): number {
  for (let depth = 0; i < f.length; i++) {
    if (f[i] === "'") i++;
    else if (f[i] === '[') depth++;
    else if (f[i] === ']' && --depth === 0) break;
  }
  return i;
}

// ---------------------------------------------------------------- tables

export interface Table {
  sheet: string;
  rect: Rect;
  headerRows: number;
  totalsRows: number;
  columns: string[];
}

/** Replace structured references by cell references. A reference that cannot be resolved stays as it is. */
export function resolveTables(f: string, tables: Map<string, Table>, at: { sheet: string; row: number }): string {
  if (!tables.size) return f;
  let out = '';
  for (let i = 0; i < f.length; ) {
    if (f[i] === '"' || f[i] === "'") {
      const end = f.indexOf(f[i], i + 1) + 1 || f.length;
      out += f.slice(i, end);
      i = end;
      continue;
    }
    const word = /[\p{L}\p{N}_.\\]/u.test(f[i]) ? /^[\p{L}\p{N}_.\\]+/u.exec(f.slice(i))![0] : '';
    if (!word) {
      out += f[i++];
      continue;
    }
    const table = tables.get(word.toLowerCase());
    const next = f[i + word.length];
    if (table && next !== '(' && next !== '!') {
      const end = next === '[' ? bracketEnd(f, i + word.length) + 1 : i + word.length;
      const ref = tableRef(f.slice(i + word.length, end), table, at);
      out += ref ?? f.slice(i, end);
      i = end;
      continue;
    }
    out += word;
    i += word.length;
  }
  return out;
}

function tableRef(spec: string, t: Table, at: { sheet: string; row: number }): string | null {
  const body = spec.slice(1, -1).trim();
  const items: string[] = [];
  let range = false;
  if (body.startsWith('[')) {
    for (let i = 0; i < body.length; i++) {
      if (body[i] === '[') {
        const end = bracketEnd(body, i);
        items.push(body.slice(i + 1, end));
        i = end;
      } else if (body[i] === ':') range = true;
    }
  } else if (body) items.push(body);
  const areas = items.filter((x) => x.startsWith('#')).map((x) => x.toLowerCase());
  const cols = items.filter((x) => !x.startsWith('#')).map((x) => {
    const name = x.replace(/'(.)/g, '$1').toLowerCase();
    return t.columns.findIndex((c) => c.toLowerCase() === name);
  });
  if (cols.includes(-1) || cols.length > 2 || (cols.length === 2 && !range)) return null;
  const first = t.rect.r1 + t.headerRows, last = t.rect.r2 - t.totalsRows;
  const rows: Record<string, [number, number]> = {
    '#all': [t.rect.r1, t.rect.r2], '#data': [first, last], '#headers': [t.rect.r1, first - 1], '#totals': [last + 1, t.rect.r2], '#this row': [at.row, at.row],
  };
  const spans = (areas.length ? areas : ['#data']).map((a) => rows[a]);
  if (spans.some((s) => !s || s[0] > s[1])) return null;
  const thisRow = areas.includes('#this row');
  if (thisRow && (at.row < first || at.row > last)) return null;
  const r1 = Math.min(...spans.map((s) => s[0])), r2 = Math.max(...spans.map((s) => s[1]));
  const c1 = cols.length ? t.rect.c1 + Math.min(...cols) : t.rect.c1, c2 = cols.length ? t.rect.c1 + Math.max(...cols) : t.rect.c2;
  const cell = (r: number, c: number) => `$${colToName(c)}${thisRow ? '' : '$'}${r + 1}`;
  const sheet = t.sheet.toLowerCase() === at.sheet.toLowerCase() ? '' : quoteSheet(t.sheet) + '!';
  return sheet + cell(r1, c1) + (r1 === r2 && c1 === c2 ? '' : ':' + cell(r2, c2));
}

/** Write the contents of names into a formula. LET and LAMBDA parameters hide names. Undefined when the result exceeds `max`. */
export function inlineNames(f: string, content: (name: string) => string | undefined, max: number): string | undefined {
  const toks = tokenize(f);
  if (!toks.some((t) => t.type === 'name')) return f;
  const names = parameters(toks);
  let out = '';
  for (const t of toks) {
    out += t.type === 'name' && !names.has(nameOf(t)) ? content(nameOf(t)) ?? t.text : t.text;
    if (out.length > max) return undefined;
  }
  return out;
}
