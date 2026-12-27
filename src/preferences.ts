// Native settings are scoped to the authenticated member, even on a shared browser.
type Request = <T>(path: string, options?: RequestInit) => Promise<T>;
type Value = boolean | number | string;
type MapValue = Value | {value: string; locked?: boolean};
type Snapshot = {revision: number; values: Record<string, MapValue>};
type Applied = Record<string, {value: Value; source: string; locked?: boolean} | null>;
const prefix = 'org.fuzzypeanut.spreadsheets.';
const fields: Record<string, string> = {"theme": "theme"};
const choices: Record<string, string[]> = {"theme": ["system", "light", "dark"]};
const numbers: Record<string, [number,number]> = {};
/** What applies without a choice. */
const defaults: Record<string, Value> = {"theme": "system"};
const flags = new Set<string>([]);

function valid(name: string, value: unknown): value is Value {
  if (!Object.hasOwn(fields, name)) return false;
  if (choices[name]) return typeof value === 'string' && choices[name].includes(value);
  if (flags.has(name)) return typeof value === 'boolean';
  if (numbers[name]) return typeof value === 'number' && value >= numbers[name][0] && value <= numbers[name][1];

  return false;
}

function storage(key: string) {
  try {return localStorage.getItem(key);} catch {return null;}
}

export class Preferences {
  private snapshot?: Snapshot;
  private values: Applied = {};
  private queue = Promise.resolve();
  private cache: string;
  private warning: HTMLElement;
  constructor(private request: Request, organization: string, actor: string, host: HTMLElement) {
    this.cache = prefix + JSON.stringify([organization, actor]);
    this.warning = host.ownerDocument.createElement('p');
    this.warning.setAttribute('role', 'status');
    this.warning.hidden = true;
    // Above the editor, which fills the rest of the window.
    host.prepend(this.warning);
  }

  private warn(message: string) {
    this.warning.textContent = message;
    this.warning.hidden = false;
  }

  dispose() { this.warning.remove(); }

  read<T extends Value>(name: string, fallback: T): T {
    const value = this.values[prefix + fields[name]]?.value;
    return valid(name, value) ? value as T : fallback;
  }

  locked(name: string) {
    const result = this.values[prefix + fields[name]];
    return result?.locked ? result.source : undefined;
  }

  private remember() {
    try { localStorage.setItem(this.cache, JSON.stringify(this.values)); } catch { /* Optional cache. */ }
  }

  async load() {
    try {
      const cached = JSON.parse(storage(this.cache) ?? '{}');
      if (cached && typeof cached === 'object') this.values = cached;
    } catch { /* Ignore damaged browser data. */ }
    try {
      const [personal, effective] = await Promise.all([
        this.request<Snapshot>('/settings/personal', {signal: AbortSignal.timeout(5000)}),
        this.request<{values: Applied}>('/settings/effective', {signal: AbortSignal.timeout(5000)}),
      ]);
      this.snapshot = personal;
      this.values = effective.values;
      this.remember();
      const changes: Record<string, Value> = {};
      const consumed: string[] = [];
      const legacy = (key: string, convert: (raw: string) => Record<string, unknown>) => {
        const raw = storage(key);
        if (raw === null) return;
        try {
          const entries = Object.entries(convert(raw));
          for (const [name, value] of entries) {
            if (!valid(name, value) || this.locked(name)) continue;
            if (!Object.hasOwn(personal.values, prefix + fields[name])) changes[name] = value;
          }
          if (!entries.some(([name]) => this.locked(name))) consumed.push(key);
        } catch { /* Never send unreadable legacy preferences. */ }
      };
      legacy('fp-sheets:theme', theme => ({theme}));
      if (Object.keys(changes).length) await this.write(changes);
      for (const key of consumed) {
        try { localStorage.removeItem(key); } catch { /* Another load can retry this cleanup. */ }
      }
    } catch {
      this.snapshot = undefined;
      // Until it is imported, this browser's earlier choice is the last known value.
      const earlier = storage('fp-sheets:theme');
      if (valid('theme', earlier) && !this.values[prefix + 'theme']) {
        this.values = {...this.values, [prefix + 'theme']: {source:'personal', value:earlier}};
      }
      this.warn('Settings could not be loaded. Using the last available preferences.');
    }
  }

  private async write(changes: Record<string, unknown>) {
    const baseline = this.snapshot;
    if (!baseline) throw new Error('No settings snapshot');
    const values: Record<string, MapValue> = {};
    for (const [name, value] of Object.entries(changes)) {
      if (!valid(name, value) || this.locked(name)) continue;
      const key = prefix + fields[name];
      const current = this.values[key];
      // Send only what differs from the member's current choice, so that a default does not become a stored choice.
      if (current ? current.source === 'personal' && current.value === value : defaults[name] === value) continue;
      values[key] = name === 'pageSetup' ? {value:String(value), locked:false} : value;
    }
    if (!Object.keys(values).length) return;
    const body = JSON.stringify({revision: baseline.revision, requestId: crypto.randomUUID(), values});
    const submit = () => this.request<Snapshot>('/settings/personal', {
      method:'PUT', headers:{'Content-Type':'application/json'}, body, signal:AbortSignal.timeout(5000),
    });
    this.snapshot = await submit().catch(error => {
      if (error?.status) throw error;
      return submit();
    });
    for (const [key, value] of Object.entries(values)) {
      this.values[key] = {source:'personal', value:typeof value === 'object' ? value.value : value};
    }
    this.remember();
  }

  save(changes: Record<string, unknown>) {
    const copy = {...changes};
    const next = this.queue.then(() => this.write(copy));
    this.queue = next.catch(() => {
      this.warn('Settings could not be saved. Reopen the editor to load the latest preferences.');
    });
    return next.then(() => true, () => false);
  }
}
