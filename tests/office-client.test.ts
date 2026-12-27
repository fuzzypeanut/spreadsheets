// Exchange with LibreOffice Calc. tests/office-client.sh runs the write step, LibreOffice, and the read step.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import ExcelJS from 'exceljs';
import { exportXLSX, importXLSX } from '../src/io/xlsx';
import { Workbook } from '../src/model/workbook';
import { DATA, EXCEL_RULES, FORMULAS } from './office-client/formulas';
import { book, show, v } from './helpers';

const out = process.env.OFFICE_CLIENT_OUT;
const back = process.env.OFFICE_CLIENT_BACK ?? 'tests/fixtures/libreoffice';

const catalog = () => book({ ...DATA, ...Object.fromEntries(FORMULAS.map((f, i) => ['H' + (i + 1), '=' + f])) });
/** One of everything that a normal workbook carries through Office. */
function ledger() {
  const wb = book({
    'Ledger!A1': 'Ledger', 'Ledger!A2': 'Item', 'Ledger!B2': 'Amount', 'Ledger!C2': 'Due', 'Ledger!A3': 'Paper', 'Ledger!B3': 12.5, 'Ledger!C3': '2024-02-29', 'Ledger!A4': 'Ink', 'Ledger!B4': 30, 'Ledger!C4': '2024-03-01',
    'Ledger!A5': 'Paper', 'Ledger!B5': 7.5, 'Ledger!C5': '2024-03-05', 'Ledger!B6': '=SUM(Amounts)', 'Ledger!C6': '=MAX(C3:C5)-MIN(C3:C5)',
    'Ledger!E3': '=UNIQUE(A3:A5)', 'Ledger!F3': '=COUNTA(UNIQUE(A3:A5))', 'Ledger!F4': '=@B3:B5', 'Ledger!F5': '=LET(total,SUM(B3:B5),total/COUNT(B3:B5))', 'Ledger!F6': '=SUM(B3:B5*2)', 'Ledger!G3': '=B3:B5*2',
    'Ledger!H3': '=NA()', "Lists of items!A1": 'Paper', "Lists of items!A2": 'Ink',
  }, ['Ledger', 'Lists of items']);
  const [s] = wb.sheets;
  const style = { bold: true, fill: '#ffee00' };
  wb.apply([
    { t: 'cell', s: s.id, r: 0, c: 0, cell: { v: 'Ledger', note: 'Checked', s: { bold: true, color: '#c00000', fill: '#ddeeff', halign: 'center', borders: { bottom: { style: 'medium', color: '#0000ff' } } } } },
    { t: 'name', name: 'Amounts', def: { name: 'Amounts', sheetId: s.id, rect: { r1: 2, c1: 1, r2: 4, c2: 1 } } },
    { t: 'meta', s: s.id, key: 'merges', value: [{ r1: 0, c1: 0, r2: 0, c2: 2 }] },
    { t: 'meta', s: s.id, key: 'frozen', value: { rows: 2, cols: 1 } },
    { t: 'hide', s: s.id, axis: 'row', i: 8, hidden: true },
    { t: 'meta', s: s.id, key: 'validations', value: [
      { id: 'v1', type: 'listRange', values: ["'Lists of items'!$A$1:$A$2"], strict: true, showDropdown: true, ranges: [{ r1: 2, c1: 0, r2: 99, c2: 0 }] },
      { id: 'v2', type: 'number', op: 'gte', values: ['0'], strict: true, ranges: [{ r1: 2, c1: 1, r2: 99, c2: 1 }] },
      { id: 'v3', type: 'date', op: 'between', values: ['2024-01-01', '2024-12-31'], strict: false, ranges: [{ r1: 2, c1: 2, r2: 99, c2: 2 }] },
      { id: 'v4', type: 'formula', values: ['LEN(D3)<=5'], strict: true, ranges: [{ r1: 2, c1: 3, r2: 99, c2: 3 }] },
    ] },
    { t: 'meta', s: s.id, key: 'condFormats', value: [
      { id: 'c1', type: 'gt', values: ['10'], style, ranges: [{ r1: 2, c1: 1, r2: 4, c2: 1 }] },
      { id: 'c2', type: 'textContains', values: ['Pap'], style, ranges: [{ r1: 2, c1: 0, r2: 4, c2: 0 }] },
      { id: 'c3', type: 'formula', values: ['$B3>20'], style, ranges: [{ r1: 2, c1: 2, r2: 4, c2: 2 }] },
    ] },
  ]);
  return wb;
}
const load = async (name: string) => {
  const { doc, report } = await importXLSX(Uint8Array.from(readFileSync(`${back}/${name}.xlsx`)).buffer, name);
  return { wb: Workbook.fromJSON(doc), report };
};

it.each(EXCEL_RULES)('follows Excel for %s', (f, expected) => {
  expect(v(book({ ...DATA, H1: '=' + f }), 'H1')).toBe(expected);
});

it.runIf(out)('writes the files for LibreOffice', async () => {
  mkdirSync(out!, { recursive: true });
  for (const [name, wb] of Object.entries({ formulas: catalog(), ledger: ledger() })) {
    const { data, report } = await exportXLSX(wb);
    expect(report.lost).toEqual([]);
    writeFileSync(`${out}/${name}.xlsx`, new Uint8Array(data));
  }
  // A wrong stored result shows whether LibreOffice calculated anything.
  const x = new ExcelJS.Workbook();
  x.addWorksheet('Probe').getCell('A1').value = { formula: '1+1', result: 999 };
  writeFileSync(`${out}/probe.xlsx`, new Uint8Array((await x.xlsx.writeBuffer()) as ArrayBuffer));
});

describe.skipIf(out)('files that LibreOffice recalculated and wrote', () => {
  it('has the same results for every formula in the catalog', async () => {
    const x = new ExcelJS.Workbook();
    await x.xlsx.load(Uint8Array.from(readFileSync(back + '/formulas.xlsx')).buffer);
    const here = catalog(), different: string[] = [];
    FORMULAS.forEach((f, i) => {
      const mine = v(here, 'H' + (i + 1));
      const cell = x.worksheets[0].getCell('H' + (i + 1));
      let theirs = cell.result as unknown;
      if (theirs instanceof Date) theirs = (theirs.getTime() - Date.UTC(1899, 11, 30)) / 86_400_000;
      if (theirs && typeof theirs === 'object') theirs = (theirs as { error: string }).error;
      const same = typeof mine === 'number' && typeof theirs === 'number' ? Math.abs(mine - theirs) <= 1e-7 * Math.max(1e-3, Math.abs(theirs)) : mine === theirs;
      if (!same) different.push(`${f}: here ${mine}, LibreOffice ${theirs}`);
    });
    expect(different).toEqual([]);
  });

  it('was recalculated', async () => {
    expect((await load('probe')).report.lost).toEqual([]);
  });

  it.each(['formulas', 'ledger', 'features'])('imports %s without a difference or a loss', async (name) => {
    expect((await load(name)).report.lost.filter((x) => !/^Excel tables/.test(x))).toEqual([]);
  });

  it('keeps rules, names, arrays, merges and styles of the ledger', async () => {
    const { wb } = await load('ledger');
    const before = ledger(), [s] = wb.sheets, [old] = before.sheets;
    for (const a of ['A1', 'B6', 'C6', 'E3', 'E4', 'F3', 'F4', 'F5', 'F6', 'G3', 'G5', 'H3']) expect(v(wb, a), a).toBe(v(before, a));
    for (const a of ['C3', 'B3']) expect(show(wb, a), a).toBe(show(before, a));
    for (const [r, c] of [[5, 1], [2, 4], [2, 5], [3, 5], [4, 5], [2, 6]]) expect(s.get(r, c)!.f).toBe(old.get(r, c)!.f);
    const simple = (x: typeof s) => x.meta.validations.map(({ id: _, ...rule }) => ({ ...rule, values: rule.values.filter(Boolean) })).sort((a, b) => a.ranges[0].c1 - b.ranges[0].c1);
    expect(simple(s)).toEqual(simple(old).map((rule) => ({ ...rule, ranges: rule.ranges })));
    expect(s.meta.condFormats.map((c) => [c.type, c.values, c.style.fill, c.style.bold])).toEqual(expect.arrayContaining(old.meta.condFormats.map((c) => [c.type, c.values, c.style.fill, c.style.bold])));
    expect([s.meta.merges, s.meta.frozen, s.meta.hiddenRows]).toEqual([old.meta.merges, old.meta.frozen, old.meta.hiddenRows]);
    const head = s.get(0, 0)!;
    expect([head.note, head.s!.bold, head.s!.color, head.s!.fill, head.s!.halign]).toEqual(['Checked', true, '#c00000', '#ddeeff', 'center']);
    expect([...wb.names.keys()]).toEqual(['AMOUNTS']);
  });
});
