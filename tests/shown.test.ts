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
    const move = (t: 'insert' | 'delete', i: number, n: number, replayed?: 'undo' | 'redo') => ({ t, s: 's', axis: 'row', i, n, replayed }) as Move;
    const start = { r1: 4, c1: 0, r2: 8, c2: 2 };
    expect(moved('s', start, [move('insert', 0, 2)])).toMatchObject({ r1: 6, r2: 10 });
    expect(moved('other', start, [move('insert', 0, 2)])).toEqual(start);
    expect(moved('s', start, [move('delete', 7, 4)])).toMatchObject({ r1: 4, r2: 6 });
    expect(moved('s', start, [move('delete', 7, 4), move('insert', 7, 4, 'undo')])).toEqual(start);
    expect(moved('s', start, [move('delete', 3, 9)])).toBeNull();
    expect(moved('s', start, [move('delete', 3, 9), move('insert', 3, 9, 'undo')])).toEqual(start);
    // The undo of an insert is a delete, and does not hide the change before it.
    expect(moved('s', start, [move('delete', 8, 1), move('insert', 0, 1), move('delete', 0, 1, 'undo'), move('insert', 8, 1, 'undo')])).toEqual(start);
    expect(moved('s', start, [move('insert', 4, 1), move('delete', 4, 1, 'undo'), move('insert', 4, 1, 'redo')])).toMatchObject({ r1: 5, r2: 9 });
    // Without the change that it takes back, nobody knows what an undo gives back at the edge.
    expect(moved('s', start, [move('insert', 9, 1, 'undo')])).toBe('unknown');
    expect(moved('s', start, [move('insert', 4, 1, 'undo')])).toBe('unknown');
    expect(moved('s', start, [move('insert', 6, 1, 'undo')])).toMatchObject({ r1: 4, r2: 9 });
    // Only an undo brings the range back. New rows at the same place are other rows.
    expect(moved('s', start, [move('delete', 3, 9), move('insert', 3, 9)])).toBeNull();
  });
});

describe('keeping it present', () => {
  function setup(wb: Workbook, results: Record<string, unknown>[], revision = 5) {
    const sent: Record<string, unknown>[] = [];
    const state = { revision, wb, settled: true, refuse: [] as unknown[], sync: () => {} };
    const edits: { revision: number; delta: unknown }[] = [];
    const request = async (path: string, options?: RequestInit) => {
      if (path.includes('operation=sync')) state.sync();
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
    const shown = new ShownContent(request as never, 'book', () => (state.settled ? { wb: state.wb, revision: state.revision } : undefined), revision);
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

  const rows = () => book(Array.from({ length: 9 }, (_, r) => [r, 0, { v: 'r' + r }] as [number, number, Cell]));
  const last = (sent: Record<string, unknown>[]) => texts((sent.at(-1)!.content as { table: unknown }).table).flat();

  it('gives back a deleted edge row after an undo, also when both were saved', async () => {
    const wb = rows();
    const s = wb.sheets[0].id;
    const { sent, shown, save } = setup(wb, [row(range(wb, 2, 0, 4, 0))]);
    for (const [i, left] of [[4, ['r2', 'r3']], [2, ['r3', 'r4']]] as const) {
      wb.apply([{ t: 'delete', s, axis: 'row', i, n: 1 }]);
      save();
      await shown.renew();
      expect(last(sent)).toEqual(left);
      wb.undo();
      save();
      await shown.renew();
      expect(last(sent)).toEqual(['r2', 'r3', 'r4']);
    }
  });

  it('does not bring back an earlier range after a person chose another one', async () => {
    const wb = rows();
    const results = [row(range(wb, 2, 0, 4, 0))];
    const { sent, shown, save } = setup(wb, results);
    wb.apply([{ t: 'delete', s: wb.sheets[0].id, axis: 'row', i: 4, n: 1 }]);
    save();
    await shown.renew();
    expect(await shown.choose('one', range(wb, 6, 0, 7, 0))).toBe('stored');
    expect(last(sent)).toEqual(['r7', 'r8']);
    wb.undo();
    save();
    await shown.renew();
    expect(last(sent)).toEqual(['r7', 'r8']);
    expect(sent.at(-1)).toMatchObject({ source: { r1: 7, r2: 8 } });
  });

  it('keeps the choice of a person when the deletion of the earlier range is undone', async () => {
    const wb = rows();
    const { sent, shown, save } = setup(wb, [row(range(wb, 2, 0, 4, 0))]);
    wb.apply([{ t: 'delete', s: wb.sheets[0].id, axis: 'row', i: 2, n: 3 }]);
    save();
    await shown.renew();
    expect(sent.at(-1)).toMatchObject({ action: 'gone' });
    expect(await shown.choose('one', range(wb, 4, 0, 5, 0))).toBe('stored');
    wb.undo();
    save();
    await shown.renew();
    expect(last(sent)).toEqual(['r7', 'r8']);
  });

  it('is back at the start after everything was undone, whatever the changes were', () => {
    let seed = 7;
    const pick = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let run = 0; run < 60; run++) {
      const wb = rows();
      const s = wb.sheets[0].id;
      const moves: Move[] = [];
      wb.onChange((event) => { for (const op of event.ops) if (op.t === 'insert' || op.t === 'delete') moves.push({ ...op, replayed: event.replayed }); });
      let open = 0;
      for (let step = 0; step < 12; step++) {
        const what = pick(4);
        if (what === 0 && open) { wb.undo(); open--; }
        else if (what === 1 && wb.redo()) open++;
        else { wb.apply([{ t: pick(2) ? 'insert' : 'delete', s, axis: 'row', i: pick(8), n: 1 + pick(4) }]); open++; }
      }
      while (open--) wb.undo();
      expect(moved(s, { r1: 2, c1: 0, r2: 4, c2: 0 }, moves)).toEqual({ r1: 2, c1: 0, r2: 4, c2: 0 });
    }
  });

  it('leaves the range to a person when another page saved the deletion that is undone', async () => {
    const wb = rows();
    const results = [row(range(wb, 2, 0, 4, 0))];
    const { sent, shown, save } = setup(wb, results);
    wb.apply([{ t: 'delete', s: wb.sheets[0].id, axis: 'row', i: 4, n: 1 }]);
    save();
    // Another editor chose the shorter range in the meantime.
    Object.assign(results[0], { place: 6, revision: 6, source: range(wb, 2, 0, 3, 0) });
    wb.undo();
    save();
    expect(await shown.list()).toMatchObject([{ state: 'unsure' }]);
    expect(sent).toEqual([]);
  });

  it('does not use old coordinates when the workbook is replaced while it asks for changes', async () => {
    const wb = rows();
    const { sent, edits, shown, state } = setup(wb, [row(range(wb, 2, 0, 4, 0), { place: 3, revision: 3 })]);
    const replaced = rows();
    replaced.apply([{ t: 'insert', s: replaced.sheets[0].id, axis: 'row', i: 0, n: 1 }]);
    edits.push({ revision: 4, delta: { cells: [] } }, { revision: 5, delta: { cells: [] } });
    state.sync = () => { state.wb = replaced; state.revision = 6; shown.reset(6); };
    await shown.renew();
    expect(sent).toEqual([]);
  });

  it('keeps a move for the next save when it was made while an earlier save was sent again', async () => {
    const wb = rows();
    const s = wb.sheets[0].id;
    const results = [row(range(wb, 2, 0, 4, 0))];
    const { sent, shown, state } = setup(wb, results);
    wb.apply([{ t: 'insert', s, axis: 'row', i: 8, n: 1 }]);
    shown.saving();
    wb.apply([{ t: 'insert', s, axis: 'row', i: 0, n: 1 }]);
    shown.unsure();
    shown.saved(7);
    // Another editor chooses the range at that revision, which does not have the second insert.
    Object.assign(results[0], { place: 7, revision: 7 });
    shown.saving();
    state.revision = 8;
    shown.saved(8);
    await shown.renew();
    expect(last(sent)).toEqual(['r2', 'r3', 'r4']);
    expect(sent.at(-1)).toMatchObject({ source: { r1: 3, r2: 5 } });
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
