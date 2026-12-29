// Local import/export adapter for CSV, TSV, XLSX and the native JSON format.
import { hasUncalculated } from '../model/commands';
import type { Workbook } from '../model/workbook';
import type { WorkbookJSON } from '../model/types';
import type { ExportResult, FileFormat, ImportExportService, ImportResult } from '../services/types';
import { csvToWorkbook, sheetToCSV } from './csv';

const FORMATS: FileFormat[] = [
  { id: 'xlsx', label: 'Microsoft Excel (.xlsx)', extensions: ['.xlsx'], canImport: true, canExport: true },
  { id: 'csv', label: 'Comma-separated values (.csv, current sheet)', extensions: ['.csv'], canImport: true, canExport: true },
  { id: 'tsv', label: 'Tab-separated values (.tsv, current sheet)', extensions: ['.tsv', '.txt'], canImport: true, canExport: true },
  { id: 'json', label: 'FuzzyPeanut workbook (.fpsheet.json)', extensions: ['.json'], canImport: true, canExport: true },
];

// ---------------------------------------------------------------- XLSX worker

declare const __FP_NATIVE__: boolean;
const native = typeof __FP_NATIVE__ !== "undefined" && __FP_NATIVE__;

/** Far more than the largest accepted workbook needs. */
const JOB_LIMIT = 120_000;
let workerBroken = false;

class WorkerUnavailable extends Error {}

/** Run an XLSX job in a Web Worker of its own, so a file that never finishes cannot block later ones. Null when workers are unavailable. */
function xlsxJob<T>(msg: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> | null {
  if (typeof Worker === 'undefined' || workerBroken) return null;
  let worker: Worker;
  try {
    worker = native
      ? new Worker(import.meta.url, {type:'module'})
      : new Worker(new URL('./xlsx.worker.ts', import.meta.url), {type:'module'});
  } catch {
    workerBroken = true;
    return null;
  }
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('The XLSX file took too long to process. It may be damaged or too complex.')), JOB_LIMIT);
    worker.onmessage = (e: MessageEvent<{ ok: boolean; result?: T; error?: string }>) => {
      if (e.data.ok) resolve(e.data.result as T);
      else reject(new Error(e.data.error));
    };
    worker.onerror = (e) => {
      console.warn('XLSX worker failed.', e.message);
      workerBroken = true;
      reject(new WorkerUnavailable(e.message));
    };
    worker.postMessage(msg, transfer);
  }).finally(() => {
    clearTimeout(timer);
    worker.terminate();
  });
}

function baseName(name: string) {
  return name.replace(/\.(xlsx|csv|tsv|txt|json)$/i, '').replace(/\.fpsheet$/i, '');
}
function safe(name: string) {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'spreadsheet';
}

export const files: ImportExportService = {
  formats: FORMATS,

  async importFile(file: File): Promise<ImportResult> {
    if (file.size>12*1024*1024) throw new Error('The import exceeds the 12 MiB file limit.');
    const name = file.name.toLowerCase();
    const title = baseName(file.name);
    if (name.endsWith('.xlsx')) {
      const job = xlsxJob<ImportResult>({ kind: 'import', data: await file.arrayBuffer(), title });
      if (job) {
        try {
          return await job;
        } catch (e) {
          if (!(e instanceof WorkerUnavailable)) throw e;
        }
      }
      if (native) throw new Error('The isolated XLSX importer is unavailable.');
      const { importXLSX } = await import('./xlsx');
      return importXLSX(await file.arrayBuffer(), title);
    }
    if (name.endsWith('.json')) {
      const doc = JSON.parse(await file.text()) as WorkbookJSON;
      if (doc.format !== 'fuzzypeanut-sheets') throw new Error('Not a FuzzyPeanut workbook file.');
      return { doc, report: { lost: [], notes: [] } };
    }
    if (name.endsWith('.xls') || name.endsWith('.ods') || name.endsWith('.numbers')) {
      throw new Error('This file type is not supported. Save it as .xlsx or .csv and try again.');
    }
    const text = await file.text();
    const delim = name.endsWith('.tsv') || name.endsWith('.txt') ? '\t' : undefined;
    const doc = csvToWorkbook(text, title, title.slice(0, 90) || 'Sheet1', delim);
    return { doc, report: { lost: [], notes: ['Values were typed automatically (numbers, dates, percentages).', 'Delimited text files contain one sheet and no formatting.'] } };
  },

  async exportWorkbook(wb: Workbook, format, sheetId): Promise<ExportResult> {
    const title = safe(wb.title);
    if (format === 'xlsx') {
      type Out = { data: ArrayBuffer; report: ExportResult['report'] };
      let out: Out | null = null;
      const job = xlsxJob<Out>({ kind: 'export', doc: wb.toJSON() });
      if (job) {
        try {
          out = await job;
        } catch (e) {
          if (!(e instanceof WorkerUnavailable)) throw e;
        }
      }
      if (!out && native) throw new Error('The isolated XLSX exporter is unavailable.');
      const { data, report } = out ?? (await (await import('./xlsx')).exportXLSX(wb));
      return { blob: new Blob([data], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), filename: `${title}.xlsx`, report };
    }
    if (format === 'json') {
      return { blob: new Blob([JSON.stringify(wb.toJSON())], { type: 'application/json' }), filename: `${title}.fpsheet.json`, report: { lost: [], notes: [] } };
    }
    const sid = sheetId ?? wb.sheets[0].id;
    const sheet = wb.sheet(sid);
    const text = sheetToCSV(wb, sid, format === 'tsv' ? '\t' : ',');
    const lost: string[] = [];
    if (wb.sheets.length > 1) lost.push(`Only the current sheet ("${sheet.name}") is exported.`);
    if (hasUncalculated(wb, sid, { r1: 0, c1: 0, r2: Infinity, c2: Infinity })) lost.push('Some formulas were not calculated because the workbook reads too many cells. They are exported as #NUM!.');
    lost.push('Formulas are exported as their displayed values; formatting, charts and comments are not included.');
    return {
      blob: new Blob([text], { type: format === 'tsv' ? 'text/tab-separated-values' : 'text/csv' }),
      filename: `${title} - ${safe(sheet.name)}.${format}`,
      report: { lost, notes: [] },
    };
  },
};
