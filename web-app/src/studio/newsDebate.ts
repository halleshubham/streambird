import type { CanvasTheme, Rect } from './compose';

/**
 * The extras of the 'news-debate' layout (compose.ts holds its geometry): a headline bar across the top and a name bar under
 * every tile, both in the canvas style's accent colour. `fitText` and `readableOn` are pure (unit-tested); the draw functions only
 * paint on the studio canvas, so every destination and the recording get them.
 */

export const HEADLINE_MAX_LENGTH = 140;

const FONT = "'Noto Sans Devanagari', 'Nirmala UI', 'Segoe UI', system-ui, sans-serif";
const LINE_HEIGHT = 1.18;

export interface FittedText {
  font: number;
  lines: string[];
}

export type Measure = (text: string, font: number) => number;

const graphemes = (text: string): string[] => {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: string }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter;
  return Seg ? Array.from(new Seg(undefined, { granularity: 'grapheme' }).segment(text), (x) => x.segment) : Array.from(text);
};

/** Greedy word wrap; null when a single word is wider than the line (so a smaller font is needed). */
function wrapWords(measure: Measure, text: string, font: number, maxW: number): string[] | null {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (measure(next, font) <= maxW) {
      line = next;
      continue;
    }
    if (!line || measure(word, font) > maxW) return null;
    lines.push(line);
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Last resort at the smallest font: break anywhere, and end the last line with an ellipsis if the text still does not fit. */
function wrapChars(measure: Measure, text: string, font: number, maxW: number, maxLines: number): string[] {
  const chars = graphemes(text);
  const lines: string[] = [];
  let line = '';
  let i = 0;
  for (; i < chars.length && lines.length < maxLines; i++) {
    if (line && measure(line + chars[i], font) > maxW) {
      lines.push(line);
      line = '';
      if (lines.length >= maxLines) break;
    }
    line += chars[i];
  }
  if (lines.length < maxLines && line) {
    lines.push(line);
    line = '';
    i = chars.length;
  }
  if (i < chars.length || line) {
    let last = lines.pop() ?? '';
    while (last.length > 1 && measure(`${last}…`, font) > maxW) last = last.slice(0, -1);
    lines.push(`${last}…`);
  }
  return lines;
}

/**
 * The biggest font (maxFont down to minFont) at which `text` wraps into at most `maxLines` lines that fit `maxW` x `maxH`.
 * Works for any script (words are split on spaces; a word longer than the line shrinks the font; at the minimum the text is
 * broken anywhere and ends with an ellipsis). Empty text gives no lines.
 */
export function fitText(measure: Measure, text: string, maxW: number, maxH: number, maxFont: number, minFont: number, maxLines: number): FittedText {
  const clean = text.replace(/\s+/g, ' ').trim();
  const hi = Math.max(1, Math.floor(maxFont));
  const lo = Math.max(1, Math.min(hi, Math.floor(minFont)));
  if (!clean) return { font: lo, lines: [] };
  for (let font = hi; font >= lo; font--) {
    const lines = wrapWords(measure, clean, font, maxW);
    if (lines && lines.length <= maxLines && lines.length * font * LINE_HEIGHT <= maxH) return { font, lines };
  }
  return { font: lo, lines: wrapChars(measure, clean, lo, maxW, maxLines) };
}

const parseHex = (hex: string): [number, number, number] | null => {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const v = m[1].length === 3 ? m[1].split('').map((c) => c + c).join('') : m[1];
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
};

/** White text on a dark or saturated fill, near-black on a light one (e.g. the Broadsheet cream accent). */
export function readableOn(fill: string): string {
  const rgb = parseHex(fill);
  if (!rgb) return '#ffffff';
  const lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
  return lum > 0.62 ? '#1b1b1f' : '#ffffff';
}

const fitCache = new Map<string, FittedText>();

function cachedFit(ctx: CanvasRenderingContext2D, weight: number, text: string, maxW: number, maxH: number, maxFont: number, minFont: number, maxLines: number): FittedText {
  const key = `${weight}|${text}|${Math.round(maxW)}|${Math.round(maxH)}|${Math.round(maxFont)}|${minFont}|${maxLines}`;
  let hit = fitCache.get(key);
  if (!hit) {
    hit = fitText((t, font) => {
      ctx.font = `${weight} ${font}px ${FONT}`;
      return ctx.measureText(t).width;
    }, text, maxW, maxH, maxFont, minFont, maxLines);
    fitCache.set(key, hit);
    if (fitCache.size > 60) fitCache.delete(fitCache.keys().next().value as string);
  }
  return hit;
}

function lightTop(ctx: CanvasRenderingContext2D, rect: Rect, color: string): CanvasGradient {
  const g = ctx.createLinearGradient(0, rect.y, 0, rect.y + rect.h);
  g.addColorStop(0, color);
  g.addColorStop(1, 'rgba(0,0,0,0.22)');
  return g;
}

/** The rounded accent strip with the topic in bold white (one or two lines, shrinking to fit). */
export function drawHeadlineBar(ctx: CanvasRenderingContext2D, rect: Rect, text: string, theme: CanvasTheme): void {
  const radius = Math.round(rect.h * 0.16);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.4)';
  ctx.shadowBlur = Math.max(6, rect.h * 0.1);
  ctx.shadowOffsetY = Math.max(2, rect.h * 0.04);
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
  ctx.fill();
  ctx.restore();
  ctx.save();
  ctx.beginPath();
  ctx.roundRect(rect.x, rect.y, rect.w, rect.h, radius);
  ctx.clip();
  ctx.fillStyle = lightTop(ctx, rect, 'rgba(255,255,255,0.20)');
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.restore();

  const padX = Math.round(rect.h * 0.3);
  const padY = Math.round(rect.h * 0.1);
  const fit = cachedFit(ctx, 800, text, rect.w - 2 * padX, rect.h - 2 * padY, rect.h * 0.52, Math.max(8, Math.round(rect.h * 0.12)), 2);
  if (fit.lines.length === 0) return;
  ctx.save();
  ctx.fillStyle = readableOn(theme.accent);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `800 ${fit.font}px ${FONT}`;
  const lineH = fit.font * LINE_HEIGHT;
  const y0 = rect.y + rect.h / 2 - ((fit.lines.length - 1) * lineH) / 2;
  fit.lines.forEach((line, i) => ctx.fillText(line, rect.x + rect.w / 2, y0 + i * lineH));
  ctx.restore();
}

/**
 * The solid bar under a tile with the person's name centred in bold. It is drawn BEFORE the tile and reaches `ext` px up behind it,
 * so the tile's rounded bottom corners meet the bar without a gap (pass 0 for a see-through tile, which has no card).
 */
export function drawNameBar(ctx: CanvasRenderingContext2D, bar: Rect, name: string, theme: CanvasTheme, ext: number): void {
  const radius = Math.round(Math.min(bar.h * 0.3, bar.w * 0.1));
  ctx.save();
  ctx.fillStyle = theme.accent;
  ctx.beginPath();
  ctx.roundRect(bar.x, bar.y - ext, bar.w, bar.h + ext, [0, 0, radius, radius]);
  ctx.fill();
  ctx.fillStyle = lightTop(ctx, bar, 'rgba(255,255,255,0.14)');
  ctx.fill();
  ctx.restore();

  const padX = Math.round(bar.h * 0.3);
  const fit = cachedFit(ctx, 700, name, bar.w - 2 * padX, bar.h * 0.9, bar.h * 0.52, 8, 1);
  if (fit.lines.length === 0) return;
  ctx.save();
  ctx.fillStyle = readableOn(theme.accent);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = `700 ${fit.font}px ${FONT}`;
  ctx.fillText(fit.lines[0], bar.x + bar.w / 2, bar.y + bar.h / 2 + 1);
  ctx.restore();
}
