import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import { APP, apiHeaders, signIn, studioTab } from './helpers';
import { LAYOUTS, THEMES, computeLayout, getTheme, newsDebateNameBarHeight, type Rect } from '../../web-app/src/studio/compose';
import { HEADLINE_MAX_LENGTH, fitText, readableOn } from '../../web-app/src/studio/newsDebate';

// The 'news-debate' (TV news debate) layout: pure geometry, the headline fitting, and what the real canvas draws.

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const inside = (r: Rect, w: number, h: number) => r.x >= 0 && r.y >= 0 && r.x + r.w <= w && r.y + r.h <= h && r.w > 0 && r.h > 0;
const LANDSCAPE: [number, number][] = [[640, 360], [1280, 720], [1920, 1080], [2560, 1440]];
const PORTRAIT: [number, number][] = LANDSCAPE.map(([w, h]) => [h, w]);
const SIZES = [...LANDSCAPE, ...PORTRAIT];
const centreX = (r: Rect) => r.x + r.w / 2;

test.describe('news-debate geometry', () => {
  test('is registered: group News, the anchor plus four guests, no slide area, available like every other layout', () => {
    const def = LAYOUTS.find((l) => l.id === 'news-debate')!;
    expect(def).toMatchObject({ group: 'News', maxPeople: 5, hasSlide: false });
    expect('minPeople' in def).toBe(false);
  });

  for (const [w, h] of SIZES) {
    for (let n = 1; n <= 5; n++) {
      for (const headline of [true, false]) {
        test(`${w}x${h} n=${n} headline=${headline}: everything inside the frame, nothing overlapping, a name bar directly under each tile`, () => {
          const geo = computeLayout('news-debate', w, h, n, { headline });
          const tag = `${w}x${h} n=${n}`;
          expect(geo.slide).toBeNull();
          expect(geo.people.length, tag).toBe(n);
          expect(geo.nameBars!.length, tag).toBe(n);
          expect(!!geo.headline, tag).toBe(headline);
          const all = [...(geo.headline ? [geo.headline] : []), ...geo.people, ...geo.nameBars!];
          for (const r of all) expect(inside(r, w, h), `${tag} ${JSON.stringify(r)}`).toBe(true);
          for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) expect(overlaps(all[i], all[j]), `${tag}: ${i} overlaps ${j}`).toBe(false);
          geo.people.forEach((tile, i) => {
            const bar = geo.nameBars![i];
            expect(bar.x, tag).toBe(tile.x);
            expect(bar.w, tag).toBe(tile.w);
            expect(bar.y, `${tag}: the bar starts where the tile ends`).toBe(tile.y + tile.h);
            expect(bar.h, tag).toBe(newsDebateNameBarHeight(w, h));
            expect(Math.min(tile.w, tile.h), tag).toBeGreaterThan(Math.min(w, h) * 0.06);
          });
          if (geo.headline) for (const t of geo.people) expect(t.y, `${tag}: the headline is above every tile`).toBeGreaterThanOrEqual(geo.headline.y + geo.headline.h);
        });
      }
    }
  }

  test('landscape: the anchor is the tall tile on the right (about a third of the width), the guests fill the left block', () => {
    for (const [w, h] of LANDSCAPE) {
      for (let n = 2; n <= 5; n++) {
        const { people } = computeLayout('news-debate', w, h, n);
        const [anchor, ...guests] = people;
        for (const g of guests) {
          expect(g.x + g.w, `${w}x${h} n=${n}`).toBeLessThanOrEqual(anchor.x);
          expect(anchor.h, `${w}x${h} n=${n}`).toBeGreaterThanOrEqual(g.h);
        }
        expect(anchor.w / w).toBeGreaterThan(0.22);
        expect(anchor.w / w).toBeLessThan(0.36);
        expect(anchor.x + anchor.w, 'the anchor ends one gutter from the right edge').toBeLessThanOrEqual(w);
      }
    }
  });

  test('guest arrangement: 1 = one tile, 2 = side by side, 3 = 2 + the last centred, 4 = 2x2 (landscape and portrait)', () => {
    for (const [w, h] of SIZES) {
      const g = (n: number) => computeLayout('news-debate', w, h, n).people.slice(1);
      const one = g(2);
      expect(one.length).toBe(1);
      const two = g(3);
      expect(two[0].y).toBe(two[1].y);
      expect(two[0].x + two[0].w).toBeLessThan(two[1].x);
      expect(two[0].w).toBe(two[1].w);
      const three = g(4);
      expect(three[0].y).toBe(three[1].y);
      expect(three[2].y).toBeGreaterThan(three[0].y + three[0].h);
      expect(Math.abs(centreX(three[2]) - (three[0].x + three[1].x + three[1].w) / 2), `${w}x${h}`).toBeLessThanOrEqual(2);
      const four = g(5);
      expect(four.map((t) => [t.w, t.h])).toEqual(Array(4).fill([four[0].w, four[0].h]));
      expect(four[0].y).toBe(four[1].y);
      expect(four[2].y).toBe(four[3].y);
      expect(four[0].x).toBe(four[2].x);
      expect(four[1].x).toBe(four[3].x);
      // A single guest is the biggest tile; two side by side are each half of it.
      expect(one[0].w).toBeGreaterThan(two[0].w);
    }
  });

  test('portrait: the anchor is a wide tile under the headline, the guests below it', () => {
    for (const [w, h] of PORTRAIT) {
      const geo = computeLayout('news-debate', w, h, 5);
      const [anchor, ...guests] = geo.people;
      for (const gt of guests) expect(gt.y).toBeGreaterThanOrEqual(anchor.y + anchor.h + geo.nameBars![0].h);
      expect(anchor.y).toBeGreaterThanOrEqual(geo.headline!.y + geo.headline!.h);
      expect(anchor.w).toBeGreaterThan(w * 0.8);
    }
  });

  test('the host alone: the anchor tile on its own, centred (landscape) or filling the width (portrait)', () => {
    const l = computeLayout('news-debate', 1280, 720, 1).people[0];
    expect(Math.abs(centreX(l) - 640)).toBeLessThanOrEqual(1);
    const p = computeLayout('news-debate', 720, 1280, 1).people[0];
    expect(p.w).toBeGreaterThan(720 * 0.9);
  });

  test('more than four guests: the layout never has more than five tiles (the rest stay off stage)', () => {
    for (const [w, h] of SIZES) {
      expect(computeLayout('news-debate', w, h, 9).people.length).toBe(5);
      expect(computeLayout('news-debate', w, h).people.length).toBe(5);
      expect(computeLayout('news-debate', w, h, 0).people.length).toBe(1);
    }
  });

  test('no headline: the bar is gone and the tiles start at the top gutter, taller than with it', () => {
    for (const [w, h] of SIZES) {
      const withBar = computeLayout('news-debate', w, h, 5, { headline: true });
      const without = computeLayout('news-debate', w, h, 5, { headline: false });
      expect(without.headline).toBeUndefined();
      expect(without.people[0].y).toBeLessThan(withBar.people[0].y);
      expect(without.people[0].h).toBeGreaterThan(withBar.people[0].h);
    }
  });

  test('the logo: the headline bar stops short of it on either side, and the tiles start below it', () => {
    for (const [w, h] of SIZES) {
      for (const side of ['left', 'right'] as const) {
        const logo: Rect = { x: side === 'right' ? w - 16 - 120 : 16, y: 16, w: 120, h: Math.round(Math.min(w, h) * 0.2) };
        const geo = computeLayout('news-debate', w, h, 5, { headline: true, logo });
        expect(overlaps(geo.headline!, logo), `${side} ${w}x${h}`).toBe(false);
        expect(geo.headline!.w).toBeGreaterThan(w * 0.4);
        for (const t of geo.people) expect(t.y).toBeGreaterThanOrEqual(logo.y + logo.h);
      }
    }
  });

  test('the news-red style: deep red background, a pattern that stays subtle, a bright red accent', () => {
    const t = getTheme('news-red');
    expect(t.id).toBe('news-red');
    expect(t.group).toBe('News');
    expect(t.pattern).toBe('diamonds');
    expect(Number(/,\s*([\d.]+)\)/.exec(t.patternColor)![1])).toBeLessThanOrEqual(0.15);
    expect(THEMES.find((x) => x.id === 'vanilla')!.bg).toEqual(['#000000', '#000000']);
  });
});

test.describe('headline text fitting', () => {
  const measure = (text: string, font: number) => Array.from(text).length * font * 0.55;

  test('a short headline is one line at the biggest size', () => {
    expect(fitText(measure, 'Should the law be repealed?', 900, 120, 60, 10, 2)).toEqual({ font: 60, lines: ['Should the law be repealed?'] });
  });

  test('a long headline shrinks and wraps onto two lines, never more', () => {
    const text = 'Is the new national education policy good for small town students and their teachers';
    const fit = fitText(measure, text, 900, 120, 60, 10, 2);
    expect(fit.lines.length).toBe(2);
    expect(fit.font).toBeLessThan(60);
    expect(fit.lines.join(' ')).toBe(text);
    for (const l of fit.lines) expect(measure(l, fit.font)).toBeLessThanOrEqual(900);
    expect(fit.lines.length * fit.font * 1.18).toBeLessThanOrEqual(120);
  });

  test('Devanagari and other scripts wrap on spaces like any text', () => {
    const text = 'क्या नया कानून वापस लिया जाना चाहिए? देश के सामने बड़ा सवाल';
    const fit = fitText(measure, text, 700, 110, 60, 10, 2);
    expect(fit.lines.length).toBeGreaterThanOrEqual(1);
    expect(fit.lines.join(' ')).toBe(text);
    for (const l of fit.lines) expect(measure(l, fit.font)).toBeLessThanOrEqual(700);
  });

  test('a text that cannot fit even at the smallest size ends with an ellipsis; empty text has no lines', () => {
    const fit = fitText(measure, 'x'.repeat(400), 300, 60, 40, 12, 2);
    expect(fit.font).toBe(12);
    expect(fit.lines.length).toBeLessThanOrEqual(2);
    expect(fit.lines[fit.lines.length - 1].endsWith('…')).toBe(true);
    expect(fitText(measure, '   ', 300, 60, 40, 12, 2).lines).toEqual([]);
    expect(fitText(measure, 'a  b\n c', 900, 60, 40, 12, 1).lines).toEqual(['a b c']);
  });

  test('a single name that is too wide for the bar is cut with an ellipsis on one line', () => {
    const fit = fitText(measure, 'Venkataramanan Subramaniam Iyer-Kulkarni', 120, 40, 24, 8, 1);
    expect(fit.lines.length).toBe(1);
    expect(measure(fit.lines[0], fit.font)).toBeLessThanOrEqual(120);
  });

  test('text colour: white on the red accent, dark on a light accent (Broadsheet cream)', () => {
    expect(readableOn(getTheme('news-red').accent)).toBe('#ffffff');
    expect(readableOn(getTheme('broadsheet').accent)).toBe('#1b1b1f');
    expect(readableOn('rgb(1,2,3)')).toBe('#ffffff');
    expect(HEADLINE_MAX_LENGTH).toBeGreaterThanOrEqual(100);
  });
});

// ---- The real canvas -----------------------------------------------------------------------------------------------

const pixel = (page: Page, x: number, y: number) =>
  page.locator('canvas.studio-canvas').evaluate((c: HTMLCanvasElement, [px, py]: number[]) => {
    const d = c.getContext('2d')!.getImageData(px, py, 1, 1).data;
    return [d[0], d[1], d[2]];
  }, [x, y]);
const isAccentRed = (p: number[]) => p[0] > 150 && p[1] < 90 && p[2] < 100;
const isGreenish = (p: number[]) => p[1] > p[0] + 25 && p[1] > p[2] + 25;
const canvasSize = (page: Page) => page.evaluate(() => { const c = document.querySelector('canvas.studio-canvas') as HTMLCanvasElement; return { width: c.width, height: c.height }; });

async function newDebateStream(api: APIRequestContext, orientation?: 'portrait'): Promise<{ id: string; studioSessionId: string }> {
  const conn = await (await api.post(`${APP}/api/platform-connections/twitch/manual`, { data: { label: 'T', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'k' }, headers: apiHeaders })).json();
  const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Debate', orientation, destinationConnectionIds: [conn.id] }, headers: apiHeaders })).json();
  return { id: stream.id, studioSessionId: stream.studioSessionId };
}

async function openDebate(page: Page, id: string, headline: string | null) {
  await page.goto(`/streams/${id}/studio`);
  await page.getByRole('button', { name: /Start my camera/ }).click();
  await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
  await page.selectOption('#themeSelect', 'news-red');
  await page.selectOption('#layoutSelect', 'news-debate');
  if (headline !== null) {
    await studioTab(page, 'Banners');
    await page.fill('#headlineInput', headline);
  }
}

async function joinGuest(browser: Browser, host: Page, studioSessionId: string, api: APIRequestContext, name: string) {
  const invite = await (await api.post(`${APP}/api/studio-sessions/${studioSessionId}/invites`, { data: {}, headers: apiHeaders })).json();
  const ctx = await browser.newContext({ permissions: ['camera', 'microphone'] });
  const guest = await ctx.newPage();
  await guest.goto(`${APP}/join/${invite.token}`);
  await guest.fill('#displayName', name);
  await guest.getByRole('button', { name: /^Join$/ }).click();
  await expect(guest.locator('.meeting-grid')).toBeVisible();
  await expect(host.locator('.studio-status-toast')).toContainText(`${name} is connected`, { timeout: 20_000 });
  return ctx;
}

test.describe('news-debate on the canvas', () => {
  test('the host alone: red headline bar, patterned deep-red background, the anchor tile with a red name bar under it', async ({ page, context }) => {
    const { api } = await signIn(context);
    const { id } = await newDebateStream(api);
    await openDebate(page, id, 'Should the new law be repealed?');
    const { width, height } = await canvasSize(page);
    const geo = computeLayout('news-debate', width, height, 1, { headline: true });
    const bar = geo.headline!;
    const tile = geo.people[0];
    const nameBar = geo.nameBars![0];
    const theme = getTheme('news-red');

    await expect.poll(async () => isAccentRed(await pixel(page, bar.x + 12, bar.y + bar.h / 2)), { timeout: 10_000 }).toBe(true);
    // The anchor's own picture fills the tile; the name bar is solid accent directly beneath it (not over the video).
    await expect.poll(async () => isGreenish(await pixel(page, tile.x + tile.w / 2, tile.y + tile.h / 2))).toBe(true);
    expect(isAccentRed(await pixel(page, nameBar.x + 8, nameBar.y + nameBar.h / 2))).toBe(true);
    expect(isAccentRed(await pixel(page, nameBar.x + nameBar.w - 8, nameBar.y + nameBar.h / 2))).toBe(true);
    expect(isGreenish(await pixel(page, tile.x + tile.w / 2, tile.y + tile.h - 3))).toBe(true); // no name pill over the picture
    // The deep red background (gradient start colour, pattern lines add a little white).
    const bg = await pixel(page, 3, 3);
    const [r0, g0, b0] = [0x3d, 0x06, 0x10];
    expect(Math.abs(bg[0] - r0)).toBeLessThan(40);
    expect(bg[1]).toBeLessThan(g0 + 40);
    expect(bg[2]).toBeLessThan(b0 + 40);
    expect(theme.bg[0]).toBe('#3d0610');
    // The headline text itself is drawn: some near-white pixels inside the bar.
    const white = await page.locator('canvas.studio-canvas').evaluate((c: HTMLCanvasElement, b) => {
      const d = c.getContext('2d')!.getImageData(b.x, b.y, b.w, b.h).data;
      let n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i] > 235 && d[i + 1] > 235 && d[i + 2] > 235) n++;
      return n;
    }, bar);
    expect(white).toBeGreaterThan(200);
  });

  test('an empty headline hides the bar and the tiles use its space', async ({ page, context }) => {
    const { api } = await signIn(context);
    const { id } = await newDebateStream(api);
    await openDebate(page, id, '');
    const { width, height } = await canvasSize(page);
    const withBar = computeLayout('news-debate', width, height, 1, { headline: true });
    const without = computeLayout('news-debate', width, height, 1, { headline: false });
    // Where the bar would be: plain background (not the accent) -- and the anchor starts higher up.
    await expect.poll(async () => isGreenish(await pixel(page, without.people[0].x + without.people[0].w / 2, without.people[0].y + 6)), { timeout: 10_000 }).toBe(true);
    expect(isAccentRed(await pixel(page, withBar.headline!.x + 12, withBar.headline!.y + withBar.headline!.h / 2))).toBe(false);
    // Typing a headline brings the bar back.
    await page.fill('#headlineInput', 'Back on air');
    await expect.poll(async () => isAccentRed(await pixel(page, withBar.headline!.x + 12, withBar.headline!.y + withBar.headline!.h / 2))).toBe(true);
  });

  test('the headline is kept per stream: it is still there after a reload, with the layout and style', async ({ page, context }) => {
    const { api } = await signIn(context);
    const { id } = await newDebateStream(api);
    await openDebate(page, id, 'Is homework still worth it?');
    await page.reload();
    await expect(page.locator('#layoutSelect')).toHaveValue('news-debate');
    await expect(page.locator('#themeSelect')).toHaveValue('news-red');
    await studioTab(page, 'Banners');
    await expect(page.locator('#headlineInput')).toHaveValue('Is homework still worth it?');
    const { width, height } = await canvasSize(page);
    const bar = computeLayout('news-debate', width, height, 1, { headline: true }).headline!;
    await page.getByRole('button', { name: /Start my camera/ }).click();
    await expect.poll(async () => isAccentRed(await pixel(page, bar.x + 12, bar.y + bar.h / 2)), { timeout: 10_000 }).toBe(true);
    // Another stream starts empty.
    const other = await newDebateStream(api);
    await page.goto(`/streams/${other.id}/studio`);
    await studioTab(page, 'Banners');
    await expect(page.locator('#headlineInput')).toHaveValue('');
  });

  test('a guest joins: the guest tile is beside the anchor (on the right), each with its own name bar under it', async ({ page, context, browser }) => {
    const { api } = await signIn(context);
    const { id, studioSessionId } = await newDebateStream(api);
    await openDebate(page, id, 'Two voices, one question');
    const guestCtx = await joinGuest(browser, page, studioSessionId, api, 'Meera');
    const { width, height } = await canvasSize(page);
    const geo = computeLayout('news-debate', width, height, 2, { headline: true });
    const [anchor, guest] = geo.people;
    expect(anchor.x).toBeGreaterThan(guest.x);
    for (const t of [anchor, guest]) await expect.poll(async () => isGreenish(await pixel(page, t.x + t.w / 2, t.y + t.h / 2)), { timeout: 10_000 }).toBe(true);
    for (const bar of geo.nameBars!) expect(isAccentRed(await pixel(page, bar.x + 8, bar.y + bar.h / 2))).toBe(true);
    // The gap between the guest block and the anchor is background, not a tile.
    const gapX = Math.round((guest.x + guest.w + anchor.x) / 2);
    expect(isGreenish(await pixel(page, gapX, anchor.y + anchor.h / 2))).toBe(false);
    await guestCtx.close();
  });

  test('a vertical stream: headline on top, the anchor under it, name bar under the anchor', async ({ page, context }) => {
    const { api } = await signIn(context);
    const { id } = await newDebateStream(api, 'portrait');
    await openDebate(page, id, 'क्या नया कानून वापस लिया जाना चाहिए?');
    const { width, height } = await canvasSize(page);
    expect(height).toBeGreaterThan(width);
    const geo = computeLayout('news-debate', width, height, 1, { headline: true });
    await expect.poll(async () => isAccentRed(await pixel(page, geo.headline!.x + 12, geo.headline!.y + geo.headline!.h / 2)), { timeout: 10_000 }).toBe(true);
    const tile = geo.people[0];
    await expect.poll(async () => isGreenish(await pixel(page, tile.x + tile.w / 2, tile.y + tile.h / 2))).toBe(true);
    expect(isAccentRed(await pixel(page, geo.nameBars![0].x + 8, geo.nameBars![0].y + geo.nameBars![0].h / 2))).toBe(true);
  });

  test('the other layouts are untouched: grid and an anchor layout draw no headline bar or name bar', async ({ page, context }) => {
    const { api } = await signIn(context);
    const { id } = await newDebateStream(api);
    await openDebate(page, id, 'Not shown elsewhere');
    const { width, height } = await canvasSize(page);
    const bar = computeLayout('news-debate', width, height, 1, { headline: true }).headline!;
    for (const layout of ['grid', 'podcast-split']) {
      await page.selectOption('#layoutSelect', layout);
      await page.waitForTimeout(700); // crossfade
      expect(isAccentRed(await pixel(page, bar.x + 12, bar.y + bar.h / 2)), layout).toBe(false);
    }
  });
});
