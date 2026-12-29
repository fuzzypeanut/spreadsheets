import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { clickCell, enter, menu, open, raw, shown } from './helpers';

test('a workbook that is too expensive says so and keeps its formulas', async ({ page }) => {
  await open(page);
  // Every formula in column B compares the whole of column A by itself.
  const blocked = await page.evaluate(() => {
    const a = (window as any).__fpSheets, s = a.sheetId, ops: unknown[] = [];
    for (let r = 0; r < 20_000; r++) ops.push({ t: 'cell', s, r, c: 0, cell: { v: r % 7 } });
    for (let r = 0; r < 3000; r++) ops.push({ t: 'cell', s, r: 2999 - r, c: 1, cell: { f: `SUMPRODUCT((A$1:A$20000=A${3000 - r})*A$1:A$20000)` } });
    ops.push({ t: 'cell', s, r: 0, c: 2, cell: { f: 'SUM(A1:A20000)' } }, { t: 'cell', s, r: 1, c: 2, cell: { f: 'B3000+1' } });
    const start = performance.now();
    a.apply(ops, 'Fill');
    return performance.now() - start;
  });
  console.log(`Calculated in ${Math.round(blocked)} ms`);
  const notice = page.locator('p.limited');
  await expect(notice).toBeVisible();
  await expect(notice).toContainText(/^[\d,]+ formulas were not calculated because the workbook reads too many cells\./);
  expect([await shown(page, 'B1'), await shown(page, 'B2'), await shown(page, 'B3000'), await shown(page, 'C1'), await shown(page, 'C2')]).toEqual(['0', '2857', '#NUM!', '59997', '#NUM!']);
  await page.screenshot({ path: 'test-results/limited.png' });

  // An edit that no formula reads does not calculate them again.
  await enter(page, 'E1', '5');
  expect(await page.evaluate(() => (window as any).__fpSheets.wb.lastStats.evaluated)).toBe(0);

  // The formula must not be replaced by its error.
  await page.evaluate(() => (window as any).__fpSheets.selectRect({ r1: 2999, c1: 1, r2: 2999, c2: 1 }));
  await page.keyboard.press('Control+C');
  await page.keyboard.press('Control+Shift+V');
  await expect(page.getByText('These cells have formulas that were not calculated.')).toBeVisible();
  expect(await raw(page, 'B3000')).toBe('=SUMPRODUCT((A$1:A$20000=A3000)*A$1:A$20000)');

  await clickCell(page, 'E1');
  const download = page.waitForEvent('download');
  await menu(page, 'File', 'Download', 'Comma-separated');
  await (await download).saveAs('test-results/limited.csv');
  await expect(page.getByRole('dialog')).toContainText('Some formulas were not calculated');
  await page.getByRole('button', { name: 'OK' }).click();
  expect(readFileSync('test-results/limited.csv', 'utf8').split('\r\n')[2999]).toContain('#NUM!');

  await page.evaluate(() => {
    const a = (window as any).__fpSheets;
    a.apply(Array.from({ length: 2990 }, (_, i) => ({ t: 'cell', s: a.sheetId, r: i + 10, c: 1, cell: null })), 'Delete');
  });
  await expect(notice).toBeHidden();
  expect(await shown(page, 'C2')).toBe('1');
});
