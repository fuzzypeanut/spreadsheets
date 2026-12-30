// Keeps what other applications show of a workbook as new as the workbook (PRD 0101). The service cannot calculate, so the
// browser that saved a change stores the finished tables and pictures again.
import { sameContent, type WorkbookDelta } from './delta';
import { api, change, type Request } from './services';
import { transient } from './availability';
import { describe, moved, shownTable, type Made, type Move, type ShownTable, type Source, type Trail } from '../model/shown';
import { shownChart, type ShownPicture } from '../render/chartShown';
import type { ChangeEvent, Workbook } from '../model/workbook';
import type { ShownElsewhere } from '../services/types';

interface Stored { id: string; shared: boolean; source: Source; place: number; revision: number; state: 'ready' | 'large' | 'gone'; mark: string }
export interface Content { kind: 'table' | 'picture'; name: string; alt: string; mark: string; table?: ShownTable; picture?: ShownPicture }

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Works out the content of a range or a chart. */
export async function make(wb: Workbook, source: Source): Promise<Made<Content>> {
  if (!wb.hasSheet(source.sheet)) return 'gone';
  let content: Omit<Content, 'mark'>;
  if (source.kind === 'range') {
    const table = shownTable(wb, source);
    if (typeof table === 'string') return table;
    content = { kind: 'table', ...describe(wb, source, table), table };
  } else {
    const chart = wb.sheet(source.sheet).meta.charts.find((one) => one.id === source.chart);
    if (!chart) return 'gone';
    // The picture is drawn later than this, so the description must not read the workbook again.
    const texts = (series: string[]) => describe(wb, source, undefined, chart, series);
    const { picture, series } = await shownChart(wb, source.sheet, chart);
    if (typeof picture === 'string') return picture;
    content = { kind: 'picture', ...texts(series), picture };
  }
  return { ...content, mark: hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(content)))) };
}

const route = (book: string) => `${api}/${encodeURIComponent(book)}/content`;

/** Stores content for a choice in the picker, and answers with its reference. */
export async function add(request: Request, book: string, revision: number, source: Source, content: Content, shared: boolean): Promise<string> {
  return (await change<{ id: string }>(request, route(book), 'POST', { shared, source, revision, content })).id;
}

const AGAIN = 15_000;

export class ShownContent {
  /** Changes that move cells, with the revision that has them. Without one they are not saved yet. */
  private moves: { move: Move; revision?: number }[] = [];
  /** From this revision on, every change that moves cells is known. Without one, from the next save on. */
  private since: number | undefined;
  private sending = 0;
  /** Counts what makes earlier knowledge about moves worthless. */
  private epoch = 0;
  /** For each result, what its range went through until its place, so that undo works after a save too. */
  private trails = new Map<string, { place: number; source: Source; trail: Trail }>();
  private running?: Promise<void>;
  private wanted = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;

  /** `settled` gives the workbook if it is exactly the saved revision. */
  constructor(private request: Request, private book: string, private settled: () => { wb: Workbook; revision: number } | undefined, revision?: number) {
    this.since = revision;
  }

  /** The workbook was replaced by one with changes that nobody described. */
  reset(revision?: number) {
    this.epoch++;
    this.sending = 0;
    this.trails.clear();
    this.moves = [];
    this.since = revision;
  }

  changed(event: ChangeEvent) {
    for (const op of event.ops) if (op.t === 'insert' || op.t === 'delete') this.moves.push({ move: { ...op, replayed: event.replayed } });
  }

  private unsaved() { return this.moves.slice(0, this.sending).filter(({ revision }) => revision === undefined); }

  /** Whether the save that begins now may move cells. */
  get moving() { return this.since === undefined || this.unsaved().length > 0; }

  /** An earlier save without an answer took place after all, so nobody knows which of the moves it had. */
  unsure() {
    const unsaved = this.unsaved();
    if (!unsaved.length) return;
    this.moves = this.moves.filter((entry) => !unsaved.includes(entry));
    // What was changed after this save began is still not stored.
    this.sending -= unsaved.length;
    this.since = undefined;
    this.epoch++;
    this.trails.clear();
  }

  /** Changes of others up to this revision came without a description. Those of this member stay known. */
  gap(revision: number) {
    this.epoch++;
    if (this.since !== undefined) this.since = Math.max(this.since, revision);
  }

  private async stored() {
    const { results } = await this.request<{ results: Stored[] }>(route(this.book));
    return results.filter(({ shared }) => shared);
  }

  /** What a person sees, after everything that needs no person is done. */
  async list(): Promise<ShownElsewhere[]> {
    await this.renew();
    const state = this.settled();
    return (await this.stored()).map((entry) => ({ ...entry, state: state && entry.source.kind === 'range' && entry.place < state.revision && entry.state !== 'gone' ? 'unsure' : entry.state }));
  }

  /** A person says which cells the other applications show from now on. */
  async choose(id: string, source: Source): Promise<'stored' | 'changed' | 'later' | 'large'> {
    const state = this.settled();
    const stored = (await this.stored()).find((entry) => entry.id === id);
    if (!state || !stored) return 'changed';
    const content = await make(state.wb, source);
    if (typeof content === 'string') return content === 'gone' ? 'changed' : content;
    const now = this.settled();
    if (now?.revision !== state.revision || now.wb !== state.wb) return 'changed';
    await change(this.request, route(this.book), 'PUT', { id, action: 'choose', from: stored.place, revision: state.revision, source, content });
    this.trails.delete(id);
    return 'stored';
  }

  async remove(id: string) {
    await change(this.request, route(this.book), 'PUT', { id, action: 'remove' });
  }

  /** What is changed after this is not part of the save that begins now. */
  saving() { this.sending = this.moves.length; }

  saved(revision: number) {
    for (const entry of this.moves.slice(0, this.sending)) entry.revision ??= revision;
    this.since ??= revision;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }

  /** Runs after a save, and after a workbook was opened that this member may edit. */
  renew(): Promise<void> {
    this.wanted = true;
    return this.running ??= this.run().finally(() => { this.running = undefined; });
  }

  private async run() {
    clearTimeout(this.timer);
    try {
      while (this.wanted && !this.closed) {
        this.wanted = false;
        await this.pass();
      }
    } catch (error) {
      // Nothing is lost: readers see that the content is older. A refusal that would come again waits for the next save.
      if (transient(error) && !this.closed) this.timer = setTimeout(() => void this.renew(), AGAIN);
    }
  }

  private async pass() {
    for (let round = 0; round < 3; round++) {
      const results = await this.stored();
      let again = false;
      for (const stored of results) {
        const state = this.settled();
        // Another save follows, and renews everything.
        if (this.closed || !state) return;
        if ((stored.place >= state.revision && stored.revision >= state.revision)) continue;
        if (!(await this.bring(stored))) again = true;
      }
      if (!again) return;
    }
  }

  /** False when the service has newer information than the list. */
  private async bring(stored: Stored): Promise<boolean> {
    if (stored.source.kind === 'range' && stored.state === 'gone') return true;
    const { epoch } = this;
    const moves = stored.source.kind === 'range' ? await this.movesSince(stored.place) : [];
    // Nobody may guess where the range is now. A person has to choose it again.
    if (!moves) return true;
    const state = this.settled();
    if (!state || epoch !== this.epoch) return true;
    const { wb, revision } = state;
    const known = this.trails.get(stored.id);
    const trail = known?.place === stored.place && sameContent(known.source, stored.source) ? [...known.trail] : [];
    let source: Source | undefined = stored.source;
    if (source.kind === 'range') {
      const rect = moved(source.sheet, source, moves, trail);
      if (rect === 'unknown') return true;
      source = rect && { ...source, ...rect } || undefined;
    }
    const made = source ? await make(wb, source) : 'gone';
    // A picture takes a moment. It may have been drawn from a newer state.
    const now = this.settled();
    if (now?.revision !== revision || now.wb !== wb || epoch !== this.epoch) return true;
    const place = { id: stored.id, from: stored.place, revision, ...(source && !sameContent(source, stored.source) ? { source } : {}) };
    const body = typeof made === 'string' ? { action: made, ...place }
      : made.mark === stored.mark && stored.state === 'ready' ? { action: 'same', ...place }
      : { action: 'store', ...place, content: made };
    // There is nothing older to keep.
    if (body.action === 'later' && stored.state !== 'ready') return true;
    try {
      await change(this.request, route(this.book), 'PUT', body);
      this.trails.set(stored.id, { place: revision, source: source ?? stored.source, trail });
      return true;
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 409) return false;
      if (status === 404) return true;
      if (status === 413 || status === 422) {
        await change(this.request, route(this.book), 'PUT', { action: 'large', ...place }).catch(() => undefined);
        return true;
      }
      throw error;
    }
  }

  /** The changes after this revision that move cells, or nothing if not all of them are known. */
  private async movesSince(place: number): Promise<Move[] | undefined> {
    const { since } = this;
    if (since === undefined) return undefined;
    for (let from = place; from < since;) {
      const answer = await this.request<{ reset: boolean; edits: { revision: number; delta: WorkbookDelta }[] }>(
        `${api}?id=${encodeURIComponent(this.book)}&operation=sync&since=${from}`);
      if (answer.reset || !answer.edits.length) return undefined;
      for (const edit of answer.edits) {
        // A list of sheets can hide inserted and deleted rows.
        if (edit.revision <= since && edit.delta.sheets) return undefined;
        from = edit.revision;
      }
    }
    return this.moves.filter(({ revision }) => revision !== undefined && revision > place).map(({ move }) => move);
  }
}
