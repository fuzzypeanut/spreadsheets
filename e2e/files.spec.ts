import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import ExcelJS from 'exceljs';
import { open, enter, shown, raw, menu } from './helpers';

test.describe('file import and export', () => {
  test('XLSX download and re-import keeps formulas, formats and sheets', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', 'Qty');
    await enter(page, 'A2', '4');
    await enter(page, 'A3', '6');
    await enter(page, 'A4', '=SUM(A2:A3)');
    await enter(page, 'B2', '12.5%');
    await page.getByTestId('add-sheet').click();
    await enter(page, 'A1', '=Sheet1!A4*2');
    const download = page.waitForEvent('download');
    await menu(page, 'File', 'Download', 'Microsoft Excel');
    const d = await download;
    expect(d.suggestedFilename()).toBe('Untitled spreadsheet.xlsx');
    const path = 'test-results/roundtrip.xlsx';
    await d.saveAs(path);
    // A report lists what XLSX cannot hold (none here other than notes) — close it if shown.
    if (await page.getByRole('dialog').isVisible()) await page.getByRole('button', { name: 'OK' }).click();

    const chooser = page.waitForEvent('filechooser');
    await menu(page, 'File', 'Import');
    await (await chooser).setFiles(path);
    await page.getByRole('button', { name: 'Open as new spreadsheet' }).click();
    await expect(page.getByTestId('doc-title')).toHaveValue('roundtrip');
    if (await page.getByRole('dialog').isVisible()) await page.getByRole('button', { name: 'OK' }).click();
    await expect(page.getByTestId('sheet-tab')).toHaveCount(2);
    expect(await raw(page, 'A4')).toBe('=SUM(A2:A3)');
    expect(await shown(page, 'A4')).toBe('10');
    expect(await shown(page, 'B2')).toBe('12.5%');
    expect(await shown(page, 'A1', 'Sheet2')).toBe('20');
  });

  // The entry of ExcelJS in the editor exports less than the one that the unit tests use.
  test('XLSX import keeps the fill and border of an empty cell', async ({ page }) => {
    const book = new ExcelJS.Workbook(), sheet = book.addWorksheet('Plan');
    sheet.getCell('A1').value = 'Name';
    sheet.getCell('B2').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } };
    sheet.getCell('B2').border = { bottom: { style: 'thin', color: { argb: 'FF000000' } } };
    await open(page);
    const chooser = page.waitForEvent('filechooser');
    await menu(page, 'File', 'Import');
    await (await chooser).setFiles({ name: 'plan.xlsx', mimeType: 'application/octet-stream', buffer: Buffer.from(await book.xlsx.writeBuffer()) });
    await page.getByRole('button', { name: 'Open as new spreadsheet' }).click();
    await expect(page.getByTestId('doc-title')).toHaveValue('plan');
    expect(await shown(page, 'A1')).toBe('Name');
    const style = await page.evaluate(() => (window as any).__fpSheets.sheet.get(1, 1)?.s);
    expect(style?.fill?.toLowerCase()).toBe('#ffff00');
    expect(style?.borders?.bottom?.style).toBe('thin');
  });

  test('CSV export contains displayed values', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', 'Item, with comma');
    await enter(page, 'B1', '=2*21');
    const download = page.waitForEvent('download');
    await menu(page, 'File', 'Download', 'Comma-separated');
    const d = await download;
    const path = 'test-results/out.csv';
    await d.saveAs(path);
    expect(readFileSync(path, 'utf8')).toBe('"Item, with comma",42\r\n');
  });
});
