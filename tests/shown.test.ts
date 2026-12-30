import { describe, expect, it } from 'vitest';
import { Workbook } from '../src/model/workbook';
import { describe as describeSource, label, moved, shownTable, type Move, type RangeSource, type ShownTable } from '../src/model/shown';
import { make, ShownContent } from '../src/native/shown';
import type { ChangeEvent } from '../src/model/workbook';
import type { Cell } from '../src/model/types';

function book(cells: [number, number, Cell][] = []) {
  const json = Workbook.blank().toJSON();
  json.title = 'Costs';
  json.sheets[0].cells = cells;
  return Workbook.fromJSON(json);
}
const range = (wb: Workbook, r1: number, c1: number, r2: number, c2: number, head: Partial<RangeSource> = {}): RangeSource =>
  ({ kind: 'range', sheet: wb.sheets[0].id, r1, c1, r2, c2, headerRow: false, headerColumn: false, ...head });
const texts = (table: unknown) => (table as ShownTable).rows.map((row) => row.map((cell) => cell.text));

describe('content for other applications', () => {
  it('shows results as people see them, with real headers', () => {
    const wb = book([[0, 0, { v: 'Item' }], [0, 1, { v: 'Price' }], [1, 0, { v: 'Tea' }], [1, 1, { f: '1+1.5', s: { bold: true } }]]);
    expect(shownTable(wb, range(wb, 0, 0, 1, 1, { headerRow: true, headerColumn: true }))).toEqual({ columns: 2, rows: [
      [{ text: 'Item', header: 'column' }, { text: 'Price', header: 'column' }],
      [{ text: 'Tea', header: 'row' }, { text: '2.5', align: 'right', bold: true }],
    ] });
  });

  it('leaves out hidden rows and columns, also inside merged cells', () => {
    const wb = book([[0, 0, { v: 'a' }], [1, 0, { v: 'secret' }], [2, 0, { v: 'c' }], [0, 1, { v: 'private' }], [0, 2, { v: 'd' }], [2, 2, { v: 'e' }]]);
    const s = wb.sheets[0].id;
    wb.apply([{ t: 'hide', s, axis: 'row', i: 1, hidden: true }, { t: 'hide', s, axis: 'col', i: 1, hidden: true }]);
    const table = shownTable(wb, range(wb, 0, 0, 2, 2));
    expect(texts(table)).toEqual([['a', 'd'], ['c', 'e']]);
    expect(JSON.stringify(table)).not.toMatch(/secret|private/);
  });

  it('refuses what is too large and what is not calculated', () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    expect(shownTable(wb, range(wb, 0, 0, 200, 0))).toBe('large');
    wb.apply([{ t: 'insert', s: wb.sheets[0].id, axis: 'col', i: 1, n: 40 }]);
    expect(shownTable(wb, range(wb, 0, 0, 0, 50))).toBe('large');
    const heavy = book(Array.from({ length: 60 }, (_, r) => [r, 0, { v: 'x'.repeat(30_000) }] as [number, number, Cell]));
    expect(shownTable(heavy, range(heavy, 0, 0, 59, 0))).toBe('large');
    expect(shownTable(wb, { ...range(wb, 0, 0, 0, 0), sheet: 'none' })).toBe('gone');
  });

  it('makes one line of plain text of a name', () => {
    const bidi = String.fromCharCode(0x202e);
    expect(label(' a\n\tb' + bidi + 'c  d' + String.fromCharCode(0xd800), 200)).toBe('a bc d' + String.fromCharCode(0xfffd));
    expect([...label('é'.repeat(300), 200)]).toHaveLength(200);
    const wb = book([[0, 0, { v: 'Item' }]]);
    const source = range(wb, 0, 0, 0, 1, { headerRow: true });
    expect(describeSource(wb, source, shownTable(wb, source) as ShownTable)).toEqual({
      name: 'Costs, Sheet1, A1:B1', alt: 'Table with 1 row and 2 columns: Item' });
  });

  it('follows a range through inserted and deleted rows, and through undo', () => {
    const move = (t: 'insert' | 'delete', i: number, n: number, replayed = false) => ({ t, s: 's', axis: 'row', i, n, replayed }) as Move;
    const start = { r1: 4, c1: 0, r2: 8, c2: 2 };
    expect(moved('s', start, [move('insert', 0, 2)])).toMatchObject({ r1: 6, r2: 10 });
    expect(moved('other', start, [move('insert', 0, 2)])).toEqual(start);
    expect(moved('s', start, [move('delete', 7, 4)])).toMatchObject({ r1: 4, r2: 6 });
    expect(moved('s', start, [move('delete', 7, 4), move('insert', 7, 4, true)])).toEqual(start);
    expect(moved('s', start, [move('delete', 3, 9)])).toBeNull();
    expect(moved('s', start, [move('delete', 3, 9), move('insert', 3, 9, true)])).toEqual(start);
    // Only an undo brings the range back. New rows at the same place are other rows.
    expect(moved('s', start, [move('delete', 3, 9), move('insert', 3, 9)])).toBeNull();
  });
});

describe('keeping it present', () => {
  function setup(wb: Workbook, results: Record<string, unknown>[], revision = 5) {
    const sent: Record<string, unknown>[] = [];
    const state = { revision, settled: true, refuse: [] as unknown[] };
    const edits: { revision: number; delta: unknown }[] = [];
    const request = async (path: string, options?: RequestInit) => {
      if (path.includes('operation=sync')) return { reset: false, edits: edits.filter((edit) => edit.revision > Number(/since=(\d+)/.exec(path)![1])) };
      if (!options?.method) return { results: structuredClone(results) };
      const refusal = state.refuse.shift();
      if (refusal) throw refusal;
      const body = JSON.parse(String(options.body));
      sent.push(body);
      const row = results.find(({ id }) => id === body.id)!;
      Object.assign(row, { place: body.revision, revision: body.revision, ...(body.source ? { source: body.source } : {}) });
      return { saved: true };
    };
    const shown = new ShownContent(request as never, 'book', () => (state.settled ? { wb, revision: state.revision } : undefined), revision);
    wb.onChange((event: ChangeEvent) => shown.changed(event));
    const save = () => { shown.saving(); state.revision++; shown.saved(state.revision); };
    return { sent, state, edits, shown, save };
  }
  const row = (source: unknown, more = {}) => ({ id: 'one', shared: true, source, place: 5, revision: 5, state: 'ready', mark: '', ...more });

  it('stores a changed range again at its new place, and says when nothing changed', async () => {
    const wb = book([[0, 0, { v: 'a' }], [1, 0, { v: 'b' }]]);
    const s = wb.sheets[0].id;
    const results = [row(range(wb, 0, 0, 1, 0))];
    const { sent, shown, save } = setup(wb, results);
    await shown.renew();
    expect(sent).toEqual([]);
    wb.apply([{ t: 'insert', s, axis: 'row', i: 0, n: 1 }]);
    save();
    await shown.renew();
    expect(sent).toMatchObject([{ action: 'store', from: 5, revision: 6, source: { r1: 1, r2: 2 } }]);
    expect(texts((sent[0].content as { table: unknown }).table)).toEqual([['a'], ['b']]);
    results[0].mark = (sent[0].content as { mark: string }).mark;
    wb.apply([{ t: 'cell', s, r: 9, c: 9, cell: { v: 1 } }]);
    save();
    await shown.renew();
    expect(sent[1]).toEqual({ id: 'one', action: 'same', from: 6, revision: 7 });
  });

  it('waits for the save, and says when the range is gone', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const { sent, state, shown, save } = setup(wb, [row(range(wb, 0, 0, 0, 0))]);
    wb.apply([{ t: 'delete', s: wb.sheets[0].id, axis: 'row', i: 0, n: 1 }]);
    state.settled = false;
    await shown.renew();
    expect(sent).toEqual([]);
    save();
    state.settled = true;
    await shown.renew();
    expect(sent).toEqual([{ id: 'one', action: 'gone', from: 5, revision: 6 }]);
  });

  it('never guesses a place after changes that it did not see', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const known = setup(wb, [row(range(wb, 0, 0, 0, 0), { place: 3, revision: 3 })]);
    known.edits.push({ revision: 4, delta: { cells: [] } }, { revision: 5, delta: { cells: [] } });
    await known.shown.renew();
    expect(known.sent).toHaveLength(1);
    const unknown = setup(wb, [row(range(wb, 0, 0, 0, 0), { place: 3, revision: 3 })]);
    unknown.edits.push({ revision: 4, delta: { cells: [], sheets: [] } }, { revision: 5, delta: { cells: [] } });
    await unknown.shown.renew();
    expect(unknown.sent).toEqual([]);
  });

  it('forgets where a range is when a save without an answer had some of the moves', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const { sent, edits, shown, state } = setup(wb, [row(range(wb, 0, 0, 0, 0))]);
    wb.apply([{ t: 'insert', s: wb.sheets[0].id, axis: 'row', i: 0, n: 1 }]);
    shown.saving();
    shown.unsure();
    expect(shown.moving).toBe(true);
    edits.push({ revision: 6, delta: { cells: [] } }, { revision: 7, delta: { cells: [], sheets: [] } });
    state.revision = 7;
    shown.saved(7);
    expect(await shown.list()).toMatchObject([{ state: 'unsure' }]);
    expect(sent).toEqual([]);
    expect(await shown.choose('one', range(wb, 1, 0, 1, 0))).toBe('stored');
    expect(sent).toMatchObject([{ action: 'choose', from: 5, revision: 7 }]);
  });

  it('reads the list again after another editor was faster', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const { sent, state, shown, save } = setup(wb, [row(range(wb, 0, 0, 0, 0))]);
    save();
    state.refuse.push({ status: 409 });
    await shown.renew();
    expect(sent).toHaveLength(1);
  });

  it('leaves the private copies of others alone', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const { sent, shown, save } = setup(wb, [row(range(wb, 0, 0, 0, 0), { shared: false })]);
    save();
    await shown.renew();
    expect(sent).toEqual([]);
  });

  it('gives the same mark for the same content only', async () => {
    const wb = book([[0, 0, { v: 'a' }]]);
    const mark = async () => (await make(wb, range(wb, 0, 0, 0, 0)) as { mark: string }).mark;
    const first = await mark();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await mark()).toBe(first);
    wb.apply([{ t: 'cell', s: wb.sheets[0].id, r: 0, c: 0, cell: { v: 'b' } }]);
    expect(await mark()).not.toBe(first);
  });
});
