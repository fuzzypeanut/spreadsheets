import { SaxesParser } from 'saxes';

// Validate the exact ZIP bytes before ExcelJS allocates worksheet objects.
// Office import accepts the standard, single-disk ZIP subset within explicit limits.
const MAX_ARCHIVE = 12 * 1024 * 1024;
const MAX_EXPANDED = 48 * 1024 * 1024;
const MAX_ENTRY = 32 * 1024 * 1024;
const MAX_ENTRIES = 256;

// Inspect OPC declarations before ExcelJS can discard unrecognized parts.
function inspect(xml: Uint8Array, losses: Set<string>) {
  const parser = new SaxesParser({xmlns:true});
  parser.on('doctype', () => { throw new Error('Unsupported XML doctype in the XLSX package.'); });
  parser.on('opentag', tag => {
    const attr = (key:string) => tag.attributes[key]?.value ?? '';
    const kind = attr('ContentType') || attr('Type');
    if (/macroEnabled|vbaProject|activeX|oleObject|macroSheet|externalLink|connections|queryTable/i.test(kind))
      throw new Error('Macros, embedded objects and external workbook data are unsupported. The file was not imported.');
    // Strict files store dates as text, which the reader would silently turn into numbers.
    if (/^https?:\/\/purl\.oclc\.org\/ooxml\//i.test(kind))
      throw new Error('Strict Open XML workbooks are unsupported. Save the file as a normal Excel workbook (.xlsx) and import it again.');
    if (tag.local === 'Relationship' && (attr('TargetMode').toLowerCase() === 'external' || /^[a-z]+:|^\/\//i.test(attr('Target')))) {
      if (!kind.endsWith('/hyperlink')) throw new Error('An external data relationship prevents importing this workbook.');
      losses.add('External hyperlinks were converted to plain text.');
    }
  });
  parser.write(new TextDecoder('utf-8',{fatal:true}).decode(xml)).close();
}

// Parts that parts.ts reads.
const READ = /^(\[Content_Types\]\.xml|.*\.rels|xl\/workbook\.xml|xl\/(?:tables\/|comments)[^.]+\.xml|xl\/worksheets\/[^/]+\.xml|xl\/drawings\/[^/]+\.vml)$/i;

export async function verifyXlsxArchive(data: ArrayBuffer | Uint8Array): Promise<{ losses: Set<string>; read: (name: string) => string | undefined }> {
  const losses = new Set<string>();
  const parts = new Map<string, Uint8Array>();
  const bytes = ArrayBuffer.isView(data) ? data : new Uint8Array(data);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const invalid = () => new Error('Invalid or unsupported XLSX archive.');
  if (bytes.length < 22 || bytes.length > MAX_ARCHIVE) throw invalid();
  let end = bytes.length - 22;
  const earliest = Math.max(0, end - 65535);
  while (end >= earliest && (view.getUint32(end, true) !== 0x06054b50 ||
    end + 22 + view.getUint16(end + 20, true) !== bytes.length)) end--;
  if (end < earliest || view.getUint16(end+4,true) || view.getUint16(end+6,true)) throw invalid();
  const count = view.getUint16(end+10,true);
  const start = view.getUint32(end+16,true);
  if (!count || count > MAX_ENTRIES || view.getUint16(end+8,true) !== count ||
      start + view.getUint32(end+12,true) !== end) throw invalid();
  const decoder = new TextDecoder('utf-8',{fatal:true});
  const names = new Set<string>();
  const spans:[number,number][]=[];
  let offset=start, expanded=0;
  for (let entry=0;entry<count;entry++) {
    if (offset+46>end || view.getUint32(offset,true)!==0x02014b50) throw invalid();
    const flags=view.getUint16(offset+8,true), method=view.getUint16(offset+10,true);
    const compressed=view.getUint32(offset+20,true), size=view.getUint32(offset+24,true);
    const nameLength=view.getUint16(offset+28,true), extra=view.getUint16(offset+30,true), comment=view.getUint16(offset+32,true);
    const local=view.getUint32(offset+42,true);
    if ((flags & ~0x080e) || ![0,8].includes(method) || size>MAX_ENTRY || compressed>MAX_ARCHIVE ||
        view.getUint16(offset+34,true) || offset+46+nameLength+extra+comment>end || local+30>start ||
        view.getUint32(local,true)!==0x04034b50 || view.getUint16(local+6,true)!==flags ||
        view.getUint16(local+8,true)!==method || view.getUint16(local+26,true)!==nameLength) throw invalid();
    const name=decoder.decode(bytes.subarray(offset+46,offset+46+nameLength));
    const localName=decoder.decode(bytes.subarray(local+30,local+30+nameLength));
    const first=local+30+nameLength+view.getUint16(local+28,true);
    if (name!==localName || first+compressed>start || names.has(name) ||
        !/^[\w./\[\]-]+$/.test(name) || name.startsWith('/') || name.split('/').includes('..')) throw invalid();
    if (/^xl\/(?:externalLinks\/|vbaProject\.bin$)/i.test(name)) throw new Error('External workbook links and macros are unsupported.');
    if (/^xl\/(?:activeX\/|embeddings\/|macrosheets\/|queryTables\/|connections\.xml$)/i.test(name))
      throw new Error('Embedded objects, macros and external data are unsupported.');
    // Excel keeps the shape of every cell note in a VML drawing. The note itself is imported. Old form controls are there too.
    const omitted = /^xl\/(charts|chartsheets|ctrlProps|diagrams|dialogsheets|drawings|media|model|pivotTables|richData|slicers|threadedComments|timelines)\//i.exec(name);
    if (omitted && !name.endsWith('/') && !/\.vml$/i.test(name) && !name.includes('/_rels/'))
      losses.add(`Unsupported XLSX content will be omitted: ${omitted[1].toLowerCase()}.`);
    const metadata = name === '[Content_Types].xml' || name.endsWith('.rels');
    if (metadata && size > 2*1024*1024) throw invalid();
    const xml = READ.test(name) ? new Uint8Array(size) : undefined;
    if (xml && method === 0) xml.set(bytes.subarray(first,first+compressed));
    names.add(name);
    spans.push([local,first+compressed]);
    expanded+=size;
    if (expanded>MAX_EXPANDED) throw new Error('Expanded XLSX exceeds the workbook import limit.');
    if (method===0 && size!==compressed) throw invalid();
    if (method===8) {
      const reader=new Blob([Uint8Array.from(bytes.subarray(first,first+compressed))]).stream()
        .pipeThrough(new DecompressionStream('deflate-raw')).getReader();
      let actual=0;
      try {
        for (;;) {
          const next=await reader.read();
          if (next.done) break;
          actual+=next.value.byteLength;
          if (actual>size) throw invalid();
          xml?.set(next.value,actual-next.value.byteLength);
        }
      } finally { await reader.cancel(); }
      if (actual!==size) throw invalid();
    }
    if (xml) parts.set(name, xml);
    if (xml && metadata) inspect(xml, losses);
    if (xml && /\.vml$/i.test(name) && /ObjectType\s*=\s*["'](?!Note["'])/i.test(new TextDecoder().decode(xml)))
      losses.add('Unsupported XLSX content will be omitted: form controls.');
    offset+=46+nameLength+extra+comment;
  }
  spans.sort((a,b)=>a[0]-b[0]);
  if (offset!==end || spans.some(([from],index)=>index>0 && from<spans[index-1][1]) ||
      !names.has('[Content_Types].xml') || !names.has('xl/workbook.xml')) throw invalid();
  return { losses, read: (name) => (parts.has(name) ? decoder.decode(parts.get(name)) : undefined) };
}
