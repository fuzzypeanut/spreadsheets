import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Workbook } from '../src/model/workbook';
import { transient, untilAvailable } from '../src/native/availability';
import { hostedServices } from '../src/native/services';
import { App } from '../src/ui/state.svelte';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

/** An editor on a service that stores `content`. */
function editor(content: () => unknown) {
  const calls: string[] = [];
  const app = new App(hostedServices(async <T>(path: string, options: RequestInit = {}) => {
    calls.push((options.method ?? 'GET') + ' ' + path);
    if (path.includes('operation=')) throw Object.assign(new Error('unavailable'), { status: 503 });
    return { id: 'book', revision: 1, role: 'owner', content: content() } as T;
  }, 'ana', 'household', () => true));
  const loads = () => calls.filter(call => call === 'GET /workbooks?id=book').length;
  return { app, calls, loads };
}

for (const [name, content] of Object.entries({
  'without sheets': { ...Workbook.blank().toJSON(), sheets: null },
  'without content': null,
})) {
  it('ends with an error for a stored workbook ' + name + ', and neither opens nor writes it', async () => {
    const { app, calls, loads } = editor(() => content);
    const outcome = untilAvailable(() => app.openDocument('book'), () => true).then(() => 'opened', error => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loads()).toBe(1);
    expect(await outcome).toBeInstanceOf(Error);
    expect(transient(await outcome)).toBe(false);
    // Without an open workbook, nothing can be saved over the stored one.
    expect(app.docId).toBe('');
    expect(calls.every(call => call.startsWith('GET '))).toBe(true);
    app.dispose();
  });
}

it('still waits for a service that gives no answer', async () => {
  let away = 2;
  const { app, loads } = editor(() => {
    if (away-- > 0) throw new TypeError('Failed to fetch');
    return Workbook.blank().toJSON();
  });
  const opened = untilAvailable(() => app.openDocument('book'), () => true);
  await vi.advanceTimersByTimeAsync(3000);
  await opened;
  expect([app.docId, loads()]).toEqual(['book', 3]);
  app.dispose();
});
