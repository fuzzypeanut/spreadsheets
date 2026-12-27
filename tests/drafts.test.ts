import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { draftsWritten, LocalDraftJournal } from '../src/native/drafts';

/** The part of IndexedDB that the journal uses, with one object store. */
const rows = new Map<string, any>();
const later = (request: any, result?: unknown) => {
  setTimeout(() => { request.result = result; request.onsuccess?.(); });
  return request;
};
const store = {
  put: (row: any) => { rows.set(row.slot, row); },
  delete: (slot: string) => { rows.delete(slot); },
  index: () => ({ getAll: (scope: string) => later({}, [...rows.values()].filter(row => row.scope === scope)) }),
};
const db = { transaction: () => {
  const tx: any = { objectStore: () => store };
  setTimeout(() => tx.oncomplete?.());
  return tx;
} };

const failures: boolean[] = [];
let unavailable = 0;
const request = async (): Promise<any> => {
  if (unavailable && unavailable--) throw Object.assign(new Error('unavailable'), { status: 503 });
  return { key: 'A'.repeat(43) };
};
const journal = () => new LocalDraftJournal(request, 'household', 'ana', 'file', failed => { failures.push(failed); });
const draft = (text: string) => () => ({ revision: 1, title: text, content: { text } }) as any;
const text = (found: any) => found?.content.text;

beforeEach(() => {
  rows.clear();
  failures.length = unavailable = 0;
  vi.stubGlobal('indexedDB', { open: () => later({}, db) });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('writes the newest edit after the service was away, without another edit', async () => {
  unavailable = 2;
  const writer = journal();
  writer.remember(draft('first'));
  await draftsWritten();
  writer.remember(draft('second'));
  await draftsWritten();
  expect([rows.size, unavailable, failures]).toEqual([0, 0, [true, true]]);
  await vi.waitFor(() => expect(rows.size).toBe(1), 5000);
  await draftsWritten();
  expect(failures).toEqual([true, true, false]);
  expect(text(await journal().recovery())).toBe('second');
});

it('offers older drafts too, one after another', async () => {
  const now = vi.spyOn(Date, 'now');
  for (const [at, edit] of [[1000, 'older'], [2000, 'newer']] as const) {
    now.mockReturnValue(at);
    journal().remember(draft(edit));
    await draftsWritten();
  }
  const reader = journal();
  const newer = await reader.recovery();
  expect(text(newer)).toBe('newer');
  await newer!.discard();
  expect(text(await reader.recovery())).toBe('older');
  expect(await reader.recovery()).toBeUndefined();
});

it('waits for a slow write, and keeps the draft when the editor closes', async () => {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, 'encrypt').mockImplementation(async (...args: Parameters<typeof encrypt>) => {
    await new Promise(resolve => setTimeout(resolve, 100));
    return encrypt(...args);
  });
  const writer = journal();
  writer.remember(draft('before'));
  await new Promise(resolve => setTimeout(resolve, 20));
  writer.remember(draft('last'));
  writer.close();
  await draftsWritten();
  expect(text(await journal().recovery())).toBe('last');
});

it('stops trying when the editor has closed', async () => {
  unavailable = 10;
  const writer = journal();
  writer.remember(draft('edit'));
  await draftsWritten();
  writer.close();
  await draftsWritten();
  const left = unavailable;
  await new Promise(resolve => setTimeout(resolve, 1200));
  expect(unavailable).toBe(left);
});
