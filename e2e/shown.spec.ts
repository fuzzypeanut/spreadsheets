// Content for other applications (PRD 0101): the picker, the source and the renewal, in the native module as the Shell mounts it.
import { existsSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';
import { menu } from './helpers';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const BOOK = '11111111-1111-4111-8111-111111111111';
const NEW = '22222222-2222-4222-8222-222222222222';

/** A workspace with one workbook. What the module sent is in `sent`, what it asked of the Shell in `calls`. */
async function workspace(page: Page, options: { role?: string; stored?: unknown[] } = {}) {
  expect(existsSync('dist-native/main.js'), 'npm run build:native comes first').toBe(true);
  await page.route('https://fixture.test/**', (route) => route.request().url().endsWith('/main.js')
    ? route.fulfill({ path: 'dist-native/main.js', contentType: 'text/javascript' })
    : route.fulfill({ contentType: 'text/html', headers: { 'content-security-policy': POLICY }, body: '<!doctype html><title>Workspace</title><main></main>' }));
  await page.goto('https://fixture.test/');
  await page.evaluate(({ id, created, role, stored }) => {
    const w = window as any;
    const meta = (charts: unknown[]) => ({ merges: [], condFormats: [], validations: [], charts, comments: [], rowSizes: [], colSizes: [],
      hiddenRows: [2], hiddenCols: [], gridlines: true, dims: { rows: 100, cols: 10 }, frozen: { rows: 0, cols: 0 } });
    const chart = { id: 'chart-1', type: 'column', range: 'A1:B4', title: 'Prices', headers: true, labels: true, legend: 'bottom', x: 300, y: 200, w: 480, h: 300 };
    w.book = { id, title: 'Costs', revision: 3, role, starred: false, preview: [], updatedAt: '2026-01-01T00:00:00Z',
      content: { format: 'fuzzypeanut-sheets', version: 1, title: 'Costs', names: [], sheets: [
        { id: 's1', name: 'Ledger', meta: meta([chart]), cells: [[0, 0, { v: 'Item' }], [0, 1, { v: 'Price' }], [1, 0, { v: 'Tea' }], [1, 1, { v: 2 }], [2, 0, { v: 'Secret' }], [2, 1, { v: 9 }], [3, 0, { v: 'Milk' }], [3, 1, { f: 'B2*2' }]] },
        { id: 's2', name: 'Empty', meta: { ...meta([]), hiddenRows: [] }, cells: [] }] } };
    w.results = stored;
    w.sent = [];
    w.calls = [];
    w.refusals = [];
    const fail = (status: number, code = '') => Object.assign(new Error(code), { status, code });
    async function request(path: string, init: RequestInit = {}) {
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      const { book } = w;
      if (path === '/settings/effective') return { values: {} };
      if (path === '/settings/personal') return { revision: 0, values: {} };
      if (path.includes('operation=draft-key')) return { key: 'A'.repeat(43) };
      if (path === '/source') {
        if (w.away-- > 0) throw fail(503);
        const row = w.results.find((one: any) => one.id === body.reference);
        if (!row) throw fail(404, 'CONTENT_UNAVAILABLE');
        return { workbook: id, source: row.source, current: row.place === book.revision };
      }
      if (path.endsWith('/content')) {
        if (!init.method) return structuredClone({ results: w.results });
        const refusal = w.refusals.shift();
        if (refusal) throw fail(...(refusal as [number, string]));
        w.sent.push(body);
        if (init.method === 'POST') {
          w.results.push({ id: created, shared: body.shared, source: body.source, place: body.revision, revision: body.revision, state: 'ready', mark: body.content.mark });
          return { id: created };
        }
        if (body.action === 'remove') { w.results = w.results.filter((one: any) => one.id !== body.id); return { saved: true }; }
        const row = w.results.find((one: any) => one.id === body.id);
        if (row.place !== body.from) throw fail(409, 'CONTENT_CHANGED');
        Object.assign(row, { place: body.revision, revision: body.revision, state: ['gone', 'large'].includes(body.action) ? body.action : 'ready' }, body.source && { source: body.source }, body.content && { mark: body.content.mark });
        return { saved: true };
      }
      if (path.includes('operation=sync')) return { role: book.role, revision: book.revision, reset: false, peers: [], edits: [] };
      if (path.includes('operation=edit')) {
        book.revision++;
        for (const { id: sheet, name, meta } of body.sheets ?? []) Object.assign(book.content.sheets.find((one: any) => one.id === sheet), { name, meta });
        for (const { sheet, entries } of body.cells) {
          const at = book.content.sheets.find((one: any) => one.id === sheet);
          const cells = new Map(at.cells.map((cell: any) => [cell[0] * 1000 + cell[1], cell]));
          for (const cell of entries) { if (cell[2]) cells.set(cell[0] * 1000 + cell[1], cell); else cells.delete(cell[0] * 1000 + cell[1]); }
          at.cells = [...cells.values()];
        }
        return { ...book, content: undefined };
      }
      if (path.includes('?id=')) return structuredClone(book);
      if (path.startsWith('/workbooks')) return { items: new URLSearchParams(path.split('?')[1]).get('search') === 'none' ? [] : [structuredClone({ ...book, content: undefined })], nextCursor: null };
      return { items: [], entries: [], threads: [] };
    }
    w.start = async (location: string, more = {}) => {
      const { mount } = await import('/main.js' as string);
      await w.instance?.unmount();
      w.instance = await mount(document.querySelector('main'), { organization: 'example', location, user: { actorId: 'one' }, request,
        navigate: (path: string) => { w.calls.push(['navigate', path]); return !('contentPicker' in more); }, ...more });
    };
    w.pick = () => w.start('/content-picker', { contentPicker: { interface: 'fp.content.provider', major: 1,
      choose: (choice: unknown) => w.calls.push(['choose', choice]), cancel: () => w.calls.push(['cancel']) } });
  }, { id: BOOK, created: NEW, role: options.role ?? 'owner', stored: options.stored ?? [] });
}
const start = (page: Page, location: string, more = {}) => page.evaluate(({ location, more }) => (window as any).start(location, more), { location, more });
const read = (page: Page, name: 'sent' | 'calls' | 'results') => page.evaluate((name) => structuredClone((window as any)[name]), name);
const cells = { kind: 'range', sheet: 's1', r1: 0, c1: 0, r2: 1, c2: 1, headerRow: true, headerColumn: false };
const result = (more = {}) => ({ id: NEW, shared: true, source: cells, place: 3, revision: 3, state: 'ready', mark: '', ...more });

async function goTo(page: Page, place: string) {
  const box = page.getByTestId('name-box');
  await box.fill(place);
  await box.press('Enter');
}

test('the picker inserts cells with their headings and without hidden rows', async ({ page }) => {
  await workspace(page);
  await page.evaluate(() => (window as any).pick());
  await page.getByRole('button', { name: /Costs/ }).click();
  await expect(page.getByRole('heading', { name: 'Costs' })).toBeFocused();
  await expect(page.getByLabel('Range')).toHaveValue('A1:B4');
  const preview = page.getByRole('region', { name: 'Preview' });
  await expect(preview.getByRole('columnheader')).toHaveText(['Item', 'Price']);
  await expect(preview.getByRole('cell')).toHaveText(['Tea', '2', 'Milk', '4']);
  await page.getByLabel('Range').fill('ZZ9');
  await expect(page.getByText('Enter a range of this sheet')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Insert', exact: true })).toBeDisabled();
  await page.getByLabel('Range').fill('a1:b2');
  await page.getByLabel('Range').press('Enter');
  await expect.poll(() => read(page, 'calls')).toEqual([['choose', { reference: NEW, name: 'Costs, Ledger, A1:B2', live: true }]]);
  const [sent] = await read(page, 'sent');
  expect(sent).toMatchObject({ shared: true, revision: 3, source: cells, content: { kind: 'table', alt: 'Table with 2 rows and 2 columns: Item, Price',
    table: { columns: 2, rows: [[{ text: 'Item', header: 'column' }, { text: 'Price', header: 'column' }], [{ text: 'Tea' }, { text: '2', align: 'right' }]] } } });
});

test('the picker inserts a chart as a picture', async ({ page }) => {
  await workspace(page);
  const refused: string[] = [];
  page.on('console', (entry) => { if (/Content.Security.Policy/i.test(entry.text())) refused.push(entry.text()); });
  await page.evaluate(() => (window as any).pick());
  await page.getByRole('button', { name: /Costs/ }).click();
  await page.getByRole('combobox', { name: 'What to insert' }).selectOption({ label: 'Chart: Prices' });
  await expect(page.getByRole('img', { name: /Column chart: Prices/ })).toBeVisible();
  await page.getByRole('button', { name: 'Insert', exact: true }).click();
  await expect.poll(async () => (await read(page, 'calls')).length).toBe(1);
  const [sent] = await read(page, 'sent');
  expect(sent).toMatchObject({ source: { kind: 'chart', sheet: 's1', chart: 'chart-1' }, content: { kind: 'picture', name: 'Costs, Ledger, Prices', picture: { scale: 2 } } });
  const png = Buffer.from(sent.content.picture.png, 'base64');
  expect([png.subarray(1, 4).toString(), png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual(['PNG', 960, 600]);
  expect(refused).toEqual([]);
});

test('a chart with nothing to show cannot be inserted', async ({ page }) => {
  await workspace(page);
  await page.evaluate(() => { (window as any).book.content.sheets[0].meta.charts[0].range = 'Nothing'; return (window as any).pick(); });
  await page.getByRole('button', { name: /Costs/ }).click();
  await page.getByRole('combobox', { name: 'What to insert' }).selectOption({ label: 'Chart: Prices' });
  await expect(page.getByText('This chart has nothing to show.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Insert', exact: true })).toBeDisabled();
});

test('the picker says when it could not store the content, and shows the present spreadsheet', async ({ page }) => {
  await workspace(page, { role: 'viewer' });
  await page.evaluate(() => { (window as any).refusals.push([409, 'CONTENT_CHANGED'], [413, 'CONTENT_LIMIT']); return (window as any).pick(); });
  await page.getByRole('searchbox').fill('none');
  await expect(page.getByText('No spreadsheet has this name.')).toBeVisible();
  await page.getByRole('searchbox').fill('cost');
  await expect(page.getByRole('status')).toHaveText('1 spreadsheet found.');
  await page.getByRole('button', { name: /Costs/ }).click();
  await expect(page.getByText('only a fixed copy can be inserted')).toBeVisible();
  const insert = page.getByRole('button', { name: 'Insert', exact: true });
  await page.getByLabel('Range').fill('A1:B2');
  await insert.click();
  await expect(page.getByRole('alert')).toContainText('has just been changed');
  await expect(page.getByLabel('Range')).toHaveValue('A1:B2');
  await expect(insert).toBeFocused();
  await insert.click();
  await expect(page.getByRole('alert')).toContainText('already show too much');
  expect(await read(page, 'calls')).toEqual([]);
  await insert.click();
  await expect.poll(() => read(page, 'calls')).toMatchObject([['choose', { live: false }]]);
  expect(await read(page, 'sent')).toMatchObject([{ shared: false }]);
});

test('without the Shell the two pages show the library and do nothing', async ({ page }) => {
  await workspace(page);
  for (const location of ['/content-picker', '/content-source?reference=' + NEW]) {
    await start(page, location);
    await expect(page.getByRole('heading', { name: 'Spreadsheets' })).toBeVisible();
    await expect(page.getByRole('button', { name: /New workbook/ })).toBeVisible();
  }
  expect([await read(page, 'calls'), await read(page, 'sent')]).toEqual([[], []]);
});

test('the source opens at its cells, and one that is not available says so', async ({ page }) => {
  await workspace(page, { stored: [result({ source: { ...cells, r1: 1, r2: 3 } })] });
  await start(page, '/content-source', { contentSource: { reference: NEW } });
  await expect.poll(() => read(page, 'calls')).toEqual([['navigate', '/workbook/' + BOOK]]);
  await start(page, '/workbook/' + BOOK);
  await expect(page.getByTestId('name-box')).toHaveValue('A2:B4');
  // It counts for one opening only.
  await start(page, '/workbook/' + BOOK);
  await expect(page.getByTestId('name-box')).toHaveValue('A1');
  await page.evaluate(() => { (window as any).away = 2; });
  await start(page, '/content-source', { contentSource: { reference: 'other' } });
  const again = page.getByRole('button', { name: 'Try again' });
  await again.click();
  await expect(page.getByRole('alert')).toHaveText('The source could not be opened.');
  await expect(again).toBeFocused();
  await again.click();
  await expect(page.getByRole('alert')).toContainText('The source is not available.');
  expect(await read(page, 'calls')).toHaveLength(1);
});

test('an edit renews what other applications show, at the place where the cells are now', async ({ page }) => {
  // Two saves and two renewals follow the edits, which takes long on a busy machine.
  test.setTimeout(150_000);
  await workspace(page, { stored: [result(), result({ id: BOOK, source: { kind: 'chart', sheet: 's1', chart: 'chart-1' } })] });
  await start(page, '/workbook/' + BOOK);
  await goTo(page, 'B2');
  await page.keyboard.type('5');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await read(page, 'results')).map((row: any) => row.place), { timeout: 60_000 }).toEqual([4, 4]);
  const first = await read(page, 'sent');
  expect(first[0]).toMatchObject({ id: NEW, action: 'store', from: 3, revision: 4, content: { table: { rows: [{}, [{ text: 'Tea' }, { text: '5' }]] } } });
  expect(first[1]).toMatchObject({ id: BOOK, action: 'store', content: { kind: 'picture' } });
  await goTo(page, 'A1');
  await menu(page, 'Insert', 'above');
  await expect.poll(async () => (await read(page, 'results')).map((row: any) => row.place), { timeout: 60_000 }).toEqual([5, 5]);
  expect((await read(page, 'results'))[0].source).toEqual({ ...cells, r1: 1, r2: 2 });
});

test('a person chooses the cells again when nobody knows where they are, and can stop showing them', async ({ page }) => {
  await workspace(page, { stored: [result({ state: 'gone' })] });
  await start(page, '/workbook/' + BOOK);
  await goTo(page, 'A4:B4');
  await menu(page, 'Data', 'Shown in other applications');
  const dialog = page.getByRole('dialog', { name: 'Shown in other applications' });
  await expect(dialog).toContainText('No longer in the spreadsheet.');
  await page.setViewportSize({ width: 320, height: 568 });
  await dialog.getByText('Ledger, A1:B2').scrollIntoViewIfNeeded();
  await expect(dialog.getByText('Ledger, A1:B2')).toBeInViewport();
  await page.evaluate(() => (window as any).refusals.push([500, '']));
  const use = dialog.getByRole('button', { name: /^Use selected cells/ });
  await use.click();
  await expect(dialog.getByRole('status')).toHaveText('This could not be changed. Try again.');
  await expect(use).toBeFocused();
  await dialog.getByRole('button', { name: 'Use selected cells, Ledger, A4:B4, instead of Ledger, A1:B2' }).click();
  await expect(dialog.getByRole('status')).toHaveText('Other applications now show Ledger, A4:B4.');
  await expect(dialog.getByRole('button', { name: /^Use selected/ })).toHaveCount(0);
  expect((await read(page, 'sent')).at(-1)).toMatchObject({ action: 'choose', source: { r1: 3, r2: 3 }, content: { table: { rows: [[{ text: 'Milk' }, { text: '4' }]] } } });
  await dialog.getByRole('button', { name: 'Stop showing Ledger, A4:B4' }).click();
  await expect(dialog).toContainText('No other application shows a part of this spreadsheet.');
  expect(await read(page, 'results')).toEqual([]);
});
