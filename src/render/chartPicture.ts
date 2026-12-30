/**
 * Turns a drawn chart into a PNG. The workspace's content security policy refuses an SVG as the source of an image, so the
 * elements that ChartView draws are drawn again on a canvas. The picture always has the light colours: it is made for the
 * white page of a document, a slide or a message.
 */
const SCALE = 2;
const MAX_SIDE = 8192;
const MAX_PIXELS = 16_000_000;

/** The variables that ChartView uses, as in :root of tokens.css. */
const LIGHT: Record<string, string> = {
  '--grid-bg': '#ffffff', '--grid-text': '#000000', '--grid-line': '#e1e1e1', '--grid-header-line': '#c0c0c0', '--color-text-muted': '#5f6368',
};

export function chartCanvas(svg: SVGSVGElement): HTMLCanvasElement {
  const { width, height } = svg.viewBox.baseVal;
  const scale = Math.min(SCALE, MAX_SIDE / width, MAX_SIDE / height, Math.sqrt(MAX_PIXELS / (width * height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('No canvas.');
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const family = svg.getAttribute('font-family') ?? 'sans-serif';
  for (const el of svg.children) {
    const number = (name: string, fallback = 0) => {
      const value = parseFloat(el.getAttribute(name) ?? '');
      return Number.isFinite(value) ? value : fallback;
    };
    const color = (name: string, fallback: string | null) => {
      const value = el.getAttribute(name);
      if (value === 'none') return null;
      return value ? value.replace(/^var\((--[\w-]+)\)$/, (_, key) => LIGHT[key] ?? '#000000') : fallback;
    };
    const fill = color('fill', '#000000');
    const stroke = color('stroke', null);
    if (el.tagName === 'text') {
      ctx.save();
      const [, x, y, angle] = /^translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\)$/.exec(el.getAttribute('transform') ?? '') ?? [];
      if (angle) {
        ctx.translate(Number(x), Number(y));
        ctx.rotate((Number(angle) * Math.PI) / 180);
      }
      ctx.font = `${number('font-size', 12)}px ${family}`;
      ctx.textAlign = ({ middle: 'center', end: 'right' } as const)[el.getAttribute('text-anchor') ?? ''] ?? 'left';
      ctx.fillStyle = fill ?? '#000000';
      ctx.fillText(el.textContent ?? '', number('x'), number('y'));
      ctx.restore();
      continue;
    }
    let path = new Path2D();
    if (el.tagName === 'rect') path.roundRect(number('x'), number('y'), number('width'), number('height'), number('rx'));
    else if (el.tagName === 'circle') path.arc(number('cx'), number('cy'), number('r'), 0, Math.PI * 2);
    else if (el.tagName === 'path') path = new Path2D(el.getAttribute('d') ?? '');
    else if (el.tagName === 'line') {
      path.moveTo(number('x1'), number('y1'));
      path.lineTo(number('x2'), number('y2'));
    } else throw new Error(`Unknown part of a chart: ${el.tagName}`);
    if (fill && el.tagName !== 'line') {
      ctx.globalAlpha = number('fill-opacity', 1);
      ctx.fillStyle = fill;
      ctx.fill(path);
      ctx.globalAlpha = 1;
    }
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = number('stroke-width', 1);
      ctx.stroke(path);
    }
  }
  return canvas;
}

export function chartPicture(svg: SVGSVGElement): Promise<Blob> {
  const canvas = chartCanvas(svg);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('No picture.'))), 'image/png'));
}
