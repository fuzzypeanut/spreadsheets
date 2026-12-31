import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { exportXLSX, importXLSX } from '../src/io/xlsx';
import { Workbook } from '../src/model/workbook';
import { book, set, show } from './helpers';

// A: dates, B: amounts without a format, C: other dates, D: names.
const DATA = {
  A1: '1/5/2026', B1: 250.5, C1: '3/1/2027', D1: 'rent',
  A2: '2/5/2026', B2: 18640, C2: '4/1/2027', D2: 'car',
};
/** Formulas and what they show. The first range of most of them has dates. */
const AMOUNTS: Record<string, string> = {
  '=SUMIF(A1:A2,">0",B1:B2)': '18890.5',
  '=SUMIFS(B1:B2,A1:A2,">0")': '18890.5',
  '=AVERAGEIF(A1:A2,">0",B1:B2)': '9445.25',
  '=AVERAGEIFS(B1:B2,A1:A2,">0")': '9445.25',
  '=MINIFS(B1:B2,A1:A2,">0")': '250.5',
  '=MAXIFS(B1:B2,A1:A2,">0")': '18640',
  '=COUNTIF(A1:A2,">0")': '2',
  '=COUNTIFS(A1:A2,">0")': '2',
  '=MATCH(A2,A1:A2,0)': '2',
  '=VLOOKUP(A2,A1:B2,2,0)': '18640',
  '=HLOOKUP(A1,A1:B2,2,0)-A2+B2': '18640',
  '=XLOOKUP(A2,A1:A2,B1:B2)': '18640',
  '=INDEX(A1:B2,2,2)': '18640',
  '=INDEX(A1:B2,MATCH(A2,A1:A2,0),2)': '18640',
  '=IFERROR(VLOOKUP(A2,A1:B2,2,0),0)': '18640',
  '=ROUND(VLOOKUP(A1,A1:B2,2,0),0)': '251',
  '=VLOOKUP(A2,A1:B2,2,0)+1': '18641',
  '=IF(A1,B2,0)': '18640',
  '=IF(B1>1000,A2,B2)': '18640',
  '=IF(B1>1000,A2,IF(B1>1000,A1,B2))+1': '18641',
  '=IF(B1>1000,A2)': 'FALSE',
  '=IFERROR(VLOOKUP(VLOOKUP(A1,A1:A2,1,0),B1:C2,2,0),B2)': '18640',
  '=XLOOKUP(VLOOKUP(A1,A1:A2,1,0),B1:B2,C1:C2,5)': '5',
};
const DATES: Record<string, string> = {
  '=VLOOKUP(B2,B1:C2,2,0)': 'C2',
  '=VLOOKUP("car",D1:D2,1,0)': 'D2',
  '=XLOOKUP("car",D1:D2,C1:C2)': 'C2',
  '=IFERROR(XLOOKUP("car",D1:D2,C1:C2),"")': 'C2',
  '=INDEX(A1:C2,2,3)': 'C2',
  '=HLOOKUP(A1,A1:B2,2,0)': 'A2',
  '=MAXIFS(A1:A2,B1:B2,">0")': 'A2',
  '=SUMIF(A1:A1,">0")': 'A1',
  '=MAX(A1:A2)': 'A2',
  '=IF(B1>0,A2,"")': 'A2',
  '=IF(B1>1000,B2,A2)': 'A2',
  '=VLOOKUP(VLOOKUP("car",{"car",18640},2,0),B1:C2,2,0)': 'C2',
};
const at = (i: number) => 'F' + (i + 1);
const sheet = () => {
  const formulas = [...Object.keys(AMOUNTS), ...Object.keys(DATES)];
  return book({ ...DATA, ...Object.fromEntries(formulas.map((f, i) => [at(i), f])) });
};
const expected = (wb: Workbook) => [...Object.values(AMOUNTS), ...Object.values(DATES).map((cell) => show(wb, cell))];
const shown = (wb: Workbook) => expected(wb).map((_, i) => show(wb, at(i)));

describe('the format of a formula without one of its own', () => {
  it('comes from the result, not from the range that was searched', () => {
    const wb = sheet();
    expect(show(wb, 'C2')).toMatch(/2027/);
    expect(shown(wb)).toEqual(expected(wb));
  });

  it('is the same after a round trip through XLSX, which gives amounts no date format', async () => {
    const wb = sheet(), { data } = await exportXLSX(wb), file = new ExcelJS.Workbook();
    await file.xlsx.load(data);
    Object.keys(AMOUNTS).forEach((f, i) => expect([f, file.worksheets[0].getCell(at(i)).numFmt ?? 'General']).toEqual([f, 'General']));
    expect(file.worksheets[0].getCell(at(Object.keys(AMOUNTS).length)).numFmt).toMatch(/y/);
    const again = Workbook.fromJSON((await importXLSX(data, 'again')).doc);
    expect(shown(again)).toEqual(expected(again));
  });

  it('is right for a file from another program', async () => {
    const file = new ExcelJS.Workbook(), ws = file.addWorksheet('Budget');
    ws.addRows([[new Date(Date.UTC(2026, 0, 5)), 250.5], [new Date(Date.UTC(2026, 1, 5)), 18640]]);
    ws.getColumn(1).numFmt = 'yyyy-mm-dd';
    ws.getCell('D1').value = { formula: 'SUMIF(A1:A2,">0",B1:B2)', result: 18890.5 };
    ws.getCell('D2').value = { formula: 'VLOOKUP(A2,A1:B2,2,0)', result: 18640 };
    ws.getCell('D3').value = { formula: 'INDEX(A1:B2,2,1)', result: 46058 };
    const wb = Workbook.fromJSON((await importXLSX((await file.xlsx.writeBuffer()) as ArrayBuffer, 'Budget')).doc);
    expect(['D1', 'D2', 'D3'].map((cell) => show(wb, cell))).toEqual(['18890.5', '18640', '2/5/2026']);
  });

  it('follows the cell that a lookup returns now, and a chosen format stays', () => {
    const wb = book({ A1: 'start', B1: '1/5/2026', A2: 'rent', B2: 1200, D1: 'start', E1: '=VLOOKUP(D1,A1:B2,2,0)', E2: '=E1+0' });
    expect(show(wb, 'E1')).toBe(show(wb, 'B1'));
    set(wb, 'D1', 'rent');
    expect([show(wb, 'E1'), show(wb, 'E2')]).toEqual(['1200', '1200']);
    const { id } = wb.sheets[0];
    wb.apply([{ t: 'cell', s: id, r: 0, c: 4, cell: { f: 'VLOOKUP(D1,A1:B2,2,0)', s: { fmt: '0.00' } } }]);
    set(wb, 'D1', 'start');
    expect(show(wb, 'E1')).toBe('46027.00');
  });
});
