import { expect, it } from 'vitest';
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
