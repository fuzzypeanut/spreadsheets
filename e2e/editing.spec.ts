import { test, expect } from '@playwright/test';
import { open, enter, shown, raw, clickCell, cellPoint, menu } from './helpers';

test.describe('cell editing and formulas', () => {
  test('typing values and formulas recalculates dependents', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '10');
    await enter(page, 'A2', '32');
    await enter(page, 'A3', '=SUM(A1:A2)');
    await enter(page, 'B1', '=A3*2');
    expect(await shown(page, 'A3')).toBe('42');
    expect(await shown(page, 'B1')).toBe('84');
    await enter(page, 'A1', '100');
    expect(await shown(page, 'A3')).toBe('132');
    expect(await shown(page, 'B1')).toBe('264');
    // formula bar shows the formula
    await clickCell(page, 'A3');
    await expect(page.getByTestId('formula-input')).toHaveValue('=SUM(A1:A2)');
  });

  test('typed input is parsed into numbers, percents, currency and dates', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '12%');
    await enter(page, 'A2', '$1,234.50');
    await enter(page, 'A3', '2024-02-29');
    await enter(page, 'A4', '=A3+1');
    await enter(page, 'A5', "'00123");
    expect(await shown(page, 'A1')).toBe('12%');
    expect(await shown(page, 'A2')).toBe('$1,234.50');
    expect(await shown(page, 'A3')).toBe('2024-02-29');
    expect(await shown(page, 'A4')).toBe('3/1/2024');
    expect(await shown(page, 'A5')).toBe('00123');
  });

  test('the keyboard reaches the toolbar and leaves the grid and dialogs', async ({ page }) => {
    await open(page);
    await page.getByTestId('doc-title').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('menu-file')).toBeFocused();
    const cell = page.getByTestId('cell-editor');
    await cell.focus();
    await page.keyboard.press('Tab');
    await expect(cell).toBeFocused();
    await expect(cell).toHaveAccessibleDescription(/Escape and then Tab/);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Shift+Tab');
    await expect(cell).not.toBeFocused();
    await cell.focus();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Tab');
    await expect(page.getByRole('button', { name: 'Add sheet' })).toBeFocused();

    await page.getByTestId('menu-file').click();
    await page.getByRole('menuitem', { name: 'Rename' }).click();
    const dialog = page.getByRole('dialog', { name: 'Rename spreadsheet' });
    await expect(dialog).toBeVisible();
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press(i < 3 ? 'Tab' : 'Shift+Tab');
      expect(await dialog.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(cell).toBeFocused();

    // Dialogs without a field hold the focus too: Tab must not move the selection under them.
    await clickCell(page, 'B2');
    for (const name of ['Keyboard shortcuts', 'Supported features and limits']) {
      await page.getByTestId('menu-help').click();
      await page.getByRole('menuitem', { name }).click();
      const info = page.getByRole('dialog', { name });
      await expect(info.getByRole('button', { name: 'Close' })).toBeFocused();
      await page.keyboard.press('Tab');
      await page.keyboard.press('Shift+Tab');
      expect(await info.evaluate((el) => el.contains(document.activeElement))).toBe(true);
      await page.keyboard.press('Escape');
      await expect(info).toBeHidden();
      await expect(cell).toBeFocused();
    }
    await page.keyboard.type('7');
    await page.keyboard.press('Enter');
    expect(await shown(page, 'B2')).toBe('7');
  });

  test('keyboard navigation, Tab/Enter and F2 editing', async ({ page }) => {
    await open(page);
    await clickCell(page, 'B2');
    await page.keyboard.type('one');
    await page.keyboard.press('Tab');
    await page.keyboard.type('two');
    await page.keyboard.press('Enter');
    expect(await shown(page, 'B2')).toBe('one');
    expect(await shown(page, 'C2')).toBe('two');
    await expect(page.getByTestId('name-box')).toHaveValue('C3');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('F2');
    await page.keyboard.type('!');
    await page.keyboard.press('Enter');
    expect(await shown(page, 'C2')).toBe('two!');
    await page.keyboard.press('Control+ArrowUp');
    await expect(page.getByTestId('name-box')).toHaveValue('C2');
    await page.keyboard.press('Control+ArrowUp');
    await expect(page.getByTestId('name-box')).toHaveValue('C1');
    await page.keyboard.press('Escape');
  });

  test('clicking cells while typing a formula inserts references', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '5');
    await enter(page, 'A2', '7');
    await clickCell(page, 'B1');
    await page.keyboard.type('=SUM(');
    const a1 = await cellPoint(page, 'A1');
    const a2 = await cellPoint(page, 'A2');
    await page.mouse.move(a1.x, a1.y);
    await page.mouse.down();
    await page.mouse.move(a2.x, a2.y, { steps: 3 });
    await page.mouse.up();
    await page.keyboard.press('Enter');
    expect(await raw(page, 'B1')).toBe('=SUM(A1:A2)');
    expect(await shown(page, 'B1')).toBe('12');
  });

  test('circular references and errors are reported, not guessed', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '=B1');
    await enter(page, 'B1', '=A1');
    await enter(page, 'C1', '=NOSUCHFUNCTION(1)');
    await enter(page, 'D1', '=1/0');
    expect(await shown(page, 'A1')).toBe('#REF!');
    expect(await shown(page, 'C1')).toBe('#NAME?');
    expect(await shown(page, 'D1')).toBe('#DIV/0!');
  });

  test('undo and redo', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', 'first');
    await enter(page, 'A1', 'second');
    await page.keyboard.press('Control+z');
    expect(await shown(page, 'A1')).toBe('first');
    await page.keyboard.press('Control+z');
    expect(await shown(page, 'A1')).toBe('');
    await page.keyboard.press('Control+y');
    expect(await shown(page, 'A1')).toBe('first');
    await page.getByRole('button', { name: 'Redo' }).click();
    expect(await shown(page, 'A1')).toBe('second');
  });

  test('autocomplete suggests functions', async ({ page }) => {
    await open(page);
    await clickCell(page, 'A1');
    await page.keyboard.type('=VLOO');
    await expect(page.getByTestId('formula-assist')).toContainText('VLOOKUP');
    await page.keyboard.press('Tab');
    await expect(page.getByTestId('cell-editor')).toHaveValue('=VLOOKUP(');
    await page.keyboard.press('Escape');
  });

  test('formatting via toolbar and shortcuts', async ({ page }) => {
    await open(page);
    await enter(page, 'A1', '0.256');
    await clickCell(page, 'A1');
    await page.getByRole('button', { name: 'Format as percent' }).click();
    expect(await shown(page, 'A1')).toBe('25.60%');
    await page.getByRole('button', { name: 'Decrease decimal places' }).click();
    expect(await shown(page, 'A1')).toBe('25.6%');
    await page.keyboard.press('Control+b');
    const bold = await page.evaluate(() => (window as any).__fpSheets.sheet.get(0, 0).s.bold);
    expect(bold).toBe(true);
    await menu(page, 'Format', 'Number', 'Currency');
    expect(await shown(page, 'A1')).toBe('$0.26');
  });
});
