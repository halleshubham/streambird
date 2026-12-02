/** One-line tips shown (rotating) under the "Entering the studio" loader. Short, true, and about things StreamBird really does. */
export const STUDIO_TIPS: string[] = [
  'Tip: invite guests with one link. They join from their browser, nothing to install.',
  'Tip: a wired connection gives the steadiest picture. The quality chip shows what you are really sending.',
  'Tip: save your look as a preset on Home, and next time you go live in one tap.',
  'Tip: use Backstage to bring a guest on stage only when you are ready.',
  'Tip: you can end the stream for every destination at once with End stream.',
];

export function tipAt(tips: string[], index: number): string {
  if (tips.length === 0) return '';
  return tips[((index % tips.length) + tips.length) % tips.length];
}
