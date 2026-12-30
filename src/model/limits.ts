/**
 * What the Spreadsheets service stores of texts, colors and fonts: the rules of backend/validation.rs. It refuses a whole edit when one text
 * breaks them, and nothing is saved until the cell is changed. backend/stored-text.json has examples that the tests of both read.
 */
import type { Op } from './types';

const MAX_TEXT = 32_768;
const MAX_FORMULA = 4096;

function refusal(value: unknown, key: string): string | undefined {
  if (value && typeof value === 'object') {
    for (const [name, entry] of Object.entries(value)) {
      const problem = refusal(entry, Array.isArray(value) ? key : name);
      if (problem) return problem;
    }
    return;
  }
  if (typeof value !== 'string') return;
  const formula = key === 'f', limit = formula ? MAX_FORMULA : MAX_TEXT;
  // A character has one to three bytes for each of its UTF-16 units.
  const bytes = value.length * 3 <= 128 ? 0 : new TextEncoder().encode(value).length;
  if (bytes > limit) return `${formula ? 'A formula' : 'A cell'} can have at most ${limit.toLocaleString('en')} bytes, and this ${formula ? 'one' : 'text'} has ${bytes.toLocaleString('en')}. Letters with accents and other scripts take two or more bytes each.`;
  if (value.includes('\0')) return 'This text has a character that cannot be stored.';
  if (/^(?:color|fill|tabColor)$/.test(key) && !/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return 'This color cannot be stored.';
  if (key === 'font' && (bytes > 128 || value.length > 128 || !/^[\p{Alphabetic}\p{N} _,-]*$/u.test(value))) return 'This font name cannot be stored.';
}

/** Why the service would refuse these changes, for the member. Undefined if it stores them. */
export function refusedText(ops: Op[]): string | undefined {
  for (const op of ops) {
    const problem = refusal(op, '');
    if (problem) return problem;
  }
}
