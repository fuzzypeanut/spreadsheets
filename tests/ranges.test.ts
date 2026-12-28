// Formulas that read the same or growing ranges share their work. The results must not show it.
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateAt, LIMITS } from '../src/engine/engine';
import { canFill, evaluate } from '../src/engine/evaluator';
import { parseFormula, shiftFormula, type Node } from '../src/engine/parser';
import { FUNCTIONS, toMatrix, type EvalHost } from '../src/engine/functions/registry';
import { isError, LimitError, RefValue, type Scalar } from '../src/engine/types';
import { exportXLSX } from '../src/io/xlsx';
import { files } from '../src/io/files';
import { chartData } from '../src/model/chartdata';
import { copyData, pasteOps, removeDuplicatesOps, selectionStats, sortOps } from '../src/model/commands';
import type { Cell, Chart, Op, Validation } from '../src/model/types';
import { whyInvalid } from '../src/model/rules';
import { Workbook } from '../src/model/workbook';
import { book, set, v, val } from './helpers';

const code = (x: Scalar) => (isError(x) ? x.code : x);
function random(seed: number) {
  return () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
}

/** The value of a formula from the values of the other cells, one cell after the other and without shared lists. */
function plainValue(wb: Workbook, sheetId: string, row: number, col: number): Scalar {
  const e = wb.engine;
  const host: EvalHost = {
    getCellValue: (s, r, c) => e.getCellValue(s, r, c), getCellFormula: (s, r, c) => e.getCellFormula(s, r, c), sheetIdByName: (n) => e.sheetIdByName(n), sheetNameById: (id) => e.sheetNameById(id),
    sheetIds: () => e.sheetIds(), usedBounds: (s) => e.usedBounds(s), resolveName: (n) => e.resolveName(n), now: () => e.now(),
  };
  const ctx = { host, sheetId, row, col };
  return toMatrix(evaluate(parseFormula(wb.sheet(sheetId).get(row, col)!.f!), ctx), ctx)[0][0] ?? 0;
}
function check(wb: Workbook, what: string) {
  const wrong: string[] = [];
  for (const s of wb.sheets) for (const [k, cell] of s.cells) {
    if (cell.f === undefined) continue;
    const row = Math.floor(k / 16384), col = k % 16384, value = code(wb.value(s.id, row, col)), plain = code(plainValue(wb, s.id, row, col));
    if (value !== plain && !(value === 0 && plain === 0)) wrong.push(`${s.name} row ${row + 1} column ${col + 1} =${cell.f}: ${value} instead of ${plain}`);
  }
  expect(wrong, what).toEqual([]);
}

const FORMULAS = [
  'SUM(A$1:A1)', 'SUM(B$1:C$90)', 'SUM(5,A$1:A1,B$1:B$90)', 'AVERAGE(A$1:A1)', 'MIN(A$2:A2)', 'MAX(A$1:B1)', 'COUNT(A$1:A1)', 'COUNTA(A$1:A1)', 'COUNTBLANK(A$1:A1)', 'MEDIAN(B$1:B1)', 'MEDIAN(B:B)', 'LARGE(B$1:B1,2)', 'SMALL(B$1:B$90,3)',
  'RANK(B1,B$1:B$90)', 'RANK(B1,B$1:B1,1)', 'RANK.AVG(B1,B$1:B$90)', 'PERCENTILE(B$1:B1,0.3)', 'QUARTILE(B$1:B$90,1)', 'PERCENTRANK(B$1:B$90,B1)', 'PERCENTILE.EXC(B$1:B$90,0.4)', 'SUBTOTAL(9,B$1:B1)', 'STDEV(B$1:B1)',
  'COUNTIF(A$1:A$90,A1)', 'COUNTIF(A$1:A1,A1)', 'COUNTIF(A$1:A$90,">"&B1)', 'COUNTIF(A$1:A$90,"<=4")', 'COUNTIF(A$1:A$90,"<>"&A1)', 'COUNTIF(A$1:A$90,"")', 'COUNTIF(A$1:A$90,"a*")', 'COUNTIF(A$1:B$90,3)', 'COUNTIFS(A$1:A$90,A1,B$1:B$90,">2")',
  'SUMIF(A$1:A$90,A1,B$1:B$90)', 'SUMIF(A$1:A1,A1,B$1:B1)', 'SUMIF(B$1:B$90,">"&B1)', 'SUMIFS(B$1:B$90,A$1:A$90,A1)', 'AVERAGEIF(A$1:A$90,A1,B$1:B$90)', 'MAXIFS(B$1:B$90,A$1:A$90,A1)', 'MATCH(A1,A$1:A$90,0)', 'MATCH(B1,B$1:B$90)', 'XMATCH(A1,A$1:A$90,0,-1)',
  'VLOOKUP(A1,A$1:C$90,3,FALSE)', 'VLOOKUP(B1,B:C,2)', 'XLOOKUP(A1,A$1:A$90,C$1:C$90)', 'XLOOKUP(B1,B$1:B$90,C$1:C$90,"none",-1)', 'SUM(Other!A$1:A1)', 'COUNTIF(Other!A:A,A1)',
];

describe('shared ranges', () => {
  it.each([1, 2, 3, 4, 5, 6])('gives the results of a plain calculation through random edits (%i)', (seed) => {
    const next = random(seed * 1009), int = (n: number) => Math.floor(next() * n), rows = 90;
    const value = (): Cell | null => {
      const x = next();
      return x < 0.6 ? { v: int(9) } : x < 0.7 ? { v: int(900) / 7 } : x < 0.78 ? { v: ['a', 'B', 'b', 'abc'][int(4)] } : x < 0.84 ? { v: ['3', ' 4 ', ''][int(3)] } : x < 0.88 ? { v: next() < 0.5 } : x < 0.89 ? { f: 'NA()' } : x < 0.93 ? { f: 'C' + (1 + int(rows)) + '*2' } : null;
    };
    const numbers = (): Cell | null => (next() < 0.9 ? { v: int(400) / 8 } : null);
    const wb = book({}, ['Data', 'Other']);
    const [data, other] = wb.sheets.map((s) => s.id);
    const ops: Op[] = [];
    for (let r = 0; r < rows; r++) {
      ops.push({ t: 'cell', s: data, r, c: 0, cell: value() }, { t: 'cell', s: data, r, c: 1, cell: numbers() }, { t: 'cell', s: data, r, c: 2, cell: numbers() }, { t: 'cell', s: other, r, c: 0, cell: value()?.f ? null : numbers() });
      for (let c = 0; c < 12; c++) ops.push({ t: 'cell', s: data, r, c: c + 4, cell: { f: shiftFormula(FORMULAS[(seed * 12 + c) % FORMULAS.length], r, 0) } });
    }
    wb.apply(ops);
    check(wb, 'after the first calculation');
    for (let step = 0; step < 12; step++) {
      const cell = (): Op => ({ t: 'cell', s: next() < 0.8 ? data : other, r: int(rows), c: 0, cell: next() < 0.5 ? numbers() : null });
      const kind = ['edit', 'remote', 'insert', 'delete', 'sort', 'undo', 'redo'][int(7)];
      if (kind === 'edit') wb.apply([cell(), { t: 'cell', s: data, r: int(rows), c: 1, cell: numbers() }]);
      else if (kind === 'remote') wb.applyRemote([cell(), cell()]);
      else if (kind === 'insert' || kind === 'delete') wb.apply([{ t: kind, s: data, axis: 'row', i: int(rows), n: 1 + int(2) }]);
      else if (kind === 'sort') wb.apply(sortOps(wb, data, { r1: 0, c1: 0, r2: rows - 1, c2: 2 }, [{ col: 1, asc: next() < 0.5 }]));
      else if (kind === 'undo') wb.undo();
      else wb.redo();
      check(wb, `step ${step}, ${kind}`);
    }
  });

  it('calculates 20,000 rows that all read the whole column', () => {
    const rows = 20_000, wb = Workbook.blank(), doc = wb.toJSON(), [sheet] = doc.sheets;
    sheet.meta.dims = { rows, cols: 26 };
    const numbers = Array.from({ length: rows }, (_, r) => (r * 48271) % 65521);
    sheet.cells = numbers.flatMap((n, r): [number, number, Cell][] => {
      const at = r + 1;
      return [[r, 0, { v: 'g' + (r % 40) }], [r, 1, { v: n }], [r, 2, { f: `B${at}*2` }], [r, 3, { f: `C${at}/SUM(C$1:C$${rows})` }], [r, 4, { f: `RANK(C${at},C$1:C$${rows})` }], [r, 5, { f: `COUNTIF(A$1:A$${rows},A${at})` }], [r, 6, { f: `SUM(C$1:C${at})` }], [r, 7, { f: `MEDIAN(C$1:C${at})` }]];
    });
    const t0 = performance.now();
    const big = Workbook.fromJSON(doc), id = big.sheets[0].id;
    expect(performance.now() - t0).toBeLessThan(30_000);
    expect(big.engine.limitedCount).toBe(0);
    const total = numbers.reduce((a, b) => a + b * 2, 0), sorted = [...numbers].sort((a, b) => b - a);
    let running = 0;
    const wrong: number[] = [];
    numbers.forEach((n, r) => {
      running += n * 2;
      const row = [n * 2 / total, sorted.indexOf(n) + 1, 500, running];
      if (row.some((x, i) => big.value(id, r, 3 + i) !== x)) wrong.push(r);
    });
    expect(wrong).toEqual([]);
    expect(big.value(id, rows - 1, 7)).toBe(sorted[rows / 2 - 1] + sorted[rows / 2]);
    big.apply([{ t: 'cell', s: id, r: 3, c: 10, cell: { v: 1 } }]);
    expect(big.lastStats!.evaluated).toBe(0);
    big.apply([{ t: 'cell', s: id, r: rows - 1, c: 0, cell: { v: 'new' } }]);
    expect(big.lastStats!.evaluated).toBe(rows);
    expect([big.value(id, rows - 1, 5), big.value(id, rows - 41, 5)]).toEqual([1, 499]);
  }, 60_000);
});

describe('cycles through ranges', () => {
  const circular = (cells: Record<string, string | number>, sheets?: string[]) => {
    const wb = book(cells, sheets);
    return Object.fromEntries(Object.entries(cells).filter(([, f]) => String(f).startsWith('=')).map(([a]) => [a, v(wb, a)]));
  };
  it('reports the cells in the cycle and calculates those outside it', () => {
    expect(circular({ A1: 1, A2: '=SUM(A1:A3)', A3: 2, B1: '=IFERROR(A2,"outside")', B2: '=SUM(A1,A3)' })).toEqual({ A2: '#REF!', B1: 'outside', B2: 3 });
    // The large range is made of blocks. A cell just outside one of them is not part of a cycle.
    expect(circular({ A1: 1, A65: '=SUM(A1:A64)', A100: '=SUM(A3:A98)', A99: '=A100+1' })).toEqual({ A65: 1, A100: 1, A99: 2 });
    expect(circular({ A1: 1, A65: '=SUM(A1:A64)+B1', B1: '=SUM(A33:A97)' })).toEqual({ A65: '#REF!', B1: '#REF!' });
  });
  it('follows other sheets, whole columns and whole rows', () => {
    expect(circular({ 'One!A1': '=SUM(Two!B:B)', 'Two!B7': '=COUNT(One!A1:C3)', 'One!D1': '=SUM(Two!C:C)' }, ['One', 'Two'])).toEqual({ 'One!A1': '#REF!', 'Two!B7': '#REF!', 'One!D1': 0 });
    expect(circular({ C5: '=SUM(C:C)', D5: '=SUM(E:F)', G9: '=SUM(9:9)' })).toEqual({ C5: '#REF!', D5: 0, G9: '#REF!' });
  });
  it('gives the same results when INDIRECT reads a cycle, in any order of the cells', () => {
    // SUMIF ignores errors, so C1 has a number until the cycle is found.
    const cells = { A1: '=INDIRECT("C1")', A2: '=INDIRECT("F1")+1', C1: '=SUMIF(D1:D2,"a")+B1', D1: '=E1+1', E1: '=C1*2', F1: '=C1+1', G1: '=SUM(F1:F3)', H1: '=B1+1', B1: 5 };
    const names = Object.keys(cells) as (keyof typeof cells)[], expected = ['#REF!', '#REF!', '#REF!', '#REF!', '#REF!', '#REF!', '#REF!', 6, 5];
    for (const order of [names, [...names].reverse(), [...names.slice(4), ...names.slice(0, 4)]]) {
      const wb = book(Object.fromEntries(order.map((k) => [k, cells[k]])));
      expect(names.map((k) => v(wb, k))).toEqual(expected);
      for (const k of order) set(wb, k, cells[k]);
      expect(names.map((k) => v(wb, k))).toEqual(expected);
      set(wb, 'D1', 1);
      expect(names.map((k) => v(wb, k))).toEqual([5, 7, 5, 1, 10, 6, 6, 6, 5]);
    }
  });
  it('removes the array of a formula that becomes part of a cycle', () => {
    const wb = book({ A1: '=C1:C3', B2: '=SUM(A1:A3)', C1: 1, C2: 2, C3: 3 });
    expect(['A1', 'A3', 'B2'].map((k) => v(wb, k))).toEqual([1, 3, 6]);
    set(wb, 'C2', '=A1');
    expect(['A1', 'A2', 'A3', 'B2', 'C2'].map((k) => v(wb, k))).toEqual(['#REF!', null, null, '#REF!', '#REF!']);
    set(wb, 'C2', 5);
    expect(['A1', 'A2', 'A3', 'B2'].map((k) => v(wb, k))).toEqual([1, 5, 3, 9]);
  });
  it('finds a cycle that an inserted row closes, and forgets it after undo', () => {
    const wb = book({ A1: 1, A2: 2, A3: 3, B1: '=SUM(A1:A3)' });
    wb.apply([{ t: 'insert', s: wb.sheets[0].id, axis: 'row', i: 1, n: 1 }]);
    set(wb, 'A2', '=B1');
    expect([v(wb, 'A2'), v(wb, 'B1')]).toEqual(['#REF!', '#REF!']);
    wb.undo();
    expect(v(wb, 'B1')).toBe(6);
  });
});

describe('functions that read more than the range in the formula', () => {
  const cells = { A1: 1, A2: 2, A3: 1, B1: 10, B2: 20, B3: 30, D1: 1, E1: 2, F1: 1, D2: 5, E2: 6, F2: 7 };
  const check = (formulas: Record<string, string>, expected: Record<string, unknown>, edits: [string, number][], after: Record<string, unknown>) => {
    const wb = book({ ...cells, ...formulas }), names = Object.keys(formulas), values = (w: Workbook) => Object.fromEntries(names.map((k) => [k, v(w, k)]));
    expect(values(wb)).toEqual(expected);
    for (const [k, x] of edits) set(wb, k, x);
    expect(values(wb)).toEqual(after);
    expect(values(Workbook.fromJSON(wb.toJSON()))).toEqual(after);
  };
  it('follow the cells below and beside a shorter sum range', () => {
    check({ H1: '=SUMIF(A1:A3,1,B1)', H2: '=AVERAGEIF(A1:A3,1,B1)', H3: '=SUMIFS(B1,A1:A3,1)', H4: '=AVERAGEIFS(B1,A1:A3,1)', H5: '=MAXIFS(B1,A1:A3,1)', H6: '=MINIFS(B2,A2:A3,1)', H7: '=SUMIF(D1:F1,1,D2)', H8: '=SUMIF(A:A,1,B1)', H9: '=H1+1' },
      { H1: 40, H2: 20, H3: 40, H4: 20, H5: 30, H6: 30, H7: 12, H8: 40, H9: 41 }, [['B3', 50], ['F2', 8]],
      { H1: 60, H2: 30, H3: 60, H4: 30, H5: 50, H6: 50, H7: 13, H8: 60, H9: 61 });
  });
  it('follow them when the size is only known during the calculation', () => {
    check({ H1: '=LET(x,B1,SUMIF(A1:A3,1,x))', H2: '=SUM(B1:INDEX(A1:C3,3,2))', H3: '=SUM(D1:INDEX(F1:F2,2))', H4: '=H1+H3' },
      { H1: 40, H2: 60, H3: 22, H4: 62 }, [['B3', 50], ['E2', 16]], { H1: 60, H2: 80, H3: 32, H4: 92 });
  });
  it('follow a named cell, and refuse a short result range of XLOOKUP', () => {
    const wb = book({ ...cells, H1: '=XLOOKUP(2,D1:F1,D2)', H2: '=XLOOKUP(2,D1:F1,D2:F2)' });
    expect([v(wb, 'H1'), v(wb, 'H2')]).toEqual(['#VALUE!', 6]);
    wb.apply([{ t: 'name', name: 'FIRST', def: { name: 'FIRST', sheetId: wb.sheets[0].id, rect: { r1: 0, c1: 1, r2: 0, c2: 1 } } }]);
    set(wb, 'H3', '=SUMIF(A1:A3,1,FIRST)');
    set(wb, 'B3', 50);
    expect(v(wb, 'H3')).toBe(60);
  });
  it('report a cycle through the cells below', () => {
    const wb = book({ ...cells, B2: '=SUMIF(A1:A3,2,B1)', B4: '=SUMIF(A1:A3,1,B1)' });
    expect([v(wb, 'B2'), v(wb, 'B4')]).toEqual(['#REF!', 40]);
  });
});

describe('whole columns', () => {
  it('end at the last used row, also when an array spills further after they were read', () => {
    const cells = { A1: 1, A2: 2, B1: '=COUNTIF(A:A,"<>1")', B2: '=XLOOKUP(2,A:A,D1:D3,"none")', B3: '=SUMPRODUCT((A:A=0)*1)', B4: '=COUNTIFS(A:A,"<>1",A:A,"<>2")', B5: '=COUNTIF(A:A,2)', B6: '=B1+1', F1: '=SEQUENCE(E1)', E1: 9, D1: 'a', D2: 'b', D3: 'c' };
    const names = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6'], values = (wb: Workbook) => names.map((k) => v(wb, k));
    for (const order of [Object.keys(cells), Object.keys(cells).reverse()]) {
      const wb = book(Object.fromEntries(order.map((k) => [k, cells[k as keyof typeof cells]])));
      expect(values(wb)).toEqual([8, '#VALUE!', 7, 7, 1, 9]);
      set(wb, 'E1', 3);
      expect(values(wb)).toEqual([5, '#VALUE!', 4, 4, 1, 6]);
      set(wb, 'E1', 20);
      expect(values(wb)).toEqual([19, '#VALUE!', 18, 18, 1, 20]);
      expect(values(Workbook.fromJSON(wb.toJSON()))).toEqual(values(wb));
    }
  });
});

describe('an array that reads a whole column', () => {
  it('keeps its length when it is calculated again', () => {
    const wb = book({ A1: 1, A2: 2, A3: 3, C3: '=A:A*1' });
    const bottom = () => [v(wb, 'C3'), v(wb, 'C5'), v(wb, 'C6')];
    expect(bottom()).toEqual([1, 3, null]);
    for (const x of [4, 5, 6]) {
      set(wb, 'A1', x);
      expect(bottom()).toEqual([x, 3, null]);
    }
  });
});

describe('formulas with OFFSET or INDIRECT', () => {
  it('follow a cell that changes after an array has spilled', () => {
    const wb = book({ A1: '=INDIRECT("C1")+1', A2: '=OFFSET(C1,0,0)*2', B1: '=A1+A2', C1: '=COUNTIF(D:D,"<>1")', D1: 1, F1: '=SEQUENCE(E1)', E1: 9 });
    expect(['C1', 'A1', 'A2', 'B1'].map((k) => v(wb, k))).toEqual([8, 9, 16, 25]);
    set(wb, 'E1', 20);
    expect(['C1', 'A1', 'A2', 'B1'].map((k) => v(wb, k))).toEqual([19, 20, 38, 58]);
  });
});

describe('long chains that only a calculation finds', () => {
  const rows = 5000;
  const chain = (f: (r: number) => string, more: Record<string, string> = {}) => book({ ...Object.fromEntries(Array.from({ length: rows }, (_, i) => ['D' + (i + 1), f(i + 1)])), ...more });
  it('calculates them to the end', () => {
    // OFFSET and INDIRECT name their cells only when they are calculated.
    const wb = chain((r) => (r === 1 ? '=1' : `=OFFSET(A$1,${r - 2},3)+1`), { A9: `=INDIRECT("D${rows}")*2`, F9: `=SUM(OFFSET(A1,0,3,${rows},1))` });
    expect([v(wb, 'D' + rows), v(wb, 'A9'), v(wb, 'F9')]).toEqual([rows, rows * 2, (rows * (rows + 1)) / 2]);
    set(wb, 'D1', 11);
    expect([v(wb, 'D' + rows), v(wb, 'A9')]).toEqual([rows + 10, (rows + 10) * 2]);
  });
  it('calculates them from the other end, and with ordinary references', () => {
    const wb = chain((r) => (r === rows ? '=1' : `=OFFSET(A$1,${r},3)+1`), { ...Object.fromEntries(Array.from({ length: rows }, (_, i) => ['E' + (i + 1), i ? `=E${i}+1` : '=D1'])), A1: `=INDIRECT("E${rows}")` });
    expect([v(wb, 'D1'), v(wb, 'E' + rows), v(wb, 'A1')]).toEqual([rows, rows * 2 - 1, rows * 2 - 1]);
  });
  it('reports a cycle', () => {
    const wb = chain((r) => `=OFFSET(A$1,${r === 1 ? rows - 1 : r - 2},3)+1`, { A9: '=1+1' });
    expect([v(wb, 'D1'), v(wb, 'D2500'), v(wb, 'D' + rows), v(wb, 'A9')]).toEqual(['#REF!', '#REF!', '#REF!', 2]);
  });
});

describe('a workbook that is too expensive', () => {
  const normal = { ...LIMITS };
  afterEach(() => void Object.assign(LIMITS, normal));
  /** Every formula multiplies a whole column, which nothing can share. The rows after `expensive` are cheap. */
  const heavy = (expensive: number, rows = 1000) => {
    const doc = Workbook.blank().toJSON(), [s] = doc.sheets;
    s.meta.dims = { rows, cols: 26 };
    s.cells = [];
    for (let r = 0; r < rows; r++) s.cells.push([r, 0, { v: r % 10 }], [r, 1, { f: r < expensive ? `SUMPRODUCT((A$1:A$${rows}=A${r + 1})*1)` : 'A1+1' }]);
    s.cells.push([0, 2, { f: 'B1+1' }], [1, 2, { f: `B${expensive}+1` }], [2, 2, { f: `IFERROR(B${expensive},"none")` }], [3, 2, { f: 'COUNT(A:A)' }]);
    return Workbook.fromJSON(doc);
  };
  const values = (wb: Workbook) => Array.from({ length: 800 }, (_, r) => code(wb.value(wb.sheets[0].id, r, 1)));

  it('shows the error in the formulas after the limit and calculates everything else, also after an edit and in the file', async () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id;
    const first = values(wb), limited = first.filter((x) => x === '#NUM!').length;
    // Two more formulas read one of them.
    expect(wb.engine.limitedCount).toBe(limited + 2);
    expect(limited).toBeGreaterThan(100);
    expect(limited).toBeLessThan(750);
    expect(first.slice(0, 800 - limited).every((x) => x === 100)).toBe(true);
    expect(first.slice(800 - limited).every((x) => x === '#NUM!')).toBe(true);
    expect([v(wb, 'B801'), v(wb, 'C1'), v(wb, 'C2'), v(wb, 'C3'), v(wb, 'C4')]).toEqual([1, 101, '#NUM!', '#NUM!', 1000]);
    expect(wb.value(s, 1, 2)).toBeInstanceOf(LimitError);

    // An edit elsewhere starts nothing. One in the data leads to the same formulas as opening the file again.
    wb.apply([{ t: 'cell', s, r: 0, c: 9, cell: { v: 1 } }]);
    expect(wb.lastStats?.evaluated).toBe(0);
    wb.apply([{ t: 'cell', s, r: 4, c: 1, cell: null }, { t: 'cell', s, r: 9, c: 0, cell: { v: 0 } }]);
    expect(values(wb)).toEqual(values(Workbook.fromJSON(wb.toJSON())));

    // The error must not replace a formula, and exports mention it.
    const clip = copyData(wb, s, { r1: 1, c1: 2, r2: 1, c2: 2 });
    expect(pasteOps(wb, s, { r1: 1, c1: 2, r2: 1, c2: 2 }, clip, 'values')).toEqual([]);
    expect(pasteOps(wb, s, { r1: 5, c1: 5, r2: 5, c2: 5 }, clip, 'all')).toHaveLength(1);
    expect((await exportXLSX(wb)).report.lost.join()).toContain('not calculated');
    expect((await files.exportWorkbook(wb, 'csv')).report.lost.join()).toContain('not calculated');

    // With fewer formulas everything is calculated again.
    wb.apply(Array.from({ length: 750 }, (_, i): Op => ({ t: 'cell', s, r: i + 10, c: 1, cell: null })));
    expect([wb.engine.limitedCount, v(wb, 'B800'), v(wb, 'C2')]).toEqual([0, 99, 100]);
    expect((await files.exportWorkbook(wb, 'csv')).report.lost.join()).not.toContain('not calculated');
  });

  it('calculates the first formulas when there are too many different ranges, also after an edit and in the file', () => {
    LIMITS.links = 300;
    const wb = book({ A1: 1, A2: 2, A3: 3, A50: 4, ...Object.fromEntries(Array.from({ length: 80 }, (_, i) => ['B' + (i + 1), `=SUM(A${i + 2}:A${200 + i * 3})`])), C1: '=COUNT(B1:B80)', C2: '=SUM(A1:A2)' }), s = wb.sheets[0].id;
    const all = (w: Workbook) => Array.from({ length: 80 }, (_, r) => code(w.value(s, r, 1)));
    const limited = all(wb).filter((x) => x === '#NUM!').length;
    expect(wb.engine.limitedCount).toBe(limited + 1);
    expect(limited).toBeGreaterThan(10);
    expect(limited).toBeLessThan(75);
    expect(all(wb).slice(0, 4)).toEqual([9, 7, 4, 4]);
    expect([v(wb, 'C1'), v(wb, 'C2')]).toEqual(['#NUM!', 3]);
    wb.apply([{ t: 'cell', s, r: 2, c: 1, cell: null }, { t: 'cell', s, r: 49, c: 0, cell: { v: 10 } }]);
    expect(all(wb)).toEqual(all(Workbook.fromJSON(wb.toJSON())));
    wb.apply(Array.from({ length: 70 }, (_, i): Op => ({ t: 'cell', s, r: i + 5, c: 1, cell: null })));
    expect([wb.engine.limitedCount, v(wb, 'B80')]).toEqual([0, 0]);
  });

  it('shows the result through INDIRECT when the limit was shared out later', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id, limited = values(wb).filter((x) => x === '#NUM!').length;
    for (const w of [wb, Workbook.fromJSON(wb.toJSON())]) {
      w.apply([{ t: 'cell', s, r: 0, c: 5, cell: { f: `INDIRECT("B${800 - limited}")+1` } }, { t: 'cell', s, r: 1, c: 5, cell: { f: 'INDIRECT("B800")' } }]);
      for (const x of [w, Workbook.fromJSON(w.toJSON())]) expect([x.engine.limitedCount, v(x, 'F1'), v(x, 'F2')]).toEqual([limited + 3, 101, '#NUM!']);
    }
  });
  it('keeps the results when there is no room for shared lists', () => {
    LIMITS.shared = 0;
    const wb = book({ A1: 3, A2: 1, A3: 3, ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['B' + (i + 1), `=SUM(A$1:A${i + 1})+COUNTIF(A$1:A$9,3)*100+MEDIAN(A$1:A$9)`])) });
    expect([v(wb, 'B1'), v(wb, 'B9')]).toEqual([206, 210]);
  });

  // B1 has a result and B800 has none.
  const HIDING = {
    IFERROR: 'IFERROR(B800,0)', IFNA: 'IFNA(B800,0)', ISERROR: 'ISERROR(B800)', ISERR: 'ISERR(B800)', ISNA: 'ISNA(B800)', ISNUMBER: 'ISNUMBER(B800)', ISTEXT: 'ISTEXT(B800)', ISBLANK: 'ISBLANK(B800)',
    'ERROR.TYPE': 'ERROR.TYPE(B800)', TYPE: 'TYPE(B800)', IF: 'IF(ISERROR(B800),1,2)', SWITCH: 'SWITCH(1,1,IFERROR(B800,0),2)', COUNT: 'COUNT(B1:B800)', COUNTA: 'COUNTA(B1:B800)', COUNTBLANK: 'COUNTBLANK(B1:B800)',
    COUNTIF: 'COUNTIF(B1:B800,">0")', 'COUNTIF error': 'COUNTIF(B1:B800,"#NUM!")', COUNTIFS: 'COUNTIFS(B1:B800,">0",A1:A800,">0")', SUMIF: 'SUMIF(B1:B800,">0")', 'SUMIF target': 'IFERROR(SUMIF(A1:A800,9,B1:B800),0)',
    SUMIFS: 'SUMIFS(A1:A800,B1:B800,">0")', AVERAGEIF: 'AVERAGEIF(B1:B800,">0")', MAXIFS: 'MAXIFS(A1:A800,B1:B800,">0")', AGGREGATE: 'AGGREGATE(9,6,B1:B800)', SUBTOTAL: 'IFERROR(SUBTOTAL(9,B1:B800),0)',
    'COUNT cell': 'COUNT(B800)', 'COUNTIF cell': 'COUNTIF(B800,">0")', 'SUMIF cell': 'SUMIF(B800,">0")', 'AVERAGEIF cell': 'AVERAGEIF(B800,">0")', 'AGGREGATE cell': 'AGGREGATE(9,6,B800)', 'IFERROR range': 'SUM(IFERROR(B1:B800,0))', 'ISERROR range': 'SUM(ISERROR(B1:B800)*1)',
    SUM: 'IFERROR(SUM(B1:B800),0)', MEDIAN: 'IFERROR(MEDIAN(B1:B800),0)', SUMPRODUCT: 'SUMPRODUCT(ISERROR(B1:B800)*1)', MATCH: 'IFERROR(MATCH(7,B1:B800,0),0)', 'MATCH sorted': 'IFERROR(MATCH(1000,B1:B800),0)',
    VLOOKUP: 'IFERROR(VLOOKUP(7,B1:C800,1,FALSE),0)', 'VLOOKUP result': 'IFERROR(VLOOKUP(800,D1:E800,2,FALSE),0)', XLOOKUP: 'XLOOKUP(7,B1:B800,A1:A800,"none")', LOOKUP: 'IFERROR(LOOKUP(1000,B1:B800),0)', INDEX: 'IFERROR(INDEX(B1:B800,800),0)',
    FILTER: 'IFERROR(FILTER(B790:B800,B790:B800>0),0)', SORT: 'IFERROR(SORT(B790:B800),0)', array: 'IFERROR(B790:B800*1,0)', INDIRECT: 'IFERROR(INDIRECT("B800"),0)', OFFSET: 'COUNT(OFFSET(B1,0,0,800,1))',
    LET: 'LET(x,B800,IFERROR(x,0))', MAP: 'SUM(MAP(B790:B800,LAMBDA(x,IFERROR(x,0))))', REDUCE: 'REDUCE(0,B790:B800,LAMBDA(t,x,t+IFERROR(x,0)))', name: 'IFERROR(LAST,0)', 'whole column': 'COUNT(B:B)', 'spill operator': 'IFERROR(B800#,0)',
  };
  it('does not let a function hide that a cell has no result, until it has one', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id, names = Object.keys(HIDING);
    const ops: Op[] = Array.from({ length: 800 }, (_, r) => [{ t: 'cell', s, r, c: 3, cell: { v: r + 1 } }, { t: 'cell', s, r, c: 4, cell: r === 799 ? { f: 'B800' } : { v: 1 } }] as Op[]).flat();
    wb.apply([...ops, { t: 'name', name: 'LAST', def: { name: 'LAST', sheetId: s, rect: { r1: 799, c1: 1, r2: 799, c2: 1 } } }]);
    // Each in its own row with free cells below, and each read by a formula that hides errors again.
    wb.apply(names.flatMap((n, i): Op[] => [{ t: 'cell', s, r: i * 20, c: 7, cell: { f: HIDING[n as keyof typeof HIDING] } }, { t: 'cell', s, r: i * 20, c: 12, cell: { f: `IFERROR(H${i * 20 + 1},"hidden")` } }]));
    const all = (w: Workbook) => names.map((n, i) => [n, w.value(s, i * 20, 7) instanceof LimitError, w.value(s, i * 20, 12) instanceof LimitError]);
    expect(all(wb)).toEqual(names.map((n) => [n, true, true]));
    // The notice counts them, and their values cannot be pasted.
    const numbers = [...wb.sheets[0].cells.keys()].filter((k) => wb.value(s, Math.floor(k / 16384), k % 16384) instanceof LimitError).length;
    expect(wb.engine.limitedCount).toBe(numbers);
    for (let i = 0; i < names.length; i++) for (const c of [7, 12]) {
      const at = { r1: i * 20, c1: c, r2: i * 20, c2: c };
      expect(pasteOps(wb, s, at, copyData(wb, s, at), 'values')).toEqual([]);
    }
    expect(all(Workbook.fromJSON(wb.toJSON()))).toEqual(names.map((n) => [n, true, true]));
    // Without the expensive formulas in between, the last one is calculated.
    wb.apply(Array.from({ length: 780 }, (_, i): Op => ({ t: 'cell', s, r: i + 5, c: 1, cell: { v: 100 } })));
    expect(wb.engine.limitedCount).toBe(0);
    expect(all(wb)).toEqual(names.map((n) => [n, false, false]));
    expect(code(wb.value(s, 0, 7))).toBe(100);
  });

  it('does not hide it in the lists that many formulas share', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id;
    const lists = ['SUM(B$1:B$800)', 'MAX(B$1:B$800)', 'COUNT(B$1:B$800)', 'COUNTIF(B$1:B$800,100)', 'COUNTIF(B$1:B$800,">5")', 'COUNTIF(B$1:B$800,"<>x")', 'MEDIAN(B$1:B$800)', 'RANK(100,B$1:B$800)', 'MATCH(100,B$1:B$800,0)', 'MATCH(7,B$1:B$800,0)', 'SUMIF(B$1:B$800,100,A$1:A$800)'];
    wb.apply(Array.from({ length: 12 }, (_, r) => lists.map((f, i): Op => ({ t: 'cell', s, r, c: 7 + i, cell: { f: `IFERROR(${f},0)` } }))).flat());
    // Shorter ranges with the same start use the same lists.
    wb.apply(lists.map((f, i): Op => ({ t: 'cell', s, r: 20, c: 7 + i, cell: { f: `IFERROR(${f.replaceAll('800', '9')},0)` } })));
    const marked = (r: number) => lists.map((_, i) => wb.value(s, r, 7 + i) instanceof LimitError);
    for (const r of [0, 5, 11]) expect(marked(r)).toEqual(lists.map(() => true));
    expect(marked(20)).toEqual(lists.map(() => false));
    wb.apply(Array.from({ length: 790 }, (_, i): Op => ({ t: 'cell', s, r: i + 10, c: 1, cell: { v: 100 } })));
    for (const r of [0, 5, 11, 20]) expect(marked(r)).toEqual(lists.map(() => false));
    expect([wb.engine.limitedCount, v(wb, 'H1'), v(wb, 'J1')]).toEqual([0, 80_000, 800]);
  });

  it('does not hide that one formula is too large on its own', () => {
    const large = ['SEQUENCE(2000,2000)', 'MAKEARRAY(1500,1500,LAMBDA(a,b,1))', 'MMULT(SEQUENCE(400,400),SEQUENCE(400,400))', 'RANDARRAY(2000,2000)', 'EXPAND(1,2000,2000,0)', 'SEQUENCE(1,2000)*SEQUENCE(2000)', 'ROUND(SEQUENCE(1,2000),SEQUENCE(2000))',
      'VSTACK(SEQUENCE(1,2000),SEQUENCE(1000))', 'REDUCE(0,SEQUENCE(1100),LAMBDA(t,x,t+SUM(MAP(SEQUENCE(1000),LAMBDA(y,y)))))'];
    const around = [(f: string) => `IFERROR(${f},"hidden")`, (f: string) => `ISERROR(${f})`, (f: string) => `COUNT(${f})`, (f: string) => `IFERROR(SUM(${f}),0)`, (f: string) => `AGGREGATE(9,6,${f})`];
    for (const f of large) {
      const wb = book({ ...Object.fromEntries(around.map((g, i) => ['A' + (i + 1), '=' + g(f)])), B1: '=IFERROR(A1,0)' }), s = wb.sheets[0].id, keys = ['A1', 'A2', 'A3', 'A4', 'A5', 'B1'];
      expect([f, ...keys.map((k) => val(wb, k) instanceof LimitError)]).toEqual([f, ...keys.map(() => true)]);
      expect(wb.engine.limitedCount).toBe(6);
      const at = { r1: 0, c1: 0, r2: 4, c2: 0 };
      expect(pasteOps(wb, s, at, copyData(wb, s, at), 'values')).toEqual([]);
      for (let i = 1; i < 6; i++) set(wb, 'A' + i, '=SUM(SEQUENCE(3))');
      expect([wb.engine.limitedCount, v(wb, 'B1')]).toEqual([0, 6]);
    }
  }, 60_000);

  it('calculates formulas that do not need the cell without a result', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800);
    for (const [k, f] of Object.entries({ F1: '=IF(FALSE,B800,1)', F2: '=IFERROR(B1,B800)', F3: '=COUNT(B1:B2)', F4: '=ROWS(B1:B800)', F5: '=INDEX(B1:B800,2)', F6: '=SUMIF(D1:D800,1,B1:B800)', F7: '=SUM(C10:C800)', F8: '=CHOOSE(1,5,B800)' })) set(wb, k, f);
    set(wb, 'D2', 1);
    expect(['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'].map((k) => v(wb, k))).toEqual([1, 100, 2, 800, 100, 100, 0, 5]);
  });

  it('marks what reads the empty cells of an array without a result', () => {
    Object.assign(LIMITS, { reads: 300_000, formula: 0 });
    const data = Object.fromEntries(Array.from({ length: 400 }, (_, i) => ['A' + (i + 1), i % 5]));
    // The array has 3 rows. It needs too many cells as long as D1 is 400.
    const wb = book({ ...data, D1: 400, F1: '=TAKE(MAP(SEQUENCE(D1),LAMBDA(x,SUMPRODUCT((A1:A400=x)*1))),3)', H1: '=SUM(F2:F9)', H2: '=F3', H3: '=COUNTA(E2:G2)', H4: '=IFERROR(F2+1,0)', H5: '=SUM(A1:A400)', H6: '=COUNT(F1:F9)', H7: '=H1+1', J1: '=ROWS(F1:F9)' });
    const keys = ['F1', 'H1', 'H2', 'H3', 'H4', 'H6', 'H7'], missing = (w: Workbook) => keys.map((k) => val(w, k) instanceof LimitError);
    expect(missing(wb)).toEqual(keys.map(() => true));
    expect([v(wb, 'H5'), v(wb, 'J1')]).toEqual([800, 9]);
    expect(missing(Workbook.fromJSON(wb.toJSON()))).toEqual(keys.map(() => true));
    set(wb, 'D1', 4);
    expect(keys.map((k) => v(wb, k))).toEqual([80, 160, 80, 1, 81, 3, 161]);
    set(wb, 'D1', 400);
    expect(missing(wb)).toEqual(keys.map(() => true));
  });

  const missing = (w: Workbook, ...keys: string[]) => keys.filter((k) => val(w, k) instanceof LimitError);

  it('calculates what reads only filled cells beside an array without a result', () => {
    const wide = book({ A1: '=SEQUENCE(2000,2000)', C1: 5, C2: 6, E1: '=SUM(C1:C2)', E2: '=SUM(B1:C2)', E3: '=SUM(C:C)', E4: '=SUM(A5:A9)', E5: '=COUNT(1:1)' });
    expect([missing(wide, 'A1', 'E1', 'E2', 'E3', 'E4', 'E5'), v(wide, 'E1')]).toEqual([['A1', 'E2', 'E4', 'E5'], 11]);
    Object.assign(LIMITS, { reads: 300, formula: 0 });
    const one = book({ C1: '=LET(x,SUMPRODUCT((A1:A400=1)*1),x+1)', E1: 1, E2: 2, E3: 3, E4: 4, G1: '=SUM(E1:E4)', G2: '=SUM(E1:E9)', G3: '=C1+1' });
    expect([missing(one, 'C1', 'G1', 'G2', 'G3'), v(one, 'G1'), v(one, 'G2')]).toEqual([['C1', 'G3'], 10, 10]);
  });

  it('calculates the totals beside a column of names without results', () => {
    Object.assign(LIMITS, { reads: 40_000, formula: 0 });
    // A table right beside them, with one blank cell, and with an empty column between.
    for (const [between, blank] of [[true], [true, 500], [false], [false, 500]] as [boolean, number?][]) {
      const n = 1000, cells: Record<string, string | number> = {};
      for (let r = 1; r <= n; r++) {
        Object.assign(cells, { ['A' + r]: r % 7, ['B' + r]: r % 50, ['C' + r]: `=LET(x,SUMIF(A$1:A$${n},"<"&A${r}*B${r},B$1:B$${n}),IF(x>5,x,0))`, ['F' + r]: `=SUM(E$1:E${r})` });
        if (r !== blank) Object.assign(cells, between ? { ['D' + r]: 1 } : {}, { ['E' + r]: 2 });
      }
      const wb = book(cells), rows = Array.from({ length: n }, (_, i) => i + 1);
      expect(missing(wb, ...rows.map((r) => 'C' + r)).length).toBeGreaterThan(100);
      expect(rows.filter((r) => v(wb, 'F' + r) !== 2 * (blank && r >= blank ? r - 1 : r))).toEqual([]);
      expect(wb.engine.uncalculated(wb.sheets[0].id, { r1: 0, c1: 3, r2: n - 1, c2: 4 })).toBe(false);
    }
  });

  it('follows the empty cells that an array could fill', () => {
    Object.assign(LIMITS, { reads: 300, formula: 0 });
    // An array could fill B1:C1 and what is below them.
    const wb = book({ A1: '=SUMPRODUCT((F1:F400=1)*1)+{1,2,3}', B1: 1, B2: 2, B3: 3, D1: '=SUM(B1:B3)', D2: '=SUM(B1:C1)', D3: '=SUM(A2:A3)' });
    expect(missing(wb, 'D1', 'D2', 'D3')).toEqual(['D3']);
    set(wb, 'B1', null);
    expect(missing(wb, 'D1', 'D2', 'D3')).toEqual(['D1', 'D2', 'D3']);
    set(wb, 'B1', 4);
    expect([missing(wb, 'D1', 'D2', 'D3'), v(wb, 'D1'), v(wb, 'D2')]).toEqual([['D3'], 9, 4]);
    set(wb, 'A2', 7);
    expect([missing(wb, 'D1', 'D2', 'D3'), v(wb, 'D3')]).toEqual([[], 7]);
    set(wb, 'A2', null);
    expect(missing(Workbook.fromJSON(wb.toJSON()), 'D1', 'D2', 'D3')).toEqual(['D3']);
    expect(missing(wb, 'D1', 'D2', 'D3')).toEqual(['D3']);
  });

  it('knows from the row whether INDEX could give a whole column', () => {
    Object.assign(LIMITS, { reads: 300, formula: 0 });
    const wb = book({ A1: '=INDEX(F1:F400*1,H1,1)', H1: 2, F1: 5, F2: 6, C1: '=SUM(A2:A9)' });
    expect(missing(wb, 'A1', 'C1')).toEqual(['A1']);
    set(wb, 'H1', 0);
    expect(missing(wb, 'A1', 'C1')).toEqual(['A1', 'C1']);
    set(wb, 'H1', 3);
    expect(missing(wb, 'A1', 'C1')).toEqual(['A1']);
  });

  it('says why a rule could not be checked', () => {
    Object.assign(LIMITS, { reads: 300, formula: 0 });
    const wb = book({ A1: '=SUMPRODUCT((F1:F400=1)*1)', B1: 3 }), sheet = wb.sheets[0];
    const why = (f: string, help?: string) => whyInvalid(wb, sheet, { id: 'r', type: 'formula', values: [f], ranges: [{ r1: 0, c1: 1, r2: 0, c2: 1 }], strict: true, help } as Validation, 0, 1, 3, '3');
    expect(why('B1>A1', 'Use a larger number')).toMatch(/could not be checked.*was not calculated/);
    expect([why('B1>5', 'Use a larger number'), why('B1>5'), why('B1>1')]).toEqual(['Use a larger number', 'Custom formula =B1>5 must be true', undefined]);
  });

  it('does not sort, format, chart or add up cells without a result', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id, all = { r1: 0, c1: 0, r2: 799, c2: 1 };
    expect(sortOps(wb, s, all, [{ col: 1, asc: true }])).toEqual([]);
    expect(sortOps(wb, s, all, [{ col: 0, asc: true }]).length).toBeGreaterThan(0);
    expect(removeDuplicatesOps(wb, s, all)).toEqual({ ops: [], removed: 0 });
    expect(selectionStats(wb, s, [all])).toMatchObject({ sum: NaN, count: 1600 });
    expect(chartData(wb, s, { id: 'c', type: 'line', range: 'A1:B800', x: 0, y: 0, w: 1, h: 1 } as Chart).error).toContain('not calculated');
  });

  it('gives every cell its result or no result at all, whatever the limit and the edits', () => {
    const normal = { ...LIMITS }, wrong: string[] = [];
    let missing = 0, same = 0, arrays = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed * 977), int = (n: number) => Math.floor(r() * n), pick = <T,>(a: T[]) => a[int(a.length)], rows = 60;
      const column = (c: number) => 'ABCDEFGHIJ'[int(c)], to = () => pick([rows, rows, 5 + int(rows)]);
      const range = (c: number) => { const x = column(c); return `${x}$1:${x}$${to()}`; };
      const cell = (c: number) => column(c) + (1 + int(rows));
      const make = (c: number): string => pick([
        () => `SUMPRODUCT((${range(c)}=${cell(c)})*1)`, () => `SUMIF(${range(c)},">"&${cell(c)})`, () => `IFERROR(${cell(c)},0)`, () => `COUNT(${range(c)})`, () => `COUNTIF(${range(c)},${int(9)})`,
        () => `AGGREGATE(9,6,${range(c)})`, () => `IF(${cell(c)}>3,${cell(c)},${cell(c)})`, () => `IFERROR(MATCH(${int(9)},${range(c)},0),-1)`, () => `IFERROR(MEDIAN(${range(c)}),-1)`, () => `SUMIF(${column(c)}$1:${column(c)}$${rows},${int(5)},${column(c)}$1:${column(c)}$${rows})`,
        () => `COUNTBLANK(${range(c)})`, () => `IFERROR(INDIRECT("${cell(c)}"),-2)`, () => `ISERROR(${cell(c)})`, () => `STDEV(${range(c)})`, () => `IFERROR(VLOOKUP(${int(9)},${column(c)}$1:${column(c)}$${rows},1,FALSE),-3)`, () => `COUNTA(${column(c)}:${column(c)})`,
        () => `${cell(c)}+1`, () => `IFERROR(SMALL(${range(c)},3),0)`, () => `COUNT(OFFSET(${cell(c)},0,0,3,1))`,
      ])();
      // Columns to the right read those to the left. One array stands in each of the columns K, M and O.
      const free = Workbook.blank(), id = free.sheets[0].id, ops: Op[] = [];
      for (let i = 0; i < rows; i++) for (let c = 0; c < 10; c++) ops.push({ t: 'cell', s: id, r: i, c, cell: c < 2 || r() < 0.4 ? { v: int(9) } : { f: make(c) } });
      for (const c of [10, 12, 14]) ops.push({ t: 'cell', s: id, r: int(5), c, cell: { f: pick([`SORT(${range(10)})`, `FILTER(${column(10)}1:${column(10)}20,${column(10)}1:${column(10)}20>${int(9)},0)`, `MAP(${column(10)}1:${column(10)}20,LAMBDA(x,SUM(${range(10)})+IFERROR(x,0)))`, `IFERROR(${column(10)}1:${column(10)}30*2,0)`]) } });
      for (let i = 0; i < 12; i++) ops.push({ t: 'cell', s: id, r: i, c: 17, cell: { f: pick([`SUM(${'KMO'[int(3)]}1:${'KMO'[int(3)]}${10 + int(30)})`, `IFERROR(${'KMO'[int(3)]}${1 + int(30)},0)`, `COUNTA(K:O)`, `COUNTBLANK(${'KMO'[int(3)]}2:P${10 + int(9)})`, `IFERROR(R${i || 40},1)`]) } });
      const steps = [ops, ...Array.from({ length: 6 }, (): Op[] => { const c = int(10); return [{ t: 'cell', s: id, r: int(rows), c, cell: c < 2 || r() < 0.5 ? { v: int(9) } : { f: make(c) } }]; })];
      const doc = free.toJSON(), tight = Workbook.fromJSON(structuredClone(doc)), budget = 3000 + int(60_000);
      for (const [n, step] of steps.entries()) {
        Object.assign(LIMITS, normal);
        free.apply(structuredClone(step));
        Object.assign(LIMITS, { reads: budget, formula: 0 });
        tight.apply(structuredClone(step));
        for (const [what, w] of [['edited', tight], ['opened', Workbook.fromJSON(tight.toJSON())]] as const)
          for (let i = 0; i < rows + 30; i++) for (let c = 0; c < 18; c++) {
            const x = w.value(id, i, c), y = free.value(id, i, c);
            if (x instanceof LimitError) missing++;
            else if (Object.is(code(x), code(y)) || (x === null && w.engine.uncalculated(id, { r1: i, c1: c, r2: i, c2: c }))) {
              same++;
              if (free.engine.spillAnchor(id, i, c)) arrays++;
            } else wrong.push(`seed ${seed} step ${n} ${what} ${'ABCDEFGHIJKLMNOPQR'[c]}${i + 1} ${code(x)} instead of ${code(y)} =${w.sheets[0].get(i, c)?.f}`);
          }
      }
    }
    Object.assign(LIMITS, normal);
    expect(wrong.slice(0, 10)).toEqual([]);
    expect(Math.min(missing, same, arrays)).toBeGreaterThan(5000);
  }, 120_000);

  it('knows which formulas can fill several cells', () => {
    const wb = book({ A1: 1, A2: 'a', A3: 3, A4: true, A5: 5, B1: 2, B2: 4, B3: 'b', B5: 1, C1: 3, C2: 1 }), wrong = new Set<string>(), r = random(7);
    const pick = <T,>(a: T[]) => a[Math.floor(r() * a.length)];
    for (const d of FUNCTIONS.values())
      for (let i = 0; i < 450; i++) {
        const args = Array.from({ length: Math.min(d.max, d.min + Math.floor(r() * 3)) }, () => pick(['A1:A5', 'A1:B5', 'A2:C2', 'B1:B5', '{1,2;3,4}', '1', '2', '3', '"a"', '"a,b"', '"A1:B2"', 'A1', 'A3', '">1"', 'TRUE', '0', '-1', 'FALSE']));
        // The same with names for the arguments, and as a row of INDEX.
        const names = args.map((_, n) => 'arg_' + n), form = i % 3, call = `${d.name}(${(form ? names : args).join(',')})`;
        const f = !form ? call : `LET(${args.map((a, n) => `${names[n]},${a},`).join('')}${form === 1 ? call : `z,${call},INDEX(${pick(['A1:A5', 'A1:B5', '{1,2;3,4}'])},z${pick(['', '+1', '*1', ',1', ',z'])})`})`;
        let x: unknown;
        try {
          x = evaluate(parseFormula(f), { host: wb.engine, sheetId: wb.sheets[0].id, row: 30, col: 9 });
        } catch {
          continue;
        }
        const several = (x instanceof RefValue && !x.isSingle) || (Array.isArray(x) && (x.length > 1 || x[0]?.length > 1));
        const value = (n: Node) => evaluateAt(wb.engine, n, wb.sheets[0].id, 30, 9);
        if (several && !(canFill(parseFormula(f), () => undefined) && canFill(parseFormula(f), () => undefined, value))) wrong.add(f);
      }
    expect([...wrong].slice(0, 20)).toEqual([]);
    const fills = (f: string) => canFill(parseFormula(f), () => undefined);
    expect(['LET(x,SUMIF(A1:A5,1),x+1)', 'LET(x,A1:A5,y,SUM(x),IF(y>5,y,0))', 'LET(i,MATCH(1,A1:A5,0),INDEX(B1:B5,i+1))', 'INDEX(A1:B5,ROW()+1,COLUMN())', 'LET(x,A1:A5,INDEX(x,COUNTA(x)+1))', 'LET(x,1,LET(x,x+1,x))'].filter(fills)).toEqual([]);
    const several = ['LET(x,A1:A5,x)', 'LET(x,1,x+A1:A5)', 'LET(f,LAMBDA(A1:A5),f())', 'LET(sum,LAMBDA(x,A1:A5),sum(1))', 'LET(x,A1,LET(x,A1:A5,x))', 'INDEX(A1:A5,C1)', 'INDEX(A1:A5,MATCH(1,A1:A5,0)-1)', 'INDEX(A1:A5,COUNT(A1:A5))', 'LET(x,A1:B5,INDEX(x,2))', 'LET(x,SEQUENCE(3),y,x,y*2)', 'LET(match,LAMBDA(x,0),INDEX(A1:A5,match(1)))'];
    expect(several.filter((f) => !fills(f))).toEqual([]);
  }, 60_000);

  it('still pastes other errors as values', () => {
    const wb = book({ A1: '=1/0' }), s = wb.sheets[0].id;
    wb.apply(pasteOps(wb, s, { r1: 2, c1: 0, r2: 2, c2: 0 }, copyData(wb, s, { r1: 0, c1: 0, r2: 0, c2: 0 }), 'values'));
    expect(wb.sheets[0].get(2, 0)!.v).toBe('#DIV/0!');
  });

  it('refuses the error of one formula that is too large on its own', () => {
    const wb = book({ A1: '=SUM(SEQUENCE(2000,2000))', B1: 1, C1: '=B1+1' }), s = wb.sheets[0].id;
    expect([v(wb, 'A1'), v(wb, 'C1'), wb.engine.limitedCount]).toEqual(['#NUM!', 2, 1]);
    expect(pasteOps(wb, s, { r1: 0, c1: 0, r2: 0, c2: 0 }, copyData(wb, s, { r1: 0, c1: 0, r2: 0, c2: 0 }), 'values')).toEqual([]);
  });
});
