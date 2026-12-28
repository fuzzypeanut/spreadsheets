import {fileURLToPath} from 'node:url';
import type {Plugin} from 'vite';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const stub = '\0exceljs-unused';

/**
 * Builds ExcelJS from its sources. Its ready-made browser bundle contains old copies of its dependencies, among them
 * cryptography packages with known critical flaws. From the sources, the versions in package-lock.json are used, and
 * the parts that this editor never calls stay out: CSV files, and hashing a sheet password.
 */
export function exceljs(): Plugin {
  return {
    name: 'exceljs-from-source',
    enforce: 'pre',
    config: () => ({resolve: {alias: [
      {find: /^exceljs$/, replacement: file('src/io/exceljs.js')},
      // Its own ready-made bundle contains an old pako and does not know the Buffer below.
      {find: /^jszip$/, replacement: file('node_modules/jszip/lib/index.js')},
      // The browser versions of Node modules, by file because the plain names mean the Node modules.
      {find: /^stream$/, replacement: file('node_modules/readable-stream/readable-browser.js')},
      {find: /^buffer$/, replacement: file('node_modules/buffer/index.js')},
      {find: /^events$/, replacement: file('node_modules/events/events.js')},
    ]}}),
    resolveId(source, importer) {
      if (!importer || !/\/node_modules\/exceljs\/lib\//.test(importer)) return;
      if (source === 'fs' || source === '../csv/csv' || source === '../utils/encryptor') return stub;
    },
    load(id) {
      if (id !== stub) return;
      // Any use of a missing part says so, instead of failing somewhere else.
      return `module.exports = new Proxy(class {}, {get(target, name) {
        if (name in target || typeof name === 'symbol' || name === '__esModule' || name === 'default') return target[name];
        throw new Error('This part of ExcelJS is not in the editor: ' + name);
      }});`;
    },
    transform(code, id) {
      if (!/\/node_modules\/(exceljs|jszip|readable-stream)\/.*\.js$/.test(id)) return;
      const names = ["var process = {browser: true, env: {}, nextTick: (run, ...values) => queueMicrotask(() => run(...values))};"];
      if (/\bBuffer\b/.test(code) && !/require\('buffer'\)/.test(code)) names.push("var {Buffer} = require('buffer');");
      return {code: names.join(' ') + code, map: null};
    },
  };
}
