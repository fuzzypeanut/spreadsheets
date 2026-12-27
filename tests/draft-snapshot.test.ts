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
