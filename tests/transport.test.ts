import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { request } from '../../sdk-typescript/src/transport';
import { Workbook } from '../src/model/workbook';
import type { WorkbookJSON } from '../src/model/types';
import { untilAvailable } from '../src/native/availability';
import { withCells } from '../src/native/delta';
import { hostedServices } from '../src/native/services';
import { App } from '../src/ui/state.svelte';

// The editor on the platform's own transport. Only `fetch` is simulated.
const base = '/api/v1/plugins/org.fuzzypeanut.spreadsheets';
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const page = () => new Response('<!doctype html><title>Please wait</title>', { headers: { 'Content-Type': 'text/html' } });
const brokenOff = () => new Response(new ReadableStream({
  start(body) { body.enqueue(new TextEncoder().encode('{"id":"book","rev')); body.error(new TypeError('network error')); },
}));

/** The revision and replay rules of the service for one workbook. */
class Service {
  revision = 1;
  writes: { key: string; body: string; applied: boolean }[] = [];
  receipts = new Map<string, number>();
  /** Answers one write in place of the service, which may have stored it. */
  lose?: { stored: boolean; answer: () => Response };
  reads: (() => Response)[] = [];

  constructor(public content: any = Workbook.blank().toJSON()) {
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => this.answer(new URL(path, 'https://fp.example').searchParams, init));
  }
  private answer(query: URLSearchParams, init: RequestInit) {
    const operation = query.get('operation');
    if (operation === 'sync') return json({ revision: this.revision, role: 'owner', peers: [], reset: true, edits: [] });
    if (operation === 'draft-key') return json({}, 503);
    if (init.method !== 'PUT') return this.reads.shift()?.() ?? json({ id: 'book', revision: this.revision, role: 'owner', content: this.content });
    const headers = new Headers(init.headers);
    const [key, body] = [headers.get('Idempotency-Key')!, String(init.body)];
    const lost = this.lose;
    this.lose = undefined;
    if (lost && !lost.stored) {
      this.writes.push({ key, body, applied: false });
      return lost.answer();
    }
    const known = this.receipts.get(key);
    if (known === undefined && headers.get('If-Match') !== `"${this.revision}"`) return json({ code: 'STALE' }, 412);
    this.writes.push({ key, body, applied: known === undefined });
    if (known === undefined) {
      const change = JSON.parse(body);
      this.content = operation === 'edit' ? withCells(this.content, change) : change.content;
      this.receipts.set(key, ++this.revision);
    }
    return lost?.answer() ?? json({ id: 'book', revision: this.receipts.get(key) });
  }
}
const services = () => hostedServices((path, options) => request(base + path, options), 'ana', 'household', () => true);
const value = (content: WorkbookJSON) => content.sheets[0].cells.find(([row, col]) => !row && !col)?.[2].v;

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); vi.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

for (const [answer, name] of [[brokenOff, 'breaks off'], [page, 'is a page of a proxy']] as const) {
  for (const stored of [true, false]) {
    it(`saves once and by itself when the answer ${name} and the edit was ${stored ? '' : 'not '}stored`, async () => {
      const service = new Service();
      const app = new App(services());
      await app.openDocument('book');
      const edit = (v: string) => {
        app.wb.applyCollaborativeCells([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v } }]);
        (app as unknown as { scheduleSave(): void }).scheduleSave();
      };
      service.lose = { stored, answer };
      edit('First');
      await vi.advanceTimersByTimeAsync(20_000);
      expect([app.saving, value(service.content)]).toEqual(['saved', 'First']);
      expect(service.writes).toHaveLength(2);
      expect(service.writes[1]).toMatchObject({ key: service.writes[0].key, body: service.writes[0].body });
      expect(service.writes.filter(write => write.applied)).toHaveLength(1);
      edit('Second');
      await vi.advanceTimersByTimeAsync(20_000);
      expect([app.saving, value(service.content), service.revision]).toEqual(['saved', 'Second', 3]);
      app.dispose();
    });
  }
}

it('repeats a save of the whole workbook with the same identifier', async () => {
  const service = new Service();
  const { persistence } = services();
  const large = (v: string) => withCells(service.content, { cells: [{ sheet: service.content.sheets[0].id,
    entries: Array.from({ length: 50_001 }, (_, row) => [row, 0, { v }]) }] });
  await persistence.load('book');
  service.lose = { stored: true, answer: page };
  const doc = large('a');
  await expect(persistence.save('book', doc)).rejects.toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN' });
  await persistence.save('book', doc);
  await persistence.save('book', large('b'));
  expect(service.writes.map(write => write.applied)).toEqual([true, false, true]);
  expect(service.writes[1].key).toBe(service.writes[0].key);
  expect([value(service.content), service.revision]).toEqual(['b', 3]);
});

it('keeps a later change of a member when a named version is confirmed after it', async () => {
  const service = new Service();
  const app = new App(services());
  await app.openDocument('book');
  service.lose = { stored: true, answer: page };
  await expect(app.saveRevision('Draft')).rejects.toMatchObject({ code: 'OPERATION_OUTCOME_UNKNOWN' });
  service.content = withCells(service.content, { cells: [{ sheet: app.sheetId, entries: [[5, 0, { v: 'Ben' }]] }] });
  service.revision++;
  await vi.advanceTimersByTimeAsync(5000);
  expect(app.wb.value(app.sheetId, 5, 0)).toBe('Ben');
  app.wb.applyCollaborativeCells([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v: 'Ana' } }]);
  (app as unknown as { scheduleSave(): void }).scheduleSave();
  await vi.advanceTimersByTimeAsync(20_000);
  expect([app.saving, value(service.content), service.revision]).toEqual(['saved', 'Ana', 4]);
  expect(service.content.sheets[0].cells.find(([row]: [number]) => row === 5)?.[2].v).toBe('Ben');
  app.dispose();
});

it('waits while a proxy answers for the service as a workbook opens', async () => {
  const service = new Service();
  service.reads = [page, page];
  const app = new App(services());
  const opened = untilAvailable(() => app.openDocument('book'), () => true);
  await vi.advanceTimersByTimeAsync(4000);
  await opened;
  expect(app.docId).toBe('book');
  app.dispose();
});

const damaged = (change: (content: any) => void) => { const content = Workbook.blank().toJSON(); change(content); return content; };
for (const [name, content] of Object.entries({
  'no sheets': damaged(content => { content.sheets = []; }),
  'merged cells that are null': damaged(content => { content.sheets[0].meta.merges = null; }),
  'dimensions that are null': damaged(content => { content.sheets[0].meta.dims = null; }),
  'a cell that is null': damaged(content => { content.sheets[0].cells = [[0, 0, null]]; }),
})) {
  it('does not open a stored workbook with ' + name, async () => {
    const service = new Service(content);
    const app = new App(services());
    const outcome = untilAvailable(() => app.openDocument('book'), () => true).then(() => 'opened', error => error);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await outcome).toBeInstanceOf(Error);
    expect([app.docId, service.writes]).toEqual(['', []]);
    app.dispose();
  });
}

it.each([true, false])('saves an edit made while a named version is stored only after it, stored: %s', async (stored) => {
  const service = new Service();
  const app = new App(services());
  await app.openDocument('book');
  let answer!: (fail: boolean) => void;
  const create = vi.spyOn(app.services.revisions, 'create').mockImplementation(() => new Promise((resolve, reject) => {
    answer = (fail) => fail ? reject(new Error('No.')) : resolve({ id: 'one' } as never);
  }));
  const version = app.saveRevision('One');
  const ended = version.catch(() => 'failed');
  await vi.advanceTimersByTimeAsync(0);
  expect(create).toHaveBeenCalledOnce();
  app.wb.applyCollaborativeCells([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v: 'Later' } }]);
  (app as unknown as { scheduleSave(): void }).scheduleSave();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(service.writes).toHaveLength(0);
  // Who leaves the editor waits for both.
  const flushed = app.flushSave();
  answer(!stored);
  await ended;
  await flushed;
  expect([app.saving, value(service.content), service.writes.length]).toEqual(['saved', 'Later', 1]);
  app.dispose();
});
