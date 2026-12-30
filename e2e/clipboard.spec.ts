import { test, expect, type Page } from '@playwright/test';
import { open, enter, clickCell, cellPoint, menu } from './helpers';

/** SHELL_CSP of components/gateway/src/browser.rs in the platform: it leaves the style attributes of parsed markup empty. */
const POLICY = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

async function openHosted(page: Page) {
  await page.route('**/*', async (route) => {
    if (route.request().resourceType() !== 'document') return route.fallback();
    const response = await route.fetch();
    await route.fulfill({ response, headers: { ...response.headers(), 'content-security-policy': POLICY } });
  });
  await open(page);
}

/** The picture on the system clipboard: its size and the colours at the given places. */
const picture = (page: Page, places: [number, number][]) => page.evaluate(async (places) => {
  const [item] = await navigator.clipboard.read();
  const image = await createImageBitmap(await item.getType('image/png'));
  const canvas = document.createElement('canvas');
  [canvas.width, canvas.height] = [image.width, image.height];
  const ctx = canvas.getContext('2d')!;
  ctx.drawImage(image, 0, 0);
  const all = ctx.getImageData(0, 0, image.width, image.height).data;
  const colors = new Set<string>();
  for (let i = 0; i < all.length; i += 4) colors.add([all[i], all[i + 1], all[i + 2]].join());
  return { types: item.types, width: image.width, height: image.height, at: places.map(([x, y]) => [...ctx.getImageData(x, y, 1, 1).data].join()), colors: [...colors] };
}, places);

/** Copy, and wait for the notice: only then the browser has the whole picture. */
async function copied(page: Page, copy: () => Promise<void>) {
  await page.evaluate(async () => {
    (window as any).__fpSheets.toast = null;
    await navigator.clipboard.writeText('other');
  });
  await copy();
  await expect(page.getByTestId('toast')).toHaveText('Chart copied as a picture. Add a description after pasting.');
  return picture(page, [[1, 1]]);
}

async function chart(page: Page) {
  const data = [['Month', 'Sales'], ['Jan', '10'], ['Feb', '20'], ['Mar', '15']];
  for (let i = 0; i < data.length; i++) {
    await enter(page, 'A' + (i + 1), data[i][0]);
    await enter(page, 'B' + (i + 1), data[i][1]);
  }
  await clickCell(page, 'A1');
  await page.getByTestId('tb-chart').click();
  await expect(page.getByTestId('chart')).toHaveCount(1);
}

test('a chart is copied as a picture in the light colours, by button, menu and keyboard', async ({ page }) => {
  await openHosted(page);
  await chart(page);
  await page.evaluate(() => (window as any).__fpSheets.setTheme('dark'));
  const { w, h } = await page.evaluate(() => (window as any).__fpSheets.sheet.meta.charts[0]);
  const button = () => page.getByRole('button', { name: 'Copy as picture' }).click();
  const first = await copied(page, button);
  expect(first).toMatchObject({ types: ['image/png'], width: w * 2, height: h * 2, at: ['255,255,255,255'] });
  // The first colour of the palette, and the black of the title and labels.
  const color = await page.getByTestId('chart').locator('svg rect[fill^="#"]').first().getAttribute('fill');
  expect(first.colors).toContain([1, 3, 5].map((i) => parseInt(color!.slice(i, i + 2), 16)).join());
  expect(first.colors.length).toBeGreaterThan(10);

  expect(await copied(page, () => menu(page, 'Edit', 'Copy chart as picture'))).toEqual(first);
  await page.getByTestId('chart').focus();
  expect(await copied(page, () => page.keyboard.press('Control+c'))).toEqual(first);

  // A click selects the chart and leaves the focus in the grid.
  await clickCell(page, 'A2');
  await page.getByTestId('chart').click({ position: { x: 40, y: 40 } });
  expect(await copied(page, () => page.keyboard.press('Control+c'))).toEqual(first);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Feb');

  // The same after typing a value.
  await page.getByTestId('chart').click({ position: { x: 40, y: 40 } });
  await page.keyboard.type('Mar');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Jan');

  // The same after a choice of cells without the mouse, and when the chart is gone.
  await page.getByTestId('chart').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => (window as any).__fpSheets.selectRect({ r1: 1, c1: 0, r2: 1, c2: 0 }));
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Jan');
  await page.getByTestId('chart').click({ position: { x: 40, y: 40 } });
  await page.evaluate(() => { const app = (window as any).__fpSheets; const id = app.selectedChart; app.deleteChart(id); app.selectedChart = id; });
  await page.evaluate(() => navigator.clipboard.writeText('nothing'));
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('Jan');
});

test('a chart shows the focus of the keyboard, and a repeated notice is new for a screen reader', async ({ page }) => {
  await openHosted(page);
  await chart(page);
  await clickCell(page, 'A1');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('chart')).toBeFocused();
  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => (window as any).__fpSheets.setTheme(theme), theme);
    expect(await page.getByTestId('chart').evaluate((el) => { const { outlineStyle, outlineWidth } = getComputedStyle(el); return outlineStyle + ' ' + outlineWidth; })).toBe('solid 2px');
  }
  // The focus is never on a chart out of view, above or below.
  for (const [cell, y] of [['A300', 0], ['A1', 4000]] as const) {
    await page.evaluate(({ cell, y }) => {
      const app = (window as any).__fpSheets;
      app.updateChart(app.sheet.meta.charts[0].id, { y });
      const row = Number(cell.slice(1)) - 1;
      app.selectRect({ r1: row, c1: 0, r2: row, c2: 0 });
      app.focusGrid();
    }, { cell, y });
    await page.waitForTimeout(200);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+Tab');
    await expect(page.getByTestId('chart')).toBeFocused();
    await expect(page.getByTestId('chart')).toBeInViewport({ ratio: 0.9 });
    expect(await page.locator('.overlay').evaluate((el) => [el.scrollTop, el.scrollLeft])).toEqual([0, 0]);
  }
  await page.keyboard.press('Control+c');
  const notice = await page.getByRole('status').getByTestId('toast').elementHandle();
  await page.keyboard.press('Control+c');
  await expect.poll(() => notice!.evaluate((el) => el.isConnected)).toBe(false);
  await expect(page.getByTestId('toast')).toBeVisible();
});

test('every kind of chart becomes a picture, also for a viewer', async ({ page }) => {
  await openHosted(page);
  await chart(page);
  const types = ['column', 'bar', 'line', 'area', 'pie', 'scatter'];
  const sizes: number[] = [];
  for (const type of types) {
    await page.evaluate((type) => {
      const app = (window as any).__fpSheets;
      app.updateChart(app.sheet.meta.charts[0].id, { type, xTitle: 'Across', yTitle: 'Up', legend: type === 'line' ? 'right' : 'bottom' });
    }, type);
    sizes.push((await copied(page, () => page.getByRole('button', { name: 'Copy as picture' }).click())).colors.length);
  }
  for (const colors of sizes) expect(colors).toBeGreaterThan(10);
  await page.evaluate(() => { (window as any).__fpSheets.access = 'viewer'; });
  await copied(page, () => page.getByRole('button', { name: 'Copy as picture' }).click());
});

test('a refused clipboard is reported', async ({ page }) => {
  await openHosted(page);
  await chart(page);
  await page.evaluate(() => { navigator.clipboard.write = () => Promise.reject(new DOMException('no', 'NotAllowedError')); });
  await page.getByRole('button', { name: 'Copy as picture' }).click();
  await expect(page.getByTestId('toast')).toContainText('could not be copied');
});

test('pasted markup keeps its formatting under the policy of the workspace', async ({ page }) => {
  await openHosted(page);
  await clickCell(page, 'A1');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'x');
    data.setData('text/html', '<table><tr>' + ['black', 'windowtext', 'inherit', 'yellow', 'rgba(255, 0, 0, 0.5)', 'hsl(120, 100%, 25%)', 'nocolor', '#abc']
      .map((color) => `<td style="color:${color};background-color:${color}">c</td>`).join('') + '<td style="color:black">c</td></tr></table>');
    document.querySelector('[data-testid="cell-editor"]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const colors = await page.evaluate(() => Array.from({ length: 9 }, (_, c) => (window as any).__fpSheets.sheet.get(0, c).s ?? null));
  // The service stores only colours of this form, and refuses the workbook otherwise.
  for (const s of colors) for (const color of [s?.fill, s?.color]) if (color !== undefined) expect(color).toMatch(/^#[0-9a-f]{6}$/);
  expect(colors.map((s) => s?.fill ?? null)).toEqual(['#000000', '#000000', null, '#ffff00', '#ff8080', '#008000', null, '#aabbcc', null]);
  expect(colors[8]).toBeNull();
  await clickCell(page, 'A3');
  await page.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'x');
    data.setData('text/html', '<table><tr><td style="font-weight:bold;background-color:#ff0000;text-align:right">text</td><td style="text-align:right">1,200</td></tr></table>');
    document.querySelector('[data-testid="cell-editor"]')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const styles = await page.evaluate(() => [0, 1].map((c) => (window as any).__fpSheets.sheet.get(2, c).s));
  expect(styles[0]).toEqual({ bold: true, fill: '#ff0000', halign: 'right' });
  expect(styles[1]?.halign).toBeUndefined();
});
