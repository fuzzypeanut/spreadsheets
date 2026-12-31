import {readFile,writeFile} from 'node:fs/promises';
// File interoperability: CSV and XLSX round trips through the real ExcelJS reader/writer.
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { Workbook } from '../src/model/workbook';
import { exportXLSX, importXLSX } from '../src/io/xlsx';
import { readParts } from '../src/io/parts';
import { csvToWorkbook, parseCSV, sheetToCSV } from '../src/io/csv';
import { book, set, v, show } from './helpers';
import { financialExample, inventoryExample, budgetExample, salesExample } from '../src/examples/examples';

async function roundTrip(wb: Workbook): Promise<{ wb: Workbook; report: { lost: string[]; notes: string[] } }> {
  const { data } = await exportXLSX(wb);
  const res = await importXLSX(data, 'rt');
  return { wb: Workbook.fromJSON(res.doc), report: res.report };
}

describe('CSV', () => {
  it('parses quotes, embedded delimiters, newlines and BOM', () => {
    const rows = parseCSV('﻿a,"b,c","line1\nline2","he said ""hi"""\r\n1,2,3,4\r\n');
    expect(rows).toEqual([
      ['a', 'b,c', 'line1\nline2', 'he said "hi"'],
      ['1', '2', '3', '4'],
    ]);
  });

  it('detects semicolon and tab delimiters', () => {
    expect(parseCSV('a;b;c\n1;2;3')[1]).toEqual(['1', '2', '3']);
    expect(parseCSV('a\tb\n1\t2')[0]).toEqual(['a', 'b']);
  });

  it('round-trips displayed values and types numbers/dates on import', () => {
    const wb = book({ A1: 'Name', B1: 'Amount', A2: 'Widget, large', B2: '$1,234.50', A3: 'Quote "x"', B3: '=B2*2', C2: '2024-01-15' });
    const csv = sheetToCSV(wb, wb.sheets[0].id);
    expect(csv).toBe('Name,Amount,\r\n"Widget, large","$1,234.50",2024-01-15\r\n"Quote ""x""","$2,469.00",\r\n');
    const back = Workbook.fromJSON(csvToWorkbook(csv, 'x'));
    expect(v(back, 'B2')).toBe(1234.5);
    expect(v(back, 'B3')).toBe(2469);
    expect(v(back, 'C2')).toBe(45306);
    expect(v(back, 'A2')).toBe('Widget, large');
  });
});

describe('XLSX round trip (ExcelJS writer → ExcelJS reader)', () => {
  it('preserves values, formulas, results and number formats', async () => {
    const wb = book({ A1: 10, A2: 20, A3: '=SUM(A1:A2)', B1: '12.5%', B2: '2024-02-29', B3: '=B2+1', C1: 'text', C2: true, C3: '=XLOOKUP(20,A1:A2,A1:A2)' });
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets[0].get(2, 0)!.f).toBe('SUM(A1:A2)');
    expect(v(back, 'A3')).toBe(30);
    expect(show(back, 'B1')).toBe('12.5%');
    expect(show(back, 'B2')).toBe('2024-02-29');
    expect(v(back, 'B3')).toBe(45352);
    expect(v(back, 'C1')).toBe('text');
    expect(v(back, 'C2')).toBe(true);
    expect(back.sheets[0].get(2, 2)!.f).toBe('XLOOKUP(20,A1:A2,A1:A2)');
    expect(v(back, 'C3')).toBe(20);
  });

  it('writes _xlfn prefixes and cached results that Excel reads', async () => {
    const wb = book({ A1: 3, A2: '=IFS(A1>2,"big",TRUE,"small")' });
    const { data } = await exportXLSX(wb);
    const x = new ExcelJS.Workbook();
    await x.xlsx.load(data);
    const c = x.worksheets[0].getCell('A2');
    expect((c.value as { formula: string }).formula).toBe('_xlfn.IFS(A1>2,"big",TRUE,"small")');
    expect((c.value as { result: unknown }).result).toBe('big');
  });

  it('preserves styles, merges, sizes, hidden rows, freeze panes and notes', async () => {
    const wb = book({ A1: 'Head', B2: 5 });
    const s = wb.sheets[0];
    wb.apply([
      { t: 'cell', s: s.id, r: 0, c: 0, cell: { v: 'Head', note: 'A note', s: { bold: true, italic: true, color: '#ff0000', fill: '#00ff00', halign: 'center', valign: 'middle', wrap: true, font: 'Georgia', size: 14, borders: { bottom: { style: 'thick', color: '#0000ff' } } } } },
      { t: 'meta', s: s.id, key: 'merges', value: [{ r1: 0, c1: 0, r2: 0, c2: 2 }] },
      { t: 'size', s: s.id, axis: 'col', i: 1, size: 180 },
      { t: 'size', s: s.id, axis: 'row', i: 1, size: 40 },
      { t: 'hide', s: s.id, axis: 'row', i: 4, hidden: true },
      { t: 'meta', s: s.id, key: 'frozen', value: { rows: 1, cols: 1 } },
      { t: 'meta', s: s.id, key: 'tabColor', value: '#d93025' },
    ]);
    const { wb: back } = await roundTrip(wb);
    const b = back.sheets[0];
    const st = b.get(0, 0)!.s!;
    expect(st).toMatchObject({ bold: true, italic: true, color: '#ff0000', fill: '#00ff00', halign: 'center', valign: 'middle', wrap: true, font: 'Georgia', size: 14 });
    expect(st.borders?.bottom).toEqual({ style: 'thick', color: '#0000ff' });
    expect(b.get(0, 0)!.note).toBe('A note');
    expect(b.meta.merges).toEqual([{ r1: 0, c1: 0, r2: 0, c2: 2 }]);
    expect(Math.abs(b.cols.size(1) - 180)).toBeLessThanOrEqual(2);
    expect(Math.abs(b.rows.size(1) - 40)).toBeLessThanOrEqual(1);
    expect(b.rows.isHidden(4)).toBe(true);
    expect(b.meta.frozen).toEqual({ rows: 1, cols: 1 });
    expect(b.meta.tabColor).toBe('#d93025');
  });

  it('preserves multiple sheets, cross-sheet formulas and named ranges', async () => {
    const wb = Workbook.fromJSON(budgetExample());
    const before = v(wb, 'Annual!F8');
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets.map((s) => s.name)).toEqual(['Annual', 'Q1', 'Q2', 'Q3', 'Q4']);
    expect(v(back, 'Annual!F8')).toBe(before);
    expect(back.sheetByName('Annual')!.get(1, 1)!.f).toBe('Q1!C2');
    const fin = Workbook.fromJSON(financialExample());
    const rt = await roundTrip(fin);
    expect([...rt.wb.names.keys()].sort()).toEqual(['PRINCIPAL', 'RATE', 'YEARS']);
    expect(v(rt.wb, 'Loan!B8')).toBeCloseTo(v(fin, 'Loan!B8') as number, 9);
  });

  it('preserves data validation and conditional formatting rules', async () => {
    const wb = Workbook.fromJSON(inventoryExample());
    const { wb: back } = await roundTrip(wb);
    const s = back.sheetByName('Inventory')!;
    const list = s.meta.validations.find((x) => x.type === 'list');
    expect(list?.values).toEqual(['Hardware', 'Electrical', 'Plumbing', 'Garden', 'Paint']);
    expect(list?.ranges[0]).toEqual({ r1: 1, c1: 2, r2: 120, c2: 2 });
    const types = s.meta.condFormats.map((c) => c.type).sort();
    expect(types).toEqual(['colorScale', 'eq', 'eq']);
  });

  it('reports what XLSX cannot carry', async () => {
    const wb = Workbook.fromJSON(salesExample());
    const { report } = await exportXLSX(wb);
    expect(report.lost.join(' ')).toMatch(/Charts are not exported/);
    const rt = await roundTrip(wb);
    expect(rt.report.notes.join(' ')).toMatch(/Charts, images, pivot tables/);
  });

  it('reads a workbook authored directly with ExcelJS (shared formulas, rich text, dates)', async () => {
    const x = new ExcelJS.Workbook();
    const ws = x.addWorksheet('Data');
    ws.getCell('A1').value = 1;
    ws.getCell('A2').value = 2;
    ws.getCell('B1').value = { formula: 'A1*10', result: 10 } as ExcelJS.CellFormulaValue;
    ws.getCell('B2').value = { sharedFormula: 'B1', result: 20 } as ExcelJS.CellSharedFormulaValue;
    ws.getCell('C1').value = { richText: [{ text: 'Hello ' }, { text: 'world', font: { bold: true } }] };
    ws.getCell('D1').value = new Date(Date.UTC(2024, 0, 15));
    ws.getCell('D1').numFmt = 'yyyy-mm-dd';
    ws.getCell('E1').value = { formula: 'FORECAST.ETS(1,A1:A2,A1:A2)', result: 0 } as ExcelJS.CellFormulaValue;
    const buf = await x.xlsx.writeBuffer();
    const res = await importXLSX(buf as ArrayBuffer, 'authored');
    const back = Workbook.fromJSON(res.doc);
    expect(v(back, 'B2')).toBe(20);
    expect(back.sheets[0].get(1, 1)!.f).toBe('A2*10');
    expect(v(back, 'C1')).toBe('Hello world');
    expect(show(back, 'D1')).toBe('2024-01-15');
    expect(v(back, 'E1')).toBe('#NAME?');
    expect(res.report.lost.join(' ')).toMatch(/FORECAST\.ETS/);
    expect(res.report.notes.join(' ')).toMatch(/Rich text/);
    set(back, 'A1', 5);
    expect(v(back, 'B1')).toBe(50);
  });
});

it('recalculates date formulas after converting 1904 workbooks', async () => {
  const xlsx=new ExcelJS.Workbook();
  xlsx.properties.date1904=true;
  xlsx.addWorksheet('Dates').getCell('A1').value={formula:'DATE(2024,1,1)',result:43830};
  const data=await xlsx.xlsx.writeBuffer();
  const {doc,report}=await importXLSX(data,'Legacy date system');
  expect(report.notes.join(' ')).toContain('1904 date system');
  expect(v(Workbook.fromJSON(doc),'A1')).toBe(45292);
});

it('rejects truncated XLSX archives', async () => {
  const {data}=await exportXLSX(book({A1:1}));
  await expect(importXLSX(data.slice(0,-30),'Truncated')).rejects.toThrow(/XLSX archive/);
});

for(const year of [1900,1904]) {
  it('imports the independent '+year+' calendar, clock and formula fixture', async()=>{
    const bytes=await readFile('tests/fixtures/ledger-'+year+'.xlsx');
    const {doc,report}=await importXLSX(Uint8Array.from(bytes).buffer,'Ledger');
    const wb=Workbook.fromJSON(doc);
    expect(v(wb,'A1')).toBeCloseTo(45351+13.5/24,8);
    expect(v(wb,'A2')).toBeCloseTo(8.25/24,8);
    expect(v(wb,'B1')).toBe(125);
    expect(v(wb,'C1')).toBe(175);
    expect(v(wb,'D1')).toBe('_xlfn.Keep this literal');
    expect(v(wb,'D2')).toBe('#NAME?');
    expect(v(wb,'D3')).toBe('red');
    const [rule]=wb.sheets[0].meta.validations;
    expect([rule.type,rule.op,rule.values[0],rule.ranges]).toEqual(['date','gte','2024-02-29',[{r1:0,c1:5,r2:2,c2:5}]]);
    expect(report.lost.join(' ')).toContain('UNRECOGNIZED');
    expect(report.notes.join(' ').includes('1904 date system')).toBe(year===1904);
    const {data}=await exportXLSX(wb);
    if(process.env.OFFICE_OUTPUT) await writeFile(process.env.OFFICE_OUTPUT+'/ledger-'+year+'.xlsx',new Uint8Array(data));
  });
}
it('refuses formulas that retrieve external data',async()=>{
  const xlsx=new ExcelJS.Workbook();
  xlsx.addWorksheet('Ledger').getCell('A1').value={formula:'WEBSERVICE("https://example.invalid/")',result:5};
  await expect(importXLSX(await xlsx.xlsx.writeBuffer(),'Remote')).rejects.toThrow(/external data/);
});

it('refuses macro and external metadata and names discarded drawing parts',async()=>{
  const load=async(name:string)=>importXLSX(Uint8Array.from(await readFile('tests/fixtures/'+name+'.xlsx')).buffer,name);
  await expect(load('macro')).rejects.toThrow(/macros/i);
  await expect(load('external')).rejects.toThrow(/external data/i);
  expect((await load('drawing')).report.lost.join(' ')).toContain('drawings');
});

describe('XLSX files as Excel writes them', () => {
  const load = async (fill: (x: ExcelJS.Workbook) => void) => {
    const x = new ExcelJS.Workbook();
    fill(x);
    const { doc, report } = await importXLSX((await x.xlsx.writeBuffer()) as ArrayBuffer, 'Excel');
    return { wb: Workbook.fromJSON(doc), report };
  };

  it('imports structured table references and refuses references to another workbook', async () => {
    const formula = (f: string) => load((x) => { x.addWorksheet('Ledger').getCell('A1').value = { formula: f }; });
    for (const f of ['SUM(Table1[Amount])', 'Table1[[#This Row],[Net]]*2']) {
      const { wb, report } = await formula(f);
      expect(wb.sheets[0].get(0, 0)!.f).toBe(f);
      expect(report.lost.join(' ')).toContain('Unsupported formula syntax');
    }
    for (const f of ['[1]Sheet1!A1', "'[Book.xlsx]Sheet 1'!A1", "SUM('[Book.xlsx]Sheet 1'!A:A)", '1+[1]!Total', "'C:\\data\\[Book.xlsx]Sheet1'!Total", "cmd|'/c calc'!A1"])
      await expect(formula(f), f).rejects.toThrow(/external data/);
    expect((await formula('"[1]Sheet1!A1 | text"')).report.lost).toEqual([]);
  });

  it('keeps clock times in 1904 workbooks when the format has a colour, locale or duration', async () => {
    const formats = ['[Red]h:mm', '[$-409]h:mm AM/PM', '[h]:mm:ss', 'hh:mm:ss'];
    const { wb } = await load((x) => {
      x.properties.date1904 = true;
      const ws = x.addWorksheet('Times');
      formats.forEach((numFmt, i) => Object.assign(ws.getCell(i + 1, 1), { value: 0.25, numFmt }));
      Object.assign(ws.getCell('B1'), { value: 43889, numFmt: '[Red]yyyy-mm-dd h:mm' });
    });
    formats.forEach((f, i) => expect(v(wb, 'A' + (i + 1)), f).toBeCloseTo(0.25, 8));
    expect(v(wb, 'B1')).toBe(45351);
  });

  it('keeps notes without reporting their drawing, and reports filters, protection and tables', async () => {
    const plain = await load((x) => { const c = x.addWorksheet('Notes').getCell('A1'); c.value = 1; c.note = 'Checked'; });
    expect(plain.wb.sheets[0].get(0, 0)!.note).toBe('Checked');
    expect(plain.report.lost).toEqual([]);
    const x = new ExcelJS.Workbook();
    const ws = x.addWorksheet('Ledger');
    ws.addTable({ name: 'Table1', ref: 'A1', columns: [{ name: 'Amount' }], rows: [[5]] });
    ws.autoFilter = 'A1:A2';
    await ws.protect('', {});
    const lost = (await importXLSX((await x.xlsx.writeBuffer()) as ArrayBuffer, 'Reported')).report.lost.join(' ');
    for (const text of ['tables', 'Filters', 'protection']) expect(lost).toContain(text);
  });

  it('does not repeat the value of a merged area, and keeps text inside shared formulas', async () => {
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Merged');
      ws.getCell('A1').value = 5;
      ws.mergeCells('A1:B2');
      ws.getCell('C1').value = { formula: 'SUM(A1:B2)', result: 5 };
      ws.getCell('D1').value = { formula: '"A1: "&A1', result: 'A1: 5', shareType: 'shared', ref: 'D1:D3' } as unknown as ExcelJS.CellFormulaValue;
      ws.getCell('D3').value = { sharedFormula: 'D1', result: 'A1: ' } as ExcelJS.CellSharedFormulaValue;
    });
    expect(v(wb, 'C1')).toBe(5);
    expect(wb.sheets[0].get(2, 3)!.f).toBe('"A1: "&A3');
    expect(report.lost).toEqual([]);
  });

  it('fills array formulas again instead of being blocked by their stored results', async () => {
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Arrays');
      [3, 1, 2].forEach((n, i) => { ws.getCell(i + 1, 1).value = n; });
      ws.getCell('B1').value = { formula: '_xlfn._xlws.SORT(A1:A3)', result: 1, shareType: 'array', ref: 'B1:B3' } as unknown as ExcelJS.CellFormulaValue;
      ws.getCell('B2').value = 2;
      ws.getCell('B3').value = 3;
      ws.getCell('C2').value = { formula: 'A1:A3*2', result: 2 };
    });
    expect(['B1', 'B2', 'B3', 'C2'].map((a) => v(wb, a))).toEqual([1, 2, 3, 2]);
    expect(wb.sheets[0].get(1, 2)!.f).toBe('@A1:A3*2');
    expect(report.lost).toEqual([]);
    const again = await roundTrip(wb);
    expect(again.wb.sheets[0].get(1, 2)!.f).toBe('@A1:A3*2');
    expect(v(again.wb, 'B3')).toBe(3);
  });

  it('names the formulas whose stored result is different', async () => {
    const { report } = await load((x) => {
      const ws = x.addWorksheet('Totals');
      ws.getCell('A1').value = { formula: '1+1', result: 3 };
      ws.getCell('A2').value = { formula: 'RAND()', result: 0.5 };
      ws.getCell('A3').value = { formula: 'A2+1', result: 1.5 };
    });
    expect(report.lost).toEqual(['1 formula result differs from the file: Totals!A1 (file 3, here 2).']);
  });

  it('writes spill references, names in LET and formulas with errors in a form that Excel reads', async () => {
    const wb = book({ A1: '=SEQUENCE(3)', B1: '=SUM(A1#)', C1: '=LET(x,A1,x+1)', D1: '=SUM(', E1: '=SPLIT("a b"," ")' });
    const { data, report } = await exportXLSX(wb);
    const x = new ExcelJS.Workbook();
    await x.xlsx.load(data);
    const f = (a: string) => x.worksheets[0].getCell(a).value as { formula: string };
    expect(x.worksheets[0].getCell('A1').value).toMatchObject({ formula: '_xlfn.SEQUENCE(3)', shareType: 'array', ref: 'A1:A3' });
    expect(f('B1').formula).toBe('SUM(_xlfn.ANCHORARRAY(A1))');
    expect(f('C1').formula).toBe('_xlfn.LET(_xlpm.x,A1,_xlpm.x+1)');
    expect(f('D1')).toBe('=SUM(');
    expect(report.lost.join(' ')).toMatch(/syntax errors.*SPLIT/);
    const { wb: back } = await roundTrip(wb);
    expect([back.sheets[0].get(0, 1)!.f, back.sheets[0].get(0, 2)!.f, v(back, 'B1')]).toEqual(['SUM(A1#)', 'LET(x,A1,x+1)', 6]);
  });

  it('converts theme colours, palettes and conditional formats that use statistics', async () => {
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Styles');
      [1, 2, 2, 9].forEach((n, i) => { ws.getCell(i + 1, 1).value = n; });
      ws.getCell('A1').fill = { type: 'pattern', pattern: 'solid', fgColor: { theme: 4, tint: 0.5999938962981048 } as unknown as ExcelJS.Color };
      ws.getCell('A1').font = { color: { indexed: 10 } as unknown as ExcelJS.Color };
      const style = { font: { bold: true } };
      ws.addConditionalFormatting({ ref: 'A1:A4', rules: [
        { type: 'top10', rank: 1, percent: false, bottom: false, style, priority: 1 },
        { type: 'aboveAverage', aboveAverage: true, style, priority: 2 },
        { type: 'containsText', operator: 'containsBlanks', style, priority: 3 },
        { type: 'cellIs', operator: 'greaterThan', formulae: ['$A$2'], style, priority: 4 },
      ] as unknown as ExcelJS.ConditionalFormattingRule[] });
    });
    expect(wb.sheets[0].get(0, 0)!.s).toMatchObject({ fill: '#b9cde5', color: '#ff0000' });
    expect(wb.sheets[0].meta.condFormats.map((c) => c.values[0] ?? c.type)).toEqual(['AND(ISNUMBER(A1),A1>=LARGE($A$1:$A$4,MIN(1,COUNT($A$1:$A$4))))', 'AND(ISNUMBER(A1),A1>AVERAGE($A$1:$A$4))', 'empty', 'A1>($A$2)']);
    expect(report.lost).toEqual([]);
  });

  it('keeps the borders and fills of empty cells', async () => {
    const line = { style: 'thin', color: { argb: 'FF0000FF' } } as const;
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Form');
      ws.getCell('A1').value = 'Name';
      ws.getCell('C2').border = { bottom: line };
      ws.getCell('D150').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
      ws.getCell('E2').font = { name: 'Georgia', size: 14 };
      ws.getCell('C2').note = 'Fill in';
    });
    const sheet = wb.sheets[0];
    expect(sheet.get(1, 2)).toEqual({ s: { borders: { bottom: { style: 'thin', color: '#0000ff' } } }, note: 'Fill in' });
    expect(sheet.get(149, 3)).toEqual({ s: { fill: '#ffff00' } });
    expect(sheet.get(1, 4)).toBeUndefined();
    expect(sheet.meta.dims.rows).toBeGreaterThan(150);
    expect(report.lost).toEqual([]);
    const { wb: back } = await roundTrip(wb);
    expect([back.sheets[0].get(1, 2)!.s!.borders, back.sheets[0].get(149, 3)!.s!.fill]).toEqual([{ bottom: { style: 'thin', color: '#0000ff' } }, '#ffff00']);
  });

  it('imports the values of a file whose empty cells have too many borders', async () => {
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Grid'), style = { style: 'thin' } as const;
      ws.getCell('A1').value = 7;
      for (let r = 2; r <= 1001; r++) for (let c = 1; c <= 101; c++) ws.getCell(r, c).style = { border: { top: style }, alignment: { textRotation: 45 } };
    });
    expect([v(wb, 'A1'), wb.sheets[0].cells.size]).toEqual([7, 1]);
    expect(wb.sheets[0].meta.dims.rows).toBeLessThan(1001);
    expect(report.lost).toEqual(['Borders and fills of empty cells were not imported, because the workbook would become too large.']);
  });

  it('escapes quotes in text rules', async () => {
    const wb = book({ A1: 'say "hi"' });
    const at = { ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], style: { bold: true } };
    wb.sheets[0].meta.condFormats.push(...(['textContains', 'textStarts', 'textEnds', 'textNotContains'] as const).map((type) => ({ id: type, type, values: ['"hi"'], ...at })));
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets[0].meta.condFormats.map((c) => [c.type, c.values[0]])).toEqual(['textContains', 'textStarts', 'textEnds', 'textNotContains'].map((type) => [type, '"hi"']));
  });

  it.each([false, true])('round-trips date validation (1904 system: %s)', async (date1904) => {
    const { wb } = await load((x) => {
      x.properties.date1904 = date1904;
      x.addWorksheet('Dates').getCell('A1').dataValidation = { type: 'date', operator: 'greaterThan', formulae: [date1904 ? new Date(Date.UTC(2020, 1, 28)) : new Date(Date.UTC(2024, 1, 29))] };
    });
    expect(wb.sheets[0].meta.validations[0].values[0]).toBe('2024-02-29');
    const again = await roundTrip(wb);
    expect(again.wb.sheets[0].meta.validations[0].values[0]).toBe('2024-02-29');
  });

  it('finds rules on blank cells, joins their ranges and keeps calculated limits', async () => {
    const { wb, report } = await load((x) => {
      const ws = x.addWorksheet('Form');
      for (const a of ['B2', 'B3', 'C2', 'C3', 'E9']) ws.getCell(a).dataValidation = { type: 'list', formulae: ['"Yes,No"'] };
      ws.getCell('A1').dataValidation = { type: 'decimal', operator: 'greaterThan', formulae: ['Z1'] as unknown as number[] };
    });
    const rules = wb.sheets[0].meta.validations;
    expect(rules.filter((rule) => rule.type === 'list').flatMap((rule) => rule.ranges)).toEqual([{ r1: 1, c1: 1, r2: 2, c2: 2 }, { r1: 8, c1: 4, r2: 8, c2: 4 }]);
    expect(rules.find((rule) => rule.type === 'formula')!.values).toEqual(['AND(ISNUMBER(A1),A1>(Z1))']);
    expect(report.lost).toEqual([]);
  });

  it('exports dates and percentages typed into a rule as numbers', async () => {
    const wb = book({ A1: '2024-03-01', B1: 0.1 });
    const rule = (type: 'date' | 'number', c: number, values: string[]) =>
      ({ id: type, type, op: 'between' as const, values, strict: true, ranges: [{ r1: 0, c1: c, r2: 0, c2: c }] });
    wb.sheets[0].meta.validations.push(rule('date', 0, ['2024-02-29', '3/5/2024']), rule('number', 1, ['5%', '20%']));
    const { wb: back } = await roundTrip(wb);
    expect(back.sheets[0].meta.validations.map((r) => r.values)).toEqual([['2024-02-29', '2024-03-05'], ['0.05', '0.2']]);
  });
});

it('calculates tables, names, array formulas and rules from an independent writer', async () => {
  const bytes = Uint8Array.from(await readFile('tests/fixtures/features.xlsx'));
  const { doc, report } = await importXLSX(bytes.buffer, 'Features');
  const wb = Workbook.fromJSON(doc);
  const values = { A1: 225, A2: 6, A3: 'Ink', A4: 30, A5: 180, A6: 275, A7: 50, A8: 5, C3: 60, D1: 360 };
  for (const [a, expected] of Object.entries(values)) expect(v(wb, 'Report 1!' + a), a).toBe(expected);
  expect(['E2', 'E3', 'F2'].map((a) => v(wb, 'Orders!' + a))).toEqual([200, 100, 100]);
  expect(wb.sheets[0].get(1, 4)!.f).toBe('$B2*2');
  expect(wb.sheets[1].get(0, 0)!.f).toBe('SUM(Orders!$B$2:$B$4)*(1.25)');
  expect(wb.sheets[1].meta.validations.map((r) => [r.type, r.values[0], r.ranges[0]])).toEqual([
    ['listRange', 'Orders!$A$2:$A$4', { r1: 0, c1: 5, r2: 1048575, c2: 5 }], ['formula', 'LEN(G1)<=5', { r1: 0, c1: 6, r2: 8, c2: 6 }],
  ]);
  expect(wb.sheets[1].get(0, 7)).toEqual({ note: 'On a blank cell' });
  expect(report.lost).toEqual(['Excel tables were imported as plain cells, without their style and filters. Formulas that used their names now use cell references.']);
  expect(report.notes.join(' ')).toMatch(/Named formulas.*text lengths/);
  expect((await importXLSX((await exportXLSX(wb)).data, 'again')).report.lost).toEqual([]);
});

it('reads newer rules, short lists of losses and strict files from the package itself', async () => {
  const files: Record<string, string> = {
    'xl/workbook.xml': '<workbook xmlns:r="r"><workbookProtection lockStructure="1"/><sheets><sheet name="One" r:id="a"/></sheets><definedNames><definedName name="N" localSheetId="0">One!$A$1</definedName></definedNames><calcPr iterate="1" fullPrecision="0"/></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="a" Type="x/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet><cols><col min="1" outlineLevel="1"/></cols><extLst><x14:dataValidations><x14:dataValidation type="list" showErrorMessage="1"><x14:formula1><xm:f>Two!$A$1:$A$3</xm:f></x14:formula1><xm:sqref>B1:B9 D1</xm:sqref></x14:dataValidation></x14:dataValidations><x14:sparklineGroup a="1"/></extLst></worksheet>',
  };
  const parts = readParts((name) => files[name], 64);
  expect(parts.sheets.get('one')!.validations).toEqual([{ type: 'list', operator: 'between', strict: true, dropdown: true, prompt: false, sqref: 'B1:B9 D1', formulas: ['Two!$A$1:$A$3'] }]);
  expect(parts.names).toEqual([{ name: 'N', text: 'One!$A$1', sheet: 0 }]);
  for (const word of ['Iterative', 'Precision', 'protection', 'Sparklines', 'groups']) expect([...parts.lost].join(' ')).toContain(word);
});

it('reports old form controls that only a VML drawing holds', async () => {
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(await readFile('tests/fixtures/features.xlsx'));
  const name = 'xl/drawings/commentsDrawing1.vml';
  zip.file(name, (await zip.file(name)!.async('string')).replace('ObjectType="Note"', 'ObjectType="Button"'));
  const { report } = await importXLSX(await zip.generateAsync({ type: 'arraybuffer' }), 'Controls');
  expect(report.lost.join(' ')).toContain('form controls');
});

describe('files made to exhaust the importer', () => {
  const pack = async (change: (zip: import('jszip')) => void | Promise<void>) => {
    const { default: JSZip } = await import('jszip');
    const x = new ExcelJS.Workbook();
    const ws = x.addWorksheet('S');
    ws.getCell('A1').value = { formula: 'LOOP', result: 7 };
    ws.getCell('A2').value = { formula: 'GOOD+1', result: 6 };
    ws.addConditionalFormatting({ ref: 'A1', rules: [{ type: 'expression', priority: 1, formulae: ['A1=1'], style: { font: { bold: true } } }] });
    const zip = await JSZip.loadAsync((await x.xlsx.writeBuffer()) as ArrayBuffer);
    await change(zip);
    return zip.generateAsync({ type: 'arraybuffer' });
  };
  const withNames = (names: Record<string, string>) => pack(async (zip) => {
    const xml = await zip.file('xl/workbook.xml')!.async('string');
    const list = Object.entries(names).map(([n, f]) => `<definedName name="${n}">${f}</definedName>`).join('');
    zip.file('xl/workbook.xml', xml.replace(/<definedNames>.*<\/definedNames>|<definedNames\/>/, '').replace('</sheets>', `</sheets><definedNames>${list}</definedNames>`));
  });

  it('does not expand names that refer to themselves, directly or through others', async () => {
    const start = performance.now();
    const loops: Record<string, string>[] = [
      { LOOP: Array(12).fill('LOOP').join('+') },
      { LOOP: Array(12).fill('BACK').join('+'), BACK: Array(12).fill('LOOP').join('+') },
    ];
    for (const names of loops) {
      const { doc, report } = await importXLSX(await withNames({ ...names, GOOD: 'HALF+HALF', HALF: '2.5' }), 'loop');
      const wb = Workbook.fromJSON(doc);
      expect([v(wb, 'A1'), wb.sheets[0].get(0, 0)!.f, v(wb, 'A2')]).toEqual(['#NAME?', 'LOOP', 6]);
      expect(report.lost.join(' ')).toContain('refer to themselves');
    }
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it('expands a name once and keeps the last result when the formula gets too long', async () => {
    // Each name doubles the one before: 2^40 terms.
    const names: Record<string, string> = { GOOD: '5', N0: '1' };
    for (let i = 1; i <= 40; i++) names['N' + i] = `N${i - 1}+N${i - 1}`;
    names.LOOP = 'N40';
    const { report } = await importXLSX(await withNames(names), 'doubling');
    expect(report.lost.join(' ')).toContain('too long');
    const long = await importXLSX(await withNames({ GOOD: '5', LOOP: '1' + '+1'.repeat(2045) }), 'long');
    const wb = Workbook.fromJSON(long.doc);
    expect(v(wb, 'A1')).toBe(2046);
  });

  it('counts worksheets before it reads them', () => {
    const sheets = (n: number, id: (i: number) => string) => Array.from({ length: n }, (_, i) => `<sheet name="S${i}" id="${id(i)}"/>`).join('');
    const read: string[] = [];
    const parts = (xml: string) => (name: string) => {
      read.push(name);
      return ({ 'xl/workbook.xml': `<workbook><sheets>${xml}</sheets></workbook>`, 'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="r" Type="x/worksheet" Target="worksheets/sheet1.xml"/></Relationships>', 'xl/worksheets/sheet1.xml': '<worksheet/>' } as Record<string, string>)[name];
    };
    expect(() => readParts(parts(sheets(65, () => 'r')), 64)).toThrow(/more than 64 worksheets/);
    expect(read).not.toContain('xl/worksheets/sheet1.xml');
    expect(() => readParts(parts(sheets(2, () => 'r')), 64)).toThrow(/same part/);
  });

  it('does not count chart sheets as worksheets', async () => {
    const x = new ExcelJS.Workbook();
    for (let i = 0; i < 40; i++) x.addWorksheet('S' + i).getCell('A1').value = i;
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync((await x.xlsx.writeBuffer()) as ArrayBuffer);
    const edit = async (path: string, change: (xml: string) => string) => zip.file(path, change(await zip.file(path)!.async('string')));
    const each = (f: (i: number) => string) => Array.from({ length: 30 }, (_, i) => f(i + 1)).join('');
    await edit('xl/workbook.xml', (xml) => xml.replace('</sheets>', each((i) => `<sheet name="Chart${i}" sheetId="${100 + i}" r:id="c${i}"/>`) + '</sheets>'));
    await edit('xl/_rels/workbook.xml.rels', (xml) => xml.replace('</Relationships>', each((i) => `<Relationship Id="c${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet" Target="chartsheets/sheet${i}.xml"/>`) + '</Relationships>'));
    await edit('[Content_Types].xml', (xml) => xml.replace('</Types>', each((i) => `<Override PartName="/xl/chartsheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.chartsheet+xml"/>`) + '</Types>'));
    for (let i = 1; i <= 30; i++) zip.file(`xl/chartsheets/sheet${i}.xml`, '<chartsheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>');
    const { doc } = await importXLSX(await zip.generateAsync({ type: 'arraybuffer' }), 'charts');
    expect(doc.sheets.map((s) => s.name)).toEqual(Array.from({ length: 40 }, (_, i) => 'S' + i));
  });

  it('limits the total text of shared formulas', async () => {
    const file = async (cells: number, formula: string) => {
      const x = new ExcelJS.Workbook();
      const ws = x.addWorksheet('S');
      ws.getCell('B1').value = { formula, result: 1 };
      for (let r = 2; r <= cells; r++) ws.getCell(r, 2).value = { sharedFormula: 'B1', result: 1 } as ExcelJS.CellSharedFormulaValue;
      return (await x.xlsx.writeBuffer()) as ArrayBuffer;
    };
    const long = 'A1' + '+1'.repeat(2000);
    const { doc } = await importXLSX(await file(3, long), 'shared');
    expect(Workbook.fromJSON(doc).sheets[0].get(2, 1)!.f).toBe('A3' + '+1'.repeat(2000));
    await expect(importXLSX(await file(4100, long), 'shared')).rejects.toThrow(/shared formulas in this file are too large/);
    // A formula that is too long is converted once, not for every cell.
    const tooLong = await file(20_000, 'A1' + '+1'.repeat(3000));
    const start = performance.now();
    const { report } = await importXLSX(tooLong, 'long');
    expect(report.lost.join(' ')).toContain('replaced by their last results');
    expect(performance.now() - start).toBeLessThan(10_000);
  });

  it('refuses more names than a workbook can hold, and shortens long text to the size the server accepts', async () => {
    const names = Object.fromEntries(Array.from({ length: 4097 }, (_, i) => ['Area_' + i, 'S!$A$1:$B$2']));
    await expect(importXLSX(await withNames(names), 'names')).rejects.toThrow(/4,096 named ranges/);
    const x = new ExcelJS.Workbook();
    const ws = x.addWorksheet('S');
    ws.getCell('A1').value = '€'.repeat(20_000);
    ws.getCell('B2').value = 1;
    ws.getCell('B2').note = 'é'.repeat(20_000);
    const { doc, report } = await importXLSX((await x.xlsx.writeBuffer()) as ArrayBuffer, 'text');
    const s = Workbook.fromJSON(doc).sheets[0];
    const size = (t: unknown) => new TextEncoder().encode(String(t)).length;
    expect([size(s.get(0, 0)!.v), size(s.get(1, 1)!.note)]).toEqual([32_766, 32_768]);
    expect(report.lost.join(' ')).toContain('32,768 bytes');
  });

  it('limits the number of rules', async () => {
    const data = await pack(async (zip) => {
      const xml = await zip.file('xl/worksheets/sheet1.xml')!.async('string');
      zip.file('xl/worksheets/sheet1.xml', xml.replace(/<conditionalFormatting.*<\/conditionalFormatting>/, (rule) => rule.repeat(20_001)));
    });
    const { doc, report } = await importXLSX(data, 'rules');
    expect(doc.sheets[0].meta.condFormats).toHaveLength(20_000);
    expect(report.lost.join(' ')).toContain('more than 20,000 rules');
  });
});
