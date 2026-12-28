// Formulas that read the same or growing ranges share their work. The results must not show it.
import { afterEach, describe, expect, it } from 'vitest';
import { LIMITS } from '../src/engine/engine';
import { evaluate } from '../src/engine/evaluator';
import { parseFormula, shiftFormula } from '../src/engine/parser';
import { toMatrix, type EvalHost } from '../src/engine/functions/registry';
import { isError, LimitError, type Scalar } from '../src/engine/types';
import { exportXLSX } from '../src/io/xlsx';
import { files } from '../src/io/files';
import { copyData, pasteOps, sortOps } from '../src/model/commands';
import type { Cell, Op } from '../src/model/types';
import { Workbook } from '../src/model/workbook';
import { book, set, v } from './helpers';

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
    const limited = wb.engine.limitedCount;
    expect(limited).toBeGreaterThan(100);
    expect(limited).toBeLessThan(750);
    const first = values(wb);
    expect(first.slice(0, 800 - limited).every((x) => x === 100)).toBe(true);
    expect(first.slice(800 - limited).every((x) => x === '#NUM!')).toBe(true);
    expect([v(wb, 'B801'), v(wb, 'C1'), v(wb, 'C2'), v(wb, 'C3'), v(wb, 'C4')]).toEqual([1, 101, '#NUM!', 'none', 1000]);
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
    const limited = wb.engine.limitedCount;
    expect(limited).toBeGreaterThan(10);
    expect(limited).toBeLessThan(75);
    expect(all(wb).slice(0, 4)).toEqual([9, 7, 4, 4]);
    expect(all(wb).filter((x) => x === '#NUM!')).toHaveLength(limited);
    expect([v(wb, 'C1'), v(wb, 'C2')]).toEqual([80 - limited, 3]);
    wb.apply([{ t: 'cell', s, r: 2, c: 1, cell: null }, { t: 'cell', s, r: 49, c: 0, cell: { v: 10 } }]);
    expect(all(wb)).toEqual(all(Workbook.fromJSON(wb.toJSON())));
    wb.apply(Array.from({ length: 70 }, (_, i): Op => ({ t: 'cell', s, r: i + 5, c: 1, cell: null })));
    expect([wb.engine.limitedCount, v(wb, 'B80')]).toEqual([0, 0]);
  });

  it('shows the result through INDIRECT when the limit was shared out later', () => {
    Object.assign(LIMITS, { reads: 2_000_000, formula: 0 });
    const wb = heavy(800), s = wb.sheets[0].id, limited = wb.engine.limitedCount;
    for (const w of [wb, Workbook.fromJSON(wb.toJSON())]) {
      w.apply([{ t: 'cell', s, r: 0, c: 5, cell: { f: `INDIRECT("B${800 - limited}")+1` } }, { t: 'cell', s, r: 1, c: 5, cell: { f: 'INDIRECT("B800")' } }]);
      for (const x of [w, Workbook.fromJSON(w.toJSON())]) expect([x.engine.limitedCount, v(x, 'F1'), v(x, 'F2')]).toEqual([limited, 101, '#NUM!']);
    }
  });
  it('keeps the results when there is no room for shared lists', () => {
    LIMITS.shared = 0;
    const wb = book({ A1: 3, A2: 1, A3: 3, ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['B' + (i + 1), `=SUM(A$1:A${i + 1})+COUNTIF(A$1:A$9,3)*100+MEDIAN(A$1:A$9)`])) });
    expect([v(wb, 'B1'), v(wb, 'B9')]).toEqual([206, 210]);
  });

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
