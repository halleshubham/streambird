// QR code overlay for the broadcast canvas. Encoded in the browser with `uqr` (MIT, no network, no DOM); this file only
// decides where the code goes and paints it. It is an overlay: drawn after the scene and the ads, before the Free plan's
// "Powered by" mark (see useHostStudio's frame()), and it keeps clear of that mark and of the news ticker.
import { encode } from 'uqr';

export type QrCorner = 'tl' | 'tr' | 'bl' | 'br';
export type QrSize = 's' | 'm' | 'l';

export const QR_CORNERS: Array<{ id: QrCorner; label: string }> = [
  { id: 'tl', label: 'Top left' },
  { id: 'tr', label: 'Top right' },
  { id: 'bl', label: 'Bottom left' },
  { id: 'br', label: 'Bottom right' },
];
export const QR_SIZES: Array<{ id: QrSize; label: string; share: number }> = [
  { id: 's', label: 'Small', share: 0.2 },
  { id: 'm', label: 'Medium', share: 0.28 },
  { id: 'l', label: 'Large', share: 0.36 },
];

export interface QrSettings {
  /** What the code opens. Empty = the stream's watch link when known. */
  text: string;
  corner: QrCorner;
  size: QrSize;
}
export const DEFAULT_QR: QrSettings = { text: '', corner: 'bl', size: 'm' };

/** The module matrix (true = dark), or null when the text is empty or too long for a code. */
export function qrMatrix(text: string): boolean[][] | null {
  const t = text.trim();
  if (!t) return null;
  try {
    return encode(t, { ecc: 'M', border: 0 }).data;
  } catch {
    return null;
  }
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The white card (code plus quiet zone) in canvas pixels. `reserveBottom` = the news ticker's height; `avoid` = the Powered-by box. */
export function qrRect(w: number, h: number, corner: QrCorner, size: QrSize, reserveBottom: number, avoid?: Rect | null): Rect {
  const share = QR_SIZES.find((s) => s.id === size)?.share ?? 0.28;
  const side = Math.round(Math.min(w, h) * share);
  const margin = Math.round(Math.min(w, h) * 0.03);
  const left = corner === 'tl' || corner === 'bl';
  const top = corner === 'tl' || corner === 'tr';
  const x = left ? margin : w - margin - side;
  let y = top ? margin : h - reserveBottom - margin - side;
  if (avoid && !top && x + side > avoid.x && x < avoid.x + avoid.w && y + side > avoid.y) {
    y = Math.max(margin, avoid.y - margin - side); // sit just above the mark instead of on it
  }
  return { x, y, w: side, h: side };
}

/** Whole-pixel module size and the white margin around the code inside the card, so the code stays crisp and scannable. */
export function qrModuleBox(n: number, cardPx: number): { mod: number; pad: number } {
  const quiet = 2; // modules of white around the code (the standard asks for 4; 2 scans fine on a clean white card)
  const mod = Math.max(1, Math.floor(cardPx / (n + quiet * 2)));
  return { mod, pad: Math.floor((cardPx - mod * n) / 2) };
}

/** Paints the white card and the dark modules. */
export function drawQr(ctx: CanvasRenderingContext2D, matrix: boolean[][], rect: Rect): void {
  const n = matrix.length;
  const { mod, pad } = qrModuleBox(n, rect.w);
  ctx.save();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
  ctx.fillStyle = '#000000';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) ctx.fillRect(rect.x + pad + c * mod, rect.y + pad + r * mod, mod, mod);
    }
  }
  ctx.restore();
}
