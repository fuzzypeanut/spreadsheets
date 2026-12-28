// Reads what ExcelJS drops, expands cell by cell or reads differently: validation rules, defined names,
// tables and settings that change results. The archive check has already bounded every part.
import { SaxesParser } from 'saxes';

export interface RawValidation {
  type: string;
  operator: string;
  strict: boolean;
  dropdown: boolean;
  prompt: boolean;
  sqref: string;
  formulas: string[];
}
export interface RawTable {
  name: string;
  ref: string;
  headerRows: number;
  totalsRows: number;
  columns: string[];
}
export interface SheetParts {
  validations: RawValidation[];
  tables: RawTable[];
  notes: { ref: string; text: string }[];
}
export interface RawName {
  name: string;
  text: string;
  /** Position of the sheet that owns a local name. */
  sheet?: number;
}
export interface PackageParts {
  lost: Set<string>;
  names: RawName[];
  /** By sheet name in lower case. */
  sheets: Map<string, SheetParts>;
  sheetNames: string[];
}

interface XmlNode {
  name: string;
  attrs: Record<string, string>;
  children: XmlNode[];
  text: string;
}

/** A small tree without namespaces. Only used for short parts and fragments. */
function parse(xml: string): XmlNode {
  const root: XmlNode = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  const parser = new SaxesParser({ xmlns: false });
  const local = (name: string) => name.slice(name.indexOf(':') + 1);
  parser.on('doctype', () => { throw new Error('Unsupported XML doctype in the XLSX package.'); });
  parser.on('opentag', (tag) => {
    const node: XmlNode = { name: local(tag.name), attrs: {}, children: [], text: '' };
    for (const [k, v] of Object.entries(tag.attributes)) node.attrs[k] = String(v);
    stack[stack.length - 1].children.push(node);
    stack.push(node);
  });
  parser.on('text', (t) => { stack[stack.length - 1].text += t; });
  parser.on('closetag', () => { stack.pop(); });
  parser.write(xml).close();
  return root;
}

function* walk(node: XmlNode, name: string): Generator<XmlNode> {
  for (const child of node.children) {
    if (child.name === name) yield child;
    else yield* walk(child, name);
  }
}
const yes = (v: string | undefined) => v === '1' || v === 'true';
const textOf = (node: XmlNode): string => node.text + node.children.map(textOf).join('');

/** Every `<tag>…</tag>` in a large part, without parsing the rest of it. */
function fragments(xml: string, tag: string): string[] {
  const out: string[] = [];
  const open = new RegExp(`<((?:\\w+:)?${tag})[\\s>]`, 'g');
  for (let m = open.exec(xml); m; m = open.exec(xml)) {
    const close = `</${m[1]}>`;
    const end = xml.indexOf(close, m.index);
    if (end < 0) break;
    out.push(xml.slice(m.index, end + close.length));
    open.lastIndex = end;
  }
  return out;
}

const SHEET_LOSSES: [RegExp, string][] = [
  [/<\w+:sparklineGroup[\s>]/, 'Sparklines were not imported.'],
  [/<\w+:conditionalFormatting[\s>]/, 'Conditional formats that need a newer Excel feature may be missing or simplified.'],
  [/<(?:row|col)\s[^<>]*\boutlineLevel="[1-9]/, 'Row and column groups were not imported. Collapsed rows and columns stay hidden.'],
  [/<scenarios[\s>]/, 'What-if scenarios were not imported.'],
];

const target = (base: string, path: string) => {
  if (path.startsWith('/')) return path.slice(1);
  const out = base.split('/').slice(0, -1);
  for (const part of path.split('/')) {
    if (part === '..') out.pop();
    else if (part !== '.') out.push(part);
  }
  return out.join('/');
};

/** `read` returns the text of a part, or undefined. Every part is used once, so links cannot multiply the work. */
export function readParts(read: (name: string) => string | undefined, maxSheets: number): PackageParts {
  const used = new Set<string>();
  const once = (path: string) => {
    if (used.has(path)) return undefined;
    used.add(path);
    return read(path);
  };
  const out: PackageParts = { lost: new Set(), names: [], sheets: new Map(), sheetNames: [] };
  const relations = (part: string) => {
    const at = part.lastIndexOf('/') + 1;
    const xml = read(`${part.slice(0, at)}_rels/${part.slice(at)}.rels`);
    return xml ? [...walk(parse(xml), 'Relationship')].map((r) => ({ id: r.attrs.Id, type: r.attrs.Type ?? '', path: target(part, r.attrs.Target ?? '') })) : [];
  };
  const workbook = parse(read('xl/workbook.xml')!);
  const [calc] = walk(workbook, 'calcPr');
  if (yes(calc?.attrs.iterate)) out.lost.add('Iterative calculation is unsupported. Circular formulas show #REF!.');
  if (calc?.attrs.fullPrecision === '0' || calc?.attrs.fullPrecision === 'false') out.lost.add('"Precision as displayed" is unsupported. Formulas use the full precision.');
  if (calc?.attrs.refMode === 'R1C1') out.lost.add('R1C1 reference style is unsupported. References are shown in A1 style.');
  for (const p of walk(workbook, 'workbookProtection')) if (yes(p.attrs.lockStructure) || yes(p.attrs.lockWindows)) out.lost.add('Workbook protection was not imported; its sheets can be changed.');

  const targets = new Map(relations('xl/workbook.xml').map((r) => [r.id, r]));
  const sheets = [...walk(workbook, 'sheet')].map((sheet) => ({ sheet, target: targets.get(Object.entries(sheet.attrs).find(([k]) => /(^|:)id$/.test(k))?.[1] ?? '') }));
  // Chart sheets are listed here too, but they are not imported.
  if (sheets.filter((s) => s.target?.type.endsWith('/worksheet')).length > maxSheets) throw new Error(`The file has more than ${maxSheets} worksheets.`);
  for (const { sheet, target: { path } = { path: undefined } } of sheets) {
    const name = sheet.attrs.name ?? '';
    out.sheetNames.push(name);
    if (path && used.has(path)) throw new Error('Two worksheets use the same part of the XLSX package.');
    const xml = path && once(path);
    if (!xml) continue;
    for (const [pattern, message] of SHEET_LOSSES) if (pattern.test(xml)) out.lost.add(message);
    const parts: SheetParts = { validations: [], tables: [], notes: [] };
    for (const fragment of fragments(xml, 'dataValidations'))
      for (const v of walk(parse(fragment), 'dataValidation')) {
        const child = (n: string) => v.children.find((c) => c.name === n);
        parts.validations.push({
          type: v.attrs.type ?? 'none',
          operator: v.attrs.operator ?? 'between',
          strict: yes(v.attrs.showErrorMessage) && (v.attrs.errorStyle ?? 'stop') === 'stop',
          dropdown: !yes(v.attrs.showDropDown), // the attribute hides the arrow
          prompt: !!(v.attrs.prompt || v.attrs.promptTitle),
          sqref: v.attrs.sqref ?? (child('sqref') ? textOf(child('sqref')!) : ''),
          formulas: ['formula1', 'formula2'].flatMap((n) => (child(n) ? [textOf(child(n)!)] : [])),
        });
      }
    for (const r of relations(path)) {
      const comments = r.type.endsWith('/comments') ? once(r.path) : undefined;
      if (comments)
        for (const c of walk(parse(comments), 'comment')) {
          const text = [...walk(c, 't')].map((t) => t.text).join('');
          // Excel puts an explanation for older versions before the text of a threaded comment.
          parts.notes.push({ ref: c.attrs.ref ?? '', text: decodeEscapes(text.replace(/^\[Threaded comment\][^]*?\nComment:\s*/, '')) });
        }
      const table = r.type.endsWith('/table') ? once(r.path) : undefined;
      if (!table) continue;
      const [t] = walk(parse(table), 'table');
      if (!t) continue;
      parts.tables.push({
        name: t.attrs.displayName ?? t.attrs.name ?? '',
        ref: t.attrs.ref ?? '',
        headerRows: Number(t.attrs.headerRowCount ?? 1),
        totalsRows: Number(t.attrs.totalsRowCount ?? 0),
        columns: [...walk(t, 'tableColumn')].map((c) => decodeEscapes(c.attrs.name ?? '')),
      });
    }
    out.sheets.set(name.toLowerCase(), parts);
  }
  for (const n of walk(workbook, 'definedName'))
    out.names.push({ name: n.attrs.name ?? '', text: textOf(n).trim(), ...(n.attrs.localSheetId !== undefined ? { sheet: Number(n.attrs.localSheetId) } : {}) });
  return out;
}

/** Office writes control characters as _x000D_. */
export const decodeEscapes = (s: string) => s.replace(/_x([0-9A-Fa-f]{4})_/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
