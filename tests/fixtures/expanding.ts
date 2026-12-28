// Small XLSX files that describe very large areas. Each is a few kilobytes, or compresses to that.
import JSZip from 'jszip';

const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const content = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
const value = '<row r="1"><c r="A1"><v>1</v></c></row>';
const ALL = 'A1:XFD1048576';

export interface Parts { sheets: string[]; names?: string; ids?: number[]; strings?: string }

/** `sheets` holds the elements inside each worksheet, `strings` the shared texts. Style 1 is a yellow fill. */
export async function workbook({ sheets, names = '', ids = [], strings = '' }: Parts): Promise<Uint8Array> {
  const zip = new JSZip();
  const each = (text: (n: number) => string) => sheets.map((_, i) => text(i + 1)).join('');
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
    + `<Override PartName="/xl/workbook.xml" ContentType="${content}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${content}.styles+xml"/>`
    + each((n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${content}.worksheet+xml"/>`)
    + (strings && `<Override PartName="/xl/sharedStrings.xml" ContentType="${content}.sharedStrings+xml"/>`) + '</Types>');
  const rels = (list: string) => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${list}</Relationships>`;
  zip.file('_rels/.rels', rels(`<Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/>`));
  zip.file('xl/_rels/workbook.xml.rels', rels(each((n) => `<Relationship Id="rId${n}" Type="${office}/worksheet" Target="worksheets/sheet${n}.xml"/>`)
    + `<Relationship Id="styles" Type="${office}/styles" Target="styles.xml"/>` + (strings && `<Relationship Id="strings" Type="${office}/sharedStrings" Target="sharedStrings.xml"/>`)));
  if (strings) zip.file('xl/sharedStrings.xml', `<sst ${main}>${strings}</sst>`);
  zip.file('xl/workbook.xml', `<workbook ${main} xmlns:r="${office}"><sheets>${each((n) => `<sheet name="S${n}" sheetId="${ids[n - 1] ?? n}" r:id="rId${n}"/>`)}</sheets>${names && `<definedNames>${names}</definedNames>`}</workbook>`);
  zip.file('xl/styles.xml', `<styleSheet ${main}><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFFFFF00"/></patternFill></fill></fills>`
    + '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="2"><xf fontId="0" fillId="0" borderId="0"/><xf fontId="0" fillId="2" borderId="0" applyFill="1"/></cellXfs><dxfs count="1"><dxf><font><b/></font></dxf></dxfs></styleSheet>');
  sheets.forEach((xml, i) => zip.file(`xl/worksheets/sheet${i + 1}.xml`, `<worksheet ${main}>${xml}</worksheet>`));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

const data = (rows: string) => `<sheetData>${rows}</sheetData>`;
const merged = (...refs: string[]) => `<mergeCells>${refs.map((ref) => `<mergeCell ref="${ref}"/>`).join('')}</mergeCells>`;
const rows = (n: number, row: (r: number) => string) => data(Array.from({ length: n }, (_, i) => row(i + 1)).join(''));

const cells = (n: number, cols: number, cell: (ref: string) => string) => rows(n, (r) => `<row r="${r}">` + Array.from({ length: cols }, (_, c) => cell(String.fromCharCode(65 + c) + r)).join('') + '</row>');
/** A1 is 1. All other cells share a formula that adds up `area`, which holds them too. */
const sums = (n: number, cols: number, area: string) => cells(n, cols, (ref) => ref === 'A1' ? '<c r="A1"><v>1</v></c>'
  : `<c r="${ref}"><f t="shared" si="0"${ref === 'B1' ? ` ref="A1:Z${n}">SUM(${area})</f>` : '/>'}<v>0</v></c>`);
/** Every cell points to the same text. */
const texts = (n: number, cols: number) => cells(n, cols, (ref) => `<c r="${ref}" t="s"><v>0</v></c>`);
const runs = (n: number) => '<si>' + '<r><rPr><b/></rPr><t>a</t></r><r><t>b</t></r>'.repeat(n / 2) + '</si>';

/** Files that must be refused, with a part of the message. */
export const REFUSED: Record<string, { parts: () => Parts; message: RegExp }> = {
  'a merged area over the whole sheet': { parts: () => ({ sheets: [data(value) + merged(ALL)] }), message: /merged/ },
  'merged areas that are too large together': { parts: () => ({ sheets: Array(8).fill(data(value) + merged('A1:Z4000', 'A5000:Z8999')) }), message: /merged/ },
  'a column with a very large number': { parts: () => ({ sheets: ['<cols><col min="1" max="2000000000" width="9" style="1"/></cols>' + data(value)] }), message: /more than 250,000 rows or 16,384 columns/ },
  'a column entry that begins at a very large number': { parts: () => ({ sheets: ['<cols><col min="2000000000" max="1"/></cols>' + data(value)] }), message: /more than 250,000 rows or 16,384 columns/ },
  'a column entry that ends before it begins': { parts: () => ({ sheets: ['<cols><col min="9" max="1"/></cols>' + data(value)] }), message: /column settings/ },
  'a long text with formatting in very many cells': { parts: () => ({ sheets: [texts(20_000, 22)], strings: runs(15_000) }), message: /more than 50,000,000 characters/ },
  'empty far cells with formatting in many rows': { parts: () => ({ sheets: [rows(3500, (r) => `<row r="${r}"><c r="XFD${r}" s="1"/></row>`)] }), message: /50,000,000 positions.*formatting/ },
  'a row with a very large number': { parts: () => ({ sheets: [data('<row r="4000000000"><c r="A4000000000"><v>1</v></c></row>')] }), message: /more than 250,000 rows or 16,384 columns/ },
  'far cells in many rows': { parts: () => ({ sheets: [rows(100_000, (r) => `<row r="${r}"><c r="XFD${r}"><v>1</v></c></row>`)] }), message: /far apart/ },
  'many large array formulas': {
    parts: () => ({ sheets: Array(2).fill(data('<row r="1">' + Array.from({ length: 40 }, (_, i) => {
      const col = String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + i % 26);
      return `<c r="A${col}1"><f t="array" ref="A${col}1:A${col}1000000">1</f><v>1</v></c>`;
    }).join('') + '</row>')) }), message: /array formulas/,
  },
};

const rule = (type: string, inner: string) => `<conditionalFormatting sqref="${ALL}"><cfRule type="${type}" priority="1"${type === 'expression' ? ' dxfId="0"' : ''}>${inner}</cfRule></conditionalFormatting>`;

/** Files that must open. Whole rows and columns are normal in all of these places. */
export const OPENED: Record<string, () => Parts> = {
  'whole columns with a style': () => ({ sheets: ['<cols><col min="1" max="16384" width="20" style="1" customWidth="1"/></cols>' + data(value)] }),
  'whole rows with a style': () => ({ sheets: [rows(1000, (r) => `<row r="${r}" s="1" customFormat="1"><c r="A${r}"><v>${r}</v></c></row>`)] }),
  'merged headers over whole rows': () => ({ sheets: Array(3).fill(data(value) + merged('A1:XFD1', 'A2:Z2', 'A3:A900')) }),
  'data validation on the whole sheet': () => ({ sheets: [data(value) + `<dataValidations count="1"><dataValidation type="whole" sqref="${ALL}"><formula1>1</formula1><formula2>9</formula2></dataValidation></dataValidations>`] }),
  'conditional formats on the whole sheet': () => ({ sheets: [data(value) + rule('expression', '<formula>A1=1</formula>')
    + rule('colorScale', '<colorScale><cfvo type="min"/><cfvo type="max"/><color rgb="FFFF0000"/><color rgb="FF00FF00"/></colorScale>')] }),
  'names for whole sheets': () => ({ sheets: [data('<row r="1"><c r="A1"><v>1</v></c></row>'), data('<row r="1"><c r="A1"><f>SUM(All)+COUNTIF(All,1)</f><v>2</v></c></row>')],
    names: '<definedName name="All">S1!$A$1:$XFD$1048576</definedName><definedName name="_xlnm.Print_Titles" localSheetId="0">S1!$A:$XFD,S1!$1:$1048576</definedName>' }),
  'a hyperlink on the whole sheet': () => ({ sheets: [data(value) + `<hyperlinks><hyperlink ref="${ALL}" location="S1!A1"/></hyperlinks>`] }),
  'every row and column frozen': () => ({ sheets: ['<sheetViews><sheetView workbookViewId="0"><pane xSplit="16384" ySplit="1048576" topLeftCell="XFD1048576" state="frozen"/></sheetView></sheetViews>' + data(value)] }),
  'a sheet with a very large number': () => ({ sheets: [data(value), data(value)], ids: [2_000_000_000, 7] }),
  'merged areas just within the limit': () => ({ sheets: [data(value) + merged('A1:Z38400')] }),
  'far cells just within the limit': () => ({ sheets: [rows(3000, (r) => `<row r="${r}"><c r="${r === 1 ? 'A1' : 'XFD' + r}"><v>1</v></c></row>`)] }),
  'very many formulas that add up the whole sheet': () => ({ sheets: [sums(5000, 20, ALL.replace(/[A-Z]+|\d+/g, '$$$&'))] }),
  'formulas that read each other within the limit': () => ({ sheets: [sums(500, 10, '$A$1:$J$500')] }),
  'texts just within the limit': () => ({ sheets: [cells(1500, 1, (ref) => ref === 'A1' ? '<c r="A1"><v>1</v></c>' : `<c r="${ref}" t="s"><v>0</v></c>`)], strings: `<si><t>${'a'.repeat(32_768)}</t></si>` }),
  'one cell far down on many sheets': () => ({ sheets: Array(64).fill(data('<row r="250000"><c r="A250000"><v>1</v></c></row>')) }),
  'one cell far to the right on many sheets': () => ({ sheets: Array(64).fill(data('<row r="1"><c r="A1"><v>1</v></c><c r="XFD1"><v>1</v></c></row>')) }),
};
