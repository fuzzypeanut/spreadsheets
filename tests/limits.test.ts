import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { refusedText } from '../src/model/limits';

const cell = (content: object) => [{ t: 'cell' as const, s: 'sheet', r: 0, c: 0, cell: content }];

describe('texts that the service stores', () => {
  it('has the same answer as the service for every shared example', () => {
    const examples = JSON.parse(readFileSync(join(process.cwd(), 'backend/stored-text.json'), 'utf8'));
    const differ = examples.filter(({ key, style, text, repeat = 0, stored }: any) =>
      !refusedText(cell(style ? { s: { [style]: text + 'é'.repeat(repeat) } } : { [key]: text + 'é'.repeat(repeat) })) !== stored);
    expect(differ).toEqual([]);
  });

  it('names the limit, also for a text inside a list', () => {
    expect(refusedText(cell({ v: 'x'.repeat(33_000) }))).toMatch(/^A cell can have at most 32,768 bytes, and this text has 33,000\./);
    expect(refusedText(cell({ f: 'A1+'.repeat(1500) }))).toMatch(/^A formula can have at most 4,096 bytes, and this one has 4,500\./);
    expect(refusedText([{ t: 'meta', s: 'sheet', key: 'validations', value: [{ values: ['x'.repeat(33_000)] }] }])).toMatch(/32,768/);
    expect(refusedText([...cell({ v: 1 }), ...cell({ v: 'x' }), { t: 'cell', s: 'sheet', r: 1, c: 1, cell: null }])).toBeUndefined();
  });
});
