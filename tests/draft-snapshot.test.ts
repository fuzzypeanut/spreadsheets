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

it('keeps the draft of an edit that was made while an earlier version was being restored', async () => {
  let restored!: () => void;
  const { app, journals } = await opened({}, {
    restore: () => new Promise(resolve => { restored = () => resolve(Workbook.blank().toJSON()); }),
  });
  const restoring = app.restoreRevision({ id: '1' } as never);
  await vi.waitFor(() => expect(restored).toBeTypeOf('function'));
  app.wb.apply([{ t: 'cell', s: app.sheetId, r: 0, c: 0, cell: { v: 'Later' } }], 'Edit');
  restored();
  await restoring;
  expect(journals).toEqual([{ closed: true }, { closed: false }]);
  app.dispose();
});
