// Small pure helpers for the badges over the studio picture (live timer, viewer count, quality). Chrome only: nothing here is drawn on the canvas.
import { formatElapsed } from './recorder';

/** "LIVE 0:12" style timer: mm:ss, or h:mm:ss after an hour. A start in the future (clock skew) reads 00:00. */
export function liveTimerText(liveSince: number, now: number): string {
  return formatElapsed((now - liveSince) / 1000);
}

/** Total viewers across the destinations that report a count; null when none of them does. */
export function totalViewers(destinations: Array<{ viewerCount: number | null }>): number | null {
  const counted = destinations.filter((d) => typeof d.viewerCount === 'number');
  if (counted.length === 0) return null;
  return counted.reduce((sum, d) => sum + (d.viewerCount ?? 0), 0);
}

/**
 * The quality badge on the stage: the picture actually being sent while live ("720p", the short side so a vertical 9:16
 * stream reads the same way), else the size of the studio canvas.
 */
export function qualityBadgeLabel(sent: { width: number; height: number } | null | undefined, canvas: { width: number; height: number }): string {
  const src = sent && sent.width > 0 && sent.height > 0 ? sent : canvas;
  return `${Math.min(src.width, src.height)}p`;
}
