import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
// @ts-expect-error plain JavaScript, used by the Vite configurations
import { notices } from '../notices.mjs';

function bundled(files: Record<string, string>) {
  const directory = path.join(mkdtempSync(path.join(tmpdir(), 'notices-')), 'node_modules/example');
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'package.json'), '{"name":"example","version":"1.0.0","license":"MIT"}');
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(directory, name), text);
  const chunk = { type: 'chunk', code: 'run();', modules: { [directory + '/index.js']: { renderedLength: 1 } } };
  notices().generateBundle.call({ getModuleInfo: () => null }, {}, { 'main.js': chunk });
  return chunk.code;
}

it('puts the license text of a bundled package in the module', () => {
  const code = bundled({ LICENSE: 'Copyright Example */' });
  expect(code).toMatch(/^run\(\);\n\/\*! @license\n/);
  expect(code).toContain('example 1.0.0 (MIT)\n\nCopyright Example * /\n*/');
});

it('refuses a bundled package without a license text', () => {
  expect(() => bundled({ 'README.md': '# Example\n\n## License\n\nMIT\n' })).toThrow('No license text for bundled example 1.0.0 (MIT)');
});
