// ExcelJS makes an object for every cell of a merged area and for every column up to the last one, and it visits every
// position of a sheet or row up to its last entry. A file of a few kilobytes can ask for billions of them.

/** What ExcelJS has read from the file, before it builds the sheets. */
export interface ReadModel {
  sheets?: { id: number }[];
  worksheets: {
    id: number;
    cols?: { min: number; max: number }[] | null;
    rows?: { number: number; cells: { address?: string }[] }[] | null;
    mergeCells?: string[] | null;
  }[];
}

export const MAX_ROWS = 250_000;
const MAX_COLS = 16_384;
/** Cells in all merged areas of the file: 61 merged rows over the whole width. */
const MAX_MERGED = 1_000_000;
/** Positions up to the last cell of every row. */
const MAX_POSITIONS = 50_000_000;

const column = (letters: string) => [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0);
const count = (n: number) => n.toLocaleString('en-US');

export function checkModel(model: ReadModel) {
  const tooLarge = () => new Error(`A worksheet has more than ${count(MAX_ROWS)} rows or ${count(MAX_COLS)} columns. The file was not imported.`);
  let merged = 0, positions = 0;
  for (const { cols, rows, mergeCells } of model.worksheets) {
    let lastRow = 0;
    for (const ref of mergeCells ?? []) {
      const m = /^([A-Z]{1,3})(\d{1,7})(?::([A-Z]{1,3})(\d{1,7}))?$/.exec(ref.replaceAll('$', ''));
      if (!m) throw new Error('The file has a merged area that cannot be read. The file was not imported.');
      const [c1, r1] = [column(m[1]), Number(m[2])];
      const [c2, r2] = m[3] ? [column(m[3]), Number(m[4])] : [c1, r1];
      merged += (Math.abs(r2 - r1) + 1) * (Math.abs(c2 - c1) + 1);
      lastRow = Math.max(lastRow, r1, r2);
    }
    if (merged > MAX_MERGED) throw new Error(`The merged areas in this file cover more than ${count(MAX_MERGED)} cells. The file was not imported.`);
    for (const row of rows ?? []) {
      lastRow = Math.max(lastRow, row.number || 0);
      let at = 0, last = 0;
      for (const { address } of row.cells) {
        at = address ? column(/^\$?([A-Z]*)/.exec(address)![1]) : at + 1;
        last = Math.max(last, at);
      }
      positions += last;
    }
    // ExcelJS makes every column up to `min` too, also when `max` is smaller.
    if (lastRow > MAX_ROWS || cols?.some(({ min, max }) => min > MAX_COLS || max > MAX_COLS)) throw tooLarge();
    if (cols?.some(({ min, max }) => min > max)) throw new Error('The file has column settings that cannot be read. The file was not imported.');
    if (positions > MAX_POSITIONS) throw new Error(`The cells in this file are too far apart. Its rows, each counted up to its last cell, hold more than ${count(MAX_POSITIONS)} positions. Empty cells with formatting count too. Clear the formatting of cells far to the right, or move them closer to the others, and import the file again.`);
  }
  // ExcelJS uses the sheet numbers as positions in a list. They have no other meaning, so small ones do as well.
  const ids = new Map((model.sheets ?? []).map(({ id }, index) => [id, index + 1]));
  for (const sheet of [...(model.sheets ?? []), ...model.worksheets]) sheet.id = ids.get(sheet.id) ?? sheet.id;
}
