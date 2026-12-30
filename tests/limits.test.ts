import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { refused } from '../src/model/limits';
import { importXLSX } from '../src/io/xlsx';
import { EXAMPLES } from '../src/examples/examples';
import { Workbook, sheetJSON } from '../src/model/workbook';
import type { Op, SheetMeta, WorkbookJSON } from '../src/model/types';

const workbook = () => {
  const wb = Workbook.blank();
  return { wb, s: wb.sheets[0].id };
};
const meta = (key: keyof SheetMeta, value: unknown): Op => ({ t: 'meta', s: workbook().s, key, value });
const cell = (content: object, r = 0, c = 0): Op => ({ t: 'cell', s: 'sheet', r, c, cell: content });
const check = (...ops: Op[]) => refused(ops, workbook().wb);

describe('what the service stores', () => {
  it('has the same answer as the service for every shared example', () => {
    const examples = JSON.parse(readFileSync(join(process.cwd(), 'backend/stored-text.json'), 'utf8'));
    const op = ({ key, style, text = '', repeat = 0, title, sheet, dims, frozen, merges, scale, colors }: any): Op => {
      const long = (value: string) => value + 'é'.repeat(repeat);
      const added = sheetJSON(sheet === undefined ? 'New' : long(sheet));
      if (title !== undefined) return { t: 'title', title: long(title) };
      if (dims) added.meta.dims = dims;
      if (frozen) added.meta.frozen = frozen;
      if (merges) added.meta.merges = Array(merges).fill({ r1: 0, r2: 0, c1: 0, c2: 1 });
      if (scale) return meta('condFormats', [{ scale }]);
      if (colors) return meta('charts', [{ colors }]);
      if (key || style) return cell(style ? { s: { [style]: long(text) } } : { [key]: long(text) });
      return { t: 'addSheet', sheet: added, index: 1 };
    };
    expect(examples.filter((example: any) => !check(op(example)) !== example.stored)).toEqual([]);
  });

  it('names the limit, also for a text inside a list', () => {
    expect(check(cell({ v: 'x'.repeat(33_000) }))).toMatch(/^A cell can have at most 32,768 bytes, and this text has 33,000\./);
    expect(check(cell({ f: 'A1+'.repeat(1500) }))).toMatch(/^A formula can have at most 4,096 bytes, and this one has 4,500\./);
    expect(check(meta('validations', [{ values: ['x'.repeat(33_000)] }]))).toMatch(/32,768/);
    expect(check(cell({ v: 1 }), cell({ v: 'x' }), { t: 'cell', s: 'sheet', r: 1, c: 1, cell: null })).toBeUndefined();
  });

  it('refuses nothing in the example workbooks and the imported test files', { timeout: 60_000 }, async () => {
    const books: [string, WorkbookJSON][] = EXAMPLES.map(({ id, build }) => [id, build()]);
    for (const folder of ['tests/fixtures', 'tests/fixtures/libreoffice']) {
      for (const name of readdirSync(folder).filter((file) => file.endsWith('.xlsx'))) {
        // Some of the files are there to be refused by the import.
        const { doc } = await importXLSX(Uint8Array.from(readFileSync(join(folder, name))).buffer, name).catch(() => ({ doc: null }));
        if (doc) books.push([name, doc]);
      }
    }
    expect(books.length).toBeGreaterThan(EXAMPLES.length);
    const { wb } = workbook();
    expect(books.map(([name, doc]) => [name, refused([{ t: 'title', title: doc.title },
      ...doc.sheets.map((sheet): Op => ({ t: 'addSheet', sheet, index: 1 })), ...doc.names.map((def): Op => ({ t: 'name', name: def.name, def }))], wb)])
      .filter(([, problem]) => problem)).toEqual([]);
  });

  it('counts what a workbook has after the changes', () => {
    const { wb, s } = workbook();
    const rows = (count: number, t: 'size' | 'hide') => Array.from({ length: count }, (_, i): Op => t === 'size' ? { t, s, axis: 'row', i, size: 30 } : { t, s, axis: 'row', i, hidden: true });
    expect(refused(rows(20_000, 'size'), wb)).toBeUndefined();
    expect(refused(rows(20_001, 'size'), wb)).toMatch(/20,000/);
    expect(refused(rows(20_001, 'hide'), wb)).toMatch(/20,000/);
    expect(refused([...rows(20_001, 'hide'), { t: 'hide', s, axis: 'row', i: 0, hidden: false }], wb)).toBeUndefined();
    expect([refused([meta('tabColor', '#ff0000')], wb), refused([meta('tabColor', null)], wb), refused([meta('tabColor', 'red')], wb)]).toEqual([undefined, undefined, 'This color cannot be stored.']);
    const sheets = (count: number) => Array.from({ length: count }, (_, i): Op => ({ t: 'addSheet', sheet: sheetJSON('S' + i), index: 1 }));
    expect(refused(sheets(63), wb)).toBeUndefined();
    expect(refused(sheets(64), wb)).toMatch(/64 sheets/);
    const names = (count: number) => Array.from({ length: count }, (_, i): Op => ({ t: 'name', name: 'n_' + i, def: { name: 'n_' + i, sheetId: s, rect: { r1: 0, r2: 0, c1: 0, c2: 0 } } }));
    expect(refused(names(4096), wb)).toBeUndefined();
    expect(refused(names(4097), wb)).toMatch(/4,096/);
    const full = sheetJSON('Full');
    full.cells = Array.from({ length: 450_000 }, (_, i) => [i, 0, { v: 1 }]);
    expect(refused([{ t: 'addSheet', sheet: full, index: 1 }], wb)).toBeUndefined();
    wb.apply([{ t: 'cell', s, r: 0, c: 0, cell: { v: 1 } }]);
    expect(refused([{ t: 'addSheet', sheet: full, index: 1 }], wb)).toMatch(/450,000/);
    expect(refused([{ t: 'insert', s, axis: 'col', i: 0, n: 16_384 }], wb)).toMatch(/16,384 columns/);
    expect(refused([{ t: 'cell', s, r: 0, c: 16_384, cell: { v: 1 } }], wb)).toMatch(/16,384 columns/);
  });

  it('has no name without its sheet and no more frozen rows than rows, and Undo brings both back', () => {
    const { wb, s } = workbook();
    wb.apply([{ t: 'addSheet', sheet: sheetJSON('Second', 'second'), index: 1 }]);
    wb.apply([{ t: 'name', name: 'total', def: { name: 'total', sheetId: 'second', rect: { r1: 0, r2: 0, c1: 0, c2: 0 } } }]);
    wb.apply([{ t: 'removeSheet', s: 'second' }]);
    expect(wb.toJSON().names).toEqual([]);
    wb.undo();
    expect(wb.toJSON().names).toHaveLength(1);
    wb.apply([{ t: 'meta', s, key: 'frozen', value: { rows: 3, cols: 2 } }]);
    wb.apply([{ t: 'delete', s, axis: 'row', i: 0, n: 999 }]);
    expect(wb.sheet(s).meta).toMatchObject({ dims: { rows: 1 }, frozen: { rows: 1, cols: 2 } });
    wb.undo();
    expect(wb.sheet(s).meta).toMatchObject({ dims: { rows: 1000 }, frozen: { rows: 3, cols: 2 } });
  });
});
