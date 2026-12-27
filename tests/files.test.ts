import { afterEach, beforeEach, expect, it, vi } from 'vitest';

class FakeWorker {
  static all: FakeWorker[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: { message: string }) => void) | null = null;
  terminated = false;
  constructor() { FakeWorker.all.push(this); }
  postMessage() {}
  terminate() { this.terminated = true; }
}

beforeEach(() => {
  FakeWorker.all = [];
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('stops an import that never finishes and imports the next file in a new worker', async () => {
  const { files } = await import('../src/io/files');
  const file = () => new File([new Uint8Array(4)], 'book.xlsx');
  const stuck = files.importFile(file());
  const failure = expect(stuck).rejects.toThrow(/took too long/);
  await vi.waitFor(() => expect(FakeWorker.all).toHaveLength(1));
  await vi.advanceTimersByTimeAsync(120_000);
  await failure;
  expect(FakeWorker.all[0].terminated).toBe(true);

  const next = files.importFile(file());
  await vi.waitFor(() => expect(FakeWorker.all).toHaveLength(2));
  const result = { doc: {}, report: { lost: [], notes: [] } };
  FakeWorker.all[1].onmessage!({ data: { ok: true, result } });
  expect(await next).toEqual(result);
  expect(FakeWorker.all[1].terminated).toBe(true);
});
