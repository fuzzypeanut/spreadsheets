import { expect, it, vi } from 'vitest';
import { Workbook } from '../src/model/workbook';
import { App } from '../src/ui/state.svelte';

it('keeps the edited workbook in a waiting draft when access ends before it is written', () => {
  const app = new App({ native: true, identity: { currentUser: async () => ({ name: 'You' }) } } as never);
  let snapshot = () => app.wb.toJSON();
  const inner = app as unknown as { localDraft: unknown; scheduleSave(): void };
  inner.localDraft = { remember: (next: typeof snapshot) => { snapshot = next; }, close() {} };
  app.wb.applyCollaborativeCells([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v: 'Unsaved' } }]);
  inner.scheduleSave();
  app.setWorkbook(Workbook.blank());
  expect(snapshot().sheets[0].cells).toEqual([[0, 0, { v: 'Unsaved' }]]);
  app.dispose();
});

it('keeps local drafts again when edit access returns', async () => {
  let access!: (role: string | null) => void;
  const drafts: { closed: boolean; edits: number }[] = [];
  const app = new App({
    native: true,
    identity: { currentUser: async () => ({ name: 'You' }) },
    persistence: { load: async () => Workbook.blank().toJSON(), save: async () => {} },
    sharing: { access: async () => 'editor' },
    collaboration: {
      join: (_id: string, _user: unknown, handlers: { onAccess: typeof access }) => {
        access = handlers.onAccess;
        return { send() {}, updatePresence() {}, leave() {} };
      },
    },
    localDraft: () => {
      const draft = { closed: false, edits: 0 };
      drafts.push(draft);
      return { remember: () => { draft.edits++; }, confirmed() {}, close: () => { draft.closed = true; }, recovery: async () => undefined, revision: () => 1 };
    },
  } as never);
  await app.openDocument('book');
  access('viewer');
  access('editor');
  access('editor');
  (app as unknown as { scheduleSave(): void }).scheduleSave();
  expect(drafts).toEqual([{ closed: true, edits: 0 }, { closed: false, edits: 1 }]);
  app.dispose();
});

/** An editor whose workbook is stored, with the drafts that an earlier visit left. */
async function opened(persistence: object, revisions: object, waiting: { name: string }[] = []) {
  const discarded: string[] = [], journals: { closed: boolean }[] = [];
  const app = new App({
    native: true,
    identity: { currentUser: async () => ({ name: 'You' }) },
    persistence: { load: async () => Workbook.blank().toJSON(), save: async () => {}, ...persistence },
    revisions,
    localDraft: () => {
      const journal = { closed: false };
      journals.push(journal);
      return {
        remember() {}, confirmed() {}, close: () => { journal.closed = true; }, revision: () => 1,
        recovery: async () => {
          const next = waiting.shift();
          return next && { ...next, revision: 1, content: Workbook.blank().toJSON(), discard: async () => { discarded.push(next.name); } };
        },
      };
    },
  } as never);
  await app.openDocument('book');
  await vi.waitFor(() => expect(waiting.length).toBeLessThan(2));
  return { app, discarded, journals };
}

it('removes only the draft that was restored when another one is offered in the meantime', async () => {
  let saved!: () => void;
  const { app, discarded } = await opened({ save: () => new Promise<void>(resolve => { saved = resolve; }) }, {}, [{ name: 'first' }, { name: 'second' }]);
  const offered = () => (app.recoveredDraft as unknown as { name: string } | undefined)?.name;
  await vi.waitFor(() => expect(offered()).toBe('first'));
  const restoring = app.recoverDraft();
  await app.discardDraft();
  expect(offered()).toBe('second');
  saved();
  await restoring;
  expect([new Set(discarded), offered()]).toEqual([new Set(['first']), 'second']);
  app.dispose();
});

it.each(['saved in the cell', 'in the open cell editor', 'refused'])('keeps an edit made while an earlier version was being restored: %s', async typed => {
  let restored!: () => void;
  const { app, journals } = await opened({}, {
    restore: (_id: string, _version: string, ready: () => boolean) =>
      new Promise(resolve => { restored = () => resolve(ready?.() !== false ? Workbook.blank().toJSON() : undefined); }),
  });
  const restoring = app.restoreRevision({ id: '1' } as never);
  await vi.waitFor(() => expect(restored).toBeTypeOf('function'));
  if (typed === 'saved in the cell') app.wb.apply([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v: typed } }], 'Edit');
  else app.startEdit(typed);
  const edited = app.wb;
  if (typed === 'refused') {
    app.wb.apply([{ t: 'meta', s: app.sheetId, key: 'validations', value: [
      { id: 'rule', ranges: [{ r1: 0, c1: 0, r2: 0, c2: 0 }], type: 'number', op: 'gt', values: ['0'], strict: true }] }], 'Rule');
  }
  restored();
  await restoring;
  if (typed === 'refused') {
    expect([app.wb === edited, app.editor?.text, journals]).toEqual([true, 'refused', [{ closed: false }]]);
  } else {
    expect([app.wb === edited, app.editor, journals]).toEqual([false, null, [{ closed: true }, { closed: false }]]);
    expect(edited.sheets[0].get(0, 0)?.v).toBe(typed);
  }
  app.dispose();
});

it('shows the next draft after a second click on discard', async () => {
  const { app } = await opened({}, {}, [{ name: 'first' }, { name: 'second' }]);
  await vi.waitFor(() => expect(app.recoveredDraft).toBeDefined());
  await Promise.all([app.discardDraft(), app.discardDraft()]);
  expect((app.recoveredDraft as unknown as { name: string }).name).toBe('second');
  app.dispose();
});
