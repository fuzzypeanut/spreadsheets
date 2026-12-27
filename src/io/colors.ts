// Theme and palette colours of Office files.
export interface OfficeColor {
  argb?: string;
  theme?: number;
  tint?: number;
  indexed?: number;
}

const OFFICE_THEME = ['ffffff', '000000', 'e7e6e6', '44546a', '4472c4', 'ed7d31', 'a5a5a5', 'ffc000', '5b9bd5', '70ad47', '0563c1', '954f72'];
const ORDER = ['lt1', 'dk1', 'lt2', 'dk2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];
/** The standard palette from entry 8. Entries 0 to 7 repeat the first eight. */
const PALETTE = ('000000 ffffff ff0000 00ff00 0000ff ffff00 ff00ff 00ffff 800000 008000 000080 808000 800080 008080 c0c0c0 808080 ' +
  '9999ff 993366 ffffcc ccffff 660066 ff8080 0066cc ccccff 000080 ff00ff ffff00 00ffff 800080 800000 008080 0000ff ' +
  '00ccff ccffff ccffcc ffff99 99ccff ff99cc cc99ff ffcc99 3366ff 33cccc 99cc00 ffcc00 ff9900 ff6600 666699 969696 ' +
  '003366 339966 003300 333300 993300 993366 333399 333333').split(' ');

export function readTheme(xml: string | undefined): string[] {
  return ORDER.map((name, i) => {
    const body = xml && new RegExp(`<a:${name}>([\\s\\S]*?)</a:${name}>`).exec(xml)?.[1];
    return (body && /(?:lastClr|srgbClr val)="([0-9A-Fa-f]{6})"/.exec(body)?.[1].toLowerCase()) || OFFICE_THEME[i];
  });
}

/** Lighten (tint > 0) or darken a colour in the HLS model, as Excel does. */
function tinted(hex: string, tint: number): string {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  const h = d === 0 ? 0 : max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  l = tint < 0 ? l * (1 + tint) : l * (1 - tint) + tint;
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h % 2) - 1)), m = l - c / 2;
  const rgb = [[c, x, 0], [x, c, 0], [0, c, x], [0, x, c], [x, 0, c], [c, 0, x]][Math.floor(h) % 6];
  return rgb.map((v) => Math.min(255, Math.max(0, Math.round((v + m) * 255))).toString(16).padStart(2, '0')).join('');
}

export function resolveColor(c: OfficeColor | undefined, theme: string[]): string | undefined {
  if (!c) return undefined;
  let hex: string | undefined;
  if (c.argb && /^([0-9a-f]{2})?[0-9a-f]{6}$/i.test(c.argb)) hex = c.argb.slice(-6).toLowerCase();
  else if (c.theme !== undefined) hex = theme[c.theme];
  else if (c.indexed !== undefined) hex = PALETTE[c.indexed < 8 ? c.indexed : c.indexed - 8];
  if (!hex) return undefined; // 64 and 65 are the system colours, which the editor uses anyway
  return '#' + (c.tint ? tinted(hex, Math.max(-1, Math.min(1, c.tint))) : hex);
}
