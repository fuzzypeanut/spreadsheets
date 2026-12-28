import { test, expect, type Page } from '@playwright/test';
import { OPENED, REFUSED, workbook } from '../tests/fixtures/expanding';
import { open, menu } from './helpers';

async function importFile(page: Page, buffer: Uint8Array) {
  await open(page);
  const chooser = page.waitForEvent('filechooser');
  await menu(page, 'File', 'Import');
  await (await chooser).setFiles({ name: 'small.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(buffer) });
  await page.getByRole('button', { name: 'Open as new spreadsheet' }).click();
}

test.describe('small files that describe large areas', () => {
  for (const [name, { parts, message }] of Object.entries(REFUSED)) {
    test('refuses ' + name, async ({ page }) => {
      const file = await workbook(parts());
      await importFile(page, file);
      await expect(page.getByRole('dialog')).toContainText(message, { timeout: 20_000 });
      await expect(page.getByTestId('doc-title')).not.toHaveValue('small');
    });
  }
  for (const [name, parts] of Object.entries(OPENED)) {
    test('opens ' + name, async ({ page }) => {
      await importFile(page, await workbook(parts()));
      await expect(page.getByTestId('doc-title')).toHaveValue('small', { timeout: 20_000 });
      // The page still answers after it has drawn the sheet.
      await page.waitForTimeout(500);
      expect(await page.evaluate(() => (window as any).__fpSheets.wb.displayText((window as any).__fpSheets.wb.sheets[0].id, 0, 0))).toMatch(/^1?$/);
    });
  }
});
