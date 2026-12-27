import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Preferences } from '../src/preferences';

const key = 'org.fuzzypeanut.spreadsheets.theme';

function server(values: Record<string, unknown> = {}) {
  const writes: Record<string, unknown>[] = [];
  const state = { reads: true, writes: true };
  let revision = 0;
  const request = async (path: string, options?: RequestInit) => {
    if (options?.body ? !state.writes : !state.reads) throw new Error('offline');
    if (path === '/settings/effective') {
      return { values: { [key]: key in values ? { value: values[key], source: 'personal' } : null } };
    }
    if (options?.body) {
      const update = JSON.parse(String(options.body));
      expect(update.revision).toBe(revision++);
      writes.push(update.values);
      Object.assign(values, update.values);
    }
    return { revision, values: { ...values } };
  };
  const warning = { hidden: true, textContent: '', setAttribute() {}, remove() {} };
  const host = { ownerDocument: { createElement: () => warning }, prepend() {} };
  const open = (actor = 'one') => new Preferences(request as never, 'example', actor, host as never);
  return { state, writes, warning, open };
}

describe('hosted preferences', () => {
  beforeEach(() => {
    const items = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (name: string) => items.get(name) ?? null,
      setItem: (name: string, value: string) => items.set(name, value),
      removeItem: (name: string) => items.delete(name),
    });
  });

  it('saves quick changes in order', async () => {
    const { open, writes } = server();
    const preferences = open();
    await preferences.load();
    void preferences.save({ theme: 'dark' });
    await preferences.save({ theme: 'system' });
    expect(writes).toEqual([{ [key]: 'dark' }, { [key]: 'system' }]);
  });

  it('does not store the default as a personal choice', async () => {
    const { open, writes } = server();
    const preferences = open();
    await preferences.load();
    await preferences.save({ theme: 'system' });
    expect(writes).toEqual([]);
  });

  it('never imports an invalid browser value', async () => {
    localStorage.setItem('fp-sheets:theme', 'purple');
    const { open, writes } = server();
    const preferences = open();
    await preferences.load();
    expect(writes).toEqual([]);
    expect(preferences.read('theme', 'system')).toBe('system');
  });

  it('shows the earlier browser choice while offline and imports it once later', async () => {
    localStorage.setItem('fp-sheets:theme', 'dark');
    const { open, writes, state, warning } = server();
    state.reads = false;
    const offline = open();
    await offline.load();
    expect(offline.read('theme', 'system')).toBe('dark');
    expect(warning.hidden).toBe(false);
    expect(localStorage.getItem('fp-sheets:theme')).toBe('dark');
    state.reads = true;
    await open().load();
    await open().load();
    expect(writes).toEqual([{ [key]: 'dark' }]);
    expect(localStorage.getItem('fp-sheets:theme')).toBeNull();
  });

  it('keeps the browser choice when the import cannot be saved', async () => {
    localStorage.setItem('fp-sheets:theme', 'dark');
    const { open, state } = server();
    state.writes = false;
    const preferences = open();
    await preferences.load();
    expect(preferences.read('theme', 'system')).toBe('dark');
    expect(localStorage.getItem('fp-sheets:theme')).toBe('dark');
  });

  it('prefers the last known server value over an earlier browser choice', async () => {
    const { open, state } = server({ [key]: 'light' });
    await open().load();
    localStorage.setItem('fp-sheets:theme', 'dark');
    state.reads = false;
    const preferences = open();
    await preferences.load();
    expect(preferences.read('theme', 'system')).toBe('light');
  });
});
