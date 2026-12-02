import { expect, test } from '@playwright/test';
import type { APIRequestContext, BrowserContext, Page } from '@playwright/test';
import * as crypto from 'crypto';
import { CONTROL, APP, apiHeaders, canvasPixel, canvasSize, patchFreePlan, signIn, studioTab } from './helpers';
import { qrMatrix, qrModuleBox, qrRect } from '../../web-app/src/studio/qrOverlay';
import { poweredByBox } from '../../web-app/src/studio/poweredBy';

// Shell renames (Home, Destinations, Members, Banners), the Home Create row, Upcoming Active/Used, the Destinations page and the
// studio quick wins (live badge, quality badge, invite sharing, Notes, QR code, Help, end screen).

const DESKTOP = { width: 1366, height: 800 };
const PHONE = { width: 390, height: 800 };

const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

async function twitch(api: APIRequestContext, label = 'Quick Twitch') {
  const r = await api.post(`${APP}/api/platform-connections/twitch/manual`, {
    data: { label, ingestServerUrl: 'rtmp://live.example.com/app', streamKey: crypto.randomBytes(6).toString('hex') },
    headers: apiHeaders,
  });
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { id: string };
}

async function scheduleStream(api: APIRequestContext, connId: string, title: string, inHours = 5) {
  const r = await api.post(`${APP}/api/streams/schedule`, {
    data: { title, scheduledAt: new Date(Date.now() + inHours * 3600_000).toISOString(), timezone: 'UTC', destinationConnectionIds: [connId] },
    headers: apiHeaders,
  });
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { id: string };
}

async function newLiveStream(api: APIRequestContext, title = 'Quick wins stream') {
  const conn = await twitch(api);
  const r = await api.post(`${APP}/api/streams`, { data: { title, destinationConnectionIds: [conn.id] }, headers: apiHeaders });
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { id: string; destinations: Array<{ id: string; platformConnectionId: string }> };
}

/** The studio publishes to MediaMTX over WHIP; answer it locally so the page believes it is on air. */
async function fakeWhip(page: Page) {
  await page.addInitScript(() => {
    RTCPeerConnection.prototype.setRemoteDescription = async () => undefined;
  });
  await page.route('**/*whip*', (route) => route.fulfill({ status: 201, contentType: 'application/sdp', headers: { Location: '/whip/resource' }, body: 'v=0\r\n' }));
}

async function goLive(page: Page) {
  await page.getByRole('button', { name: /Start my camera/ }).click();
  await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
  await page.getByRole('button', { name: /Go live/ }).click();
  await expect(page.getByRole('button', { name: 'Live', exact: true })).toBeVisible();
}

test.describe('renamed pages keep their routes', () => {
  test('desktop: Home, Upcoming, Destinations, Brand, Billing; the old names are gone; routes unchanged', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    await signIn(context);
    await page.goto('/dashboard');
    const nav = page.getByRole('navigation', { name: 'Main' });
    for (const name of ['Home', 'Upcoming', 'Destinations', 'Brand', 'Billing']) await expect(nav.getByRole('link', { name })).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Dashboard' })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Connections' })).toHaveCount(0);
    await expect(nav.getByRole('link', { name: 'Home' })).toHaveAttribute('href', '/dashboard');
    await expect(nav.getByRole('link', { name: 'Destinations' })).toHaveAttribute('href', '/connections');
    await twitch(context.request);
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Home', exact: true })).toBeVisible();
    await nav.getByRole('link', { name: 'Destinations' }).click();
    await expect(page).toHaveURL(/\/connections$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Destinations' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toHaveCount(0);
  });

  test('phone: the tab bar says Destinations and it fits its cell', async ({ page, context }) => {
    await page.setViewportSize(PHONE);
    await signIn(context);
    await page.goto('/dashboard');
    const bar = page.getByRole('navigation', { name: 'Tab bar' });
    const link = bar.getByRole('link', { name: 'Destinations' });
    await expect(link).toBeVisible();
    const fits = await link.evaluate((el) => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getBoundingClientRect().width <= el.getBoundingClientRect().width;
    });
    expect(fits).toBe(true);
    expect(await noSideways(page)).toBe(true);
  });
});

test.describe('Home: the Create row', () => {
  test('Live stream and Schedule cards open the New stream form on the right tab, and the presets stay on the first screen', async ({ page, context }) => {
    const { api } = await signIn(context);
    const conn = await twitch(api);
    const presetName = 'Friday show';
    await api.post(`${APP}/api/presets`, { data: { name: presetName, config: { orientation: 'landscape', destinationIds: [conn.id], quality: 'hd', tickerEnabled: false } }, headers: apiHeaders });

    for (const vp of [DESKTOP, PHONE]) {
      await page.setViewportSize(vp);
      await page.goto('/dashboard');
      const row = page.getByTestId('create-row');
      await expect(row.getByRole('heading', { name: 'Create' })).toBeVisible();
      await expect(row.getByTestId('create-live')).toHaveAttribute('href', '/streams/new');
      await expect(row.getByTestId('create-schedule')).toHaveAttribute('href', '/streams/new?mode=schedule');
      // No recording or webinar cards.
      await expect(row.getByText(/recording|webinar/i)).toHaveCount(0);
      // Presets are still prominent: the heading and the first card start on the first screen (above the phone's tab bar).
      const card = page.getByRole('article', { name: presetName });
      await expect(card).toBeVisible();
      const heading = (await page.getByRole('heading', { name: 'Ready when you are' }).boundingBox())!;
      const cardBox = (await card.boundingBox())!;
      expect(heading.y).toBeLessThan(vp.height * 0.6);
      expect(cardBox.y + Math.min(cardBox.height, 90)).toBeLessThan(vp.height - 70);
      expect(await noSideways(page)).toBe(true);
    }

    await page.getByTestId('create-schedule').click();
    await expect(page).toHaveURL(/\/streams\/new\?mode=schedule$/);
    await expect(page.getByRole('tab', { name: 'Schedule' })).toHaveAttribute('aria-selected', 'true');
    await page.goto('/dashboard');
    await page.getByTestId('create-live').click();
    await expect(page).toHaveURL(/\/streams\/new$/);
    await expect(page.getByRole('tab', { name: /Go live now/ })).toHaveAttribute('aria-selected', 'true');
  });
});

test.describe('New stream: character counters', () => {
  test('Title and Description show n / limit and warn past it; the limits are the API ones', async ({ page, context }) => {
    const { api } = await signIn(context);
    await twitch(api);
    await page.goto('/streams/new');
    const title = page.getByTestId('title-counter');
    await expect(title).toHaveText('0 / 200');
    await page.getByLabel('Title').fill('Hello there');
    await expect(title).toHaveText('11 / 200');
    await page.getByRole('button', { name: /More options/ }).click();
    const desc = page.getByTestId('description-counter');
    await expect(desc).toHaveText('0 / 5000');
    await page.getByLabel('Description').fill('x'.repeat(40));
    await expect(desc).toHaveText('40 / 5000');
    await page.getByLabel('Title').fill('y'.repeat(201));
    await expect(title).toHaveClass(/ui-field-counter--over/);
  });
});

test.describe('Upcoming: Active and Used', () => {
  test('Active keeps the scheduled streams (and their controls); Used holds cancelled ones; empty states say so', async ({ page, context }) => {
    const { api } = await signIn(context);
    await page.setViewportSize(DESKTOP);
    await page.goto('/streams/upcoming');
    await expect(page.getByText('You have nothing scheduled yet')).toBeVisible();
    await page.getByRole('tab', { name: 'Used' }).click();
    await expect(page.getByText('Nothing used yet')).toBeVisible();

    const conn = await twitch(api);
    const keep = await scheduleStream(api, conn.id, 'Keep this one');
    const gone = await scheduleStream(api, conn.id, 'Cancel this one', 6);
    expect(keep.id).not.toBe(gone.id);
    const cancelled = await api.post(`${APP}/api/streams/${gone.id}/schedule/cancel`, { headers: apiHeaders });
    expect(cancelled.ok()).toBeTruthy();

    for (const vp of [DESKTOP, PHONE]) {
      await page.setViewportSize(vp);
      await page.goto('/streams/upcoming');
      await expect(page.getByRole('tab', { name: 'Active' })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('link', { name: 'Open studio for Keep this one' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Details for Keep this one' })).toBeVisible();
      await expect(page.getByText('Cancel this one')).toHaveCount(0);
      await page.getByRole('tab', { name: 'Used' }).click();
      await expect(page.getByRole('tab', { name: 'Used' })).toHaveAttribute('aria-selected', 'true');
      const used = page.getByTestId('upcoming-used');
      await expect(used.getByRole('heading', { name: 'Cancel this one' })).toBeVisible();
      await expect(used.getByText('Cancelled')).toBeVisible();
      await expect(used.getByText('Keep this one')).toHaveCount(0);
      await expect(used.getByRole('link', { name: 'View Cancel this one' })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
    }
  });
});

test.describe('Destinations', () => {
  async function connections(context: BrowserContext, email: string) {
    const yt = await (await context.request.post(`${CONTROL}/add-connection?email=${email}&platform=youtube&label=${encodeURIComponent('Studio Channel')}`)).json();
    const fb = await (await context.request.post(`${CONTROL}/add-connection?email=${email}&platform=facebook&label=${encodeURIComponent('Studio Page')}`)).json();
    await twitch(context.request, 'Studio Twitch');
    return { yt, fb };
  }

  test('each destination has a capability line and grouped actions; Remove and Copy live link stay visible', async ({ page, context }) => {
    const { email } = await signIn(context);
    await connections(context, email);
    for (const vp of [DESKTOP, PHONE]) {
      await page.setViewportSize(vp);
      await page.goto('/connections');
      const caps = page.getByTestId('destination-capability');
      await expect(caps).toHaveCount(3);
      await expect(caps.nth(0)).toContainText('YouTube channel');
      await expect(caps.nth(1)).toContainText('Facebook Page');
      await expect(caps.nth(2)).toContainText('custom RTMP');
      await expect(page.getByRole('button', { name: 'Remove Studio Channel' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Remove Studio Page' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Remove Studio Twitch' })).toBeVisible();
      await expect(page.getByTestId('live-link')).toHaveCount(2);
      await expect(page.getByRole('button', { name: 'Copy live link for Studio Channel' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Reconnect Studio Channel' })).toHaveAttribute('href', '/api/platform-connections/youtube/connect');
      await expect(page.getByRole('link', { name: 'Reconnect Studio Page' })).toHaveAttribute('href', '/api/platform-connections/facebook/connect');
      await expect(page.getByRole('link', { name: /Reconnect Studio Twitch/ })).toHaveCount(0); // a stream key has nothing to sign in to again
      expect(await noSideways(page)).toBe(true);
    }
  });

  test('named RTMP tiles open the custom RTMP form pre-labelled; the server address is left for the host to paste', async ({ page, context }) => {
    await signIn(context);
    for (const vp of [DESKTOP, PHONE]) {
      await page.setViewportSize(vp);
      await page.goto('/connections');
      const tiles = page.getByTestId('rtmp-tiles');
      for (const name of ['Kick', 'X', 'LinkedIn', 'Vimeo', 'Instagram', 'Brightcove']) await expect(tiles.getByRole('button', { name, exact: true })).toBeVisible();
      expect(await noSideways(page)).toBe(true);
    }
    await page.getByTestId('rtmp-tile-kick').click();
    await expect(page.getByLabel('Label')).toHaveValue('Kick');
    await expect(page.getByLabel('Ingest server URL')).toHaveValue('');
    await expect(page.getByTestId('rtmp-tile-hint')).toContainText('Stream URL and Key');
    await expect(page.getByTestId('rtmp-tile-kick')).toHaveAttribute('aria-pressed', 'true');
    await page.getByTestId('rtmp-tile-vimeo').click();
    await expect(page.getByLabel('Label')).toHaveValue('Vimeo');
    await expect(page.getByTestId('rtmp-tile-hint')).toContainText('RTMPS URL');
    await page.getByLabel('Ingest server URL').fill('rtmps://ingest.example.com/live');
    await page.getByLabel('Stream key').fill(crypto.randomBytes(6).toString('hex'));
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(page.getByTestId('toast-host')).toContainText('Connection saved');
    await expect(page.getByRole('button', { name: 'Remove Vimeo' })).toBeVisible();
    await expect(page.getByTestId('rtmp-tile-hint')).toHaveCount(0); // the form went back to its plain state
  });
});

test.describe('studio chrome', () => {
  test('the side tabs: Banners (was Titles), Widgets and Notes exist; Help links to the docs in a new tab', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await page.goto(`/streams/${stream.id}/studio`);
    const tabs = page.getByRole('tablist', { name: 'Studio panels' });
    for (const name of ['People', 'Look', 'Banners', 'Scenes', 'Ads', 'Widgets', 'Notes']) await expect(tabs.getByRole('tab', { name: new RegExp(`^${name}`) })).toBeVisible();
    await expect(tabs.getByRole('tab', { name: /^Titles/ })).toHaveCount(0);
    await studioTab(page, 'Banners');
    await expect(page.locator('#headlineInput')).toBeVisible();
    await expect(page.getByTestId('headline-counter')).toHaveText('0 / 140');
    await page.locator('#headlineInput').fill('Hello');
    await expect(page.getByTestId('headline-counter')).toHaveText('5 / 140');
    const help = page.getByTestId('studio-help');
    await expect(help).toHaveAttribute('href', 'https://shackyapps.in/docs/streambird/');
    await expect(help).toHaveAttribute('target', '_blank');
    await expect(page.getByRole('link', { name: /Studio guide/ })).toBeVisible();
  });

  test('live badge: hidden before Go live; then LIVE with a running timer and the viewer count; role=status', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await fakeWhip(page);
    await page.route('**/api/streams/*/status', (route) =>
      route.fulfill({
        json: {
          status: 'live',
          relayInputStatus: 'connected',
          destinations: stream.destinations.map((d) => ({ id: d.id, platformConnectionId: d.platformConnectionId, status: 'live', platformStatus: 'live', viewerCount: 12, watchUrl: 'https://watch.example.com/x', errorMessage: null })),
        },
      }),
    );
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByTestId('live-badge')).toHaveCount(0);
    await expect(page.getByTestId('resolution-badge')).toHaveText(/720p/); // the chosen quality before going live
    await goLive(page);
    const badge = page.getByTestId('live-badge');
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute('role', 'status');
    await expect(badge).toContainText('LIVE');
    const first = await page.getByTestId('live-timer').innerText();
    await expect(page.getByTestId('live-timer')).not.toHaveText(first, { timeout: 5000 }); // it ticks
    await expect(page.getByTestId('live-timer')).toHaveText(/^\d\d:\d\d$/);
    await expect(page.getByTestId('live-viewers')).toContainText('12', { timeout: 15_000 });
    // It sits over the picture, not outside it.
    const stage = (await page.locator('canvas.studio-canvas').boundingBox())!;
    const b = (await badge.boundingBox())!;
    expect(b.x).toBeGreaterThanOrEqual(stage.x);
    expect(b.y).toBeGreaterThanOrEqual(stage.y);
    expect(b.x + b.width).toBeLessThanOrEqual(stage.x + stage.width);
    // The timer survives a reload (the stream is still live): it keeps counting from the original start.
    await page.reload();
    await expect(page.getByTestId('live-badge')).toBeVisible({ timeout: 20_000 });
  });

  test('resolution badge follows the picture actually being sent', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await page.addInitScript(() => {
      RTCPeerConnection.prototype.setRemoteDescription = async () => undefined;
      let bytes = 0;
      let ts = 1000;
      RTCRtpSender.prototype.getStats = async function () {
        bytes += 750_000;
        ts += 2000;
        return new Map<string, unknown>([['v', { type: 'outbound-rtp', kind: 'video', bytesSent: bytes, timestamp: ts, framesPerSecond: 15, frameWidth: 426, frameHeight: 240, qualityLimitationReason: 'bandwidth' }]]) as unknown as RTCStatsReport;
      };
    });
    await page.route('**/*whip*', (route) => route.fulfill({ status: 201, contentType: 'application/sdp', headers: { Location: '/whip/resource' }, body: 'v=0\r\n' }));
    await page.goto(`/streams/${stream.id}/studio`);
    await goLive(page);
    await expect(page.getByTestId('send-quality')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId('resolution-badge')).toHaveText(/240p/);
    await expect(page.getByTestId('resolution-badge')).toHaveClass(/stage-badge--limited/);
  });

  test('People: Copy invite link at the top uses the same invite; the popover offers Email, WhatsApp and Copy and the plan guest note', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: APP });
    await page.goto(`/streams/${stream.id}/studio`);
    const invites: unknown[] = [];
    await page.route('**/invites', async (route) => {
      if (route.request().method() === 'POST') invites.push(route.request().postDataJSON());
      await route.continue();
    });
    const copy = page.getByTestId('people-copy-invite');
    await expect(copy).toBeVisible();
    await expect(copy).toHaveText(/Copy invite link/);
    // It is the first thing in the People panel.
    const first = await page.locator('#studio-panel-people .panel').first().getAttribute('class');
    expect(first).toContain('studio-people-invite');
    await copy.click();
    await expect.poll(() => invites.length).toBe(1);
    const share = page.getByRole('dialog', { name: 'Invite link settings' });
    await expect(share).toBeVisible();
    const url = (await share.getByTestId('invite-url').innerText()).trim();
    expect(url).toMatch(/\/join\//);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);
    await expect(share.getByTestId('invite-share-email')).toHaveAttribute('href', new RegExp(`^mailto:\\?subject=.*body=.*${encodeURIComponent(url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    await expect(share.getByTestId('invite-share-whatsapp')).toHaveAttribute('href', /^https:\/\/wa\.me\/\?text=/);
    await expect(share.getByTestId('invite-share-copy')).toBeVisible();
    await expect(share.getByTestId('invite-capacity')).toHaveText(/^Up to \d+ guests? at a time on your plan$/);
    // The top-bar Invite button still exists and keeps its name.
    await page.getByRole('button', { name: 'Create guest invite' }).click();
    await expect.poll(() => invites.length).toBe(2);
  });

  test('Notes: private, counted, kept per stream in this browser, and never drawn on the picture', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await page.goto(`/streams/${stream.id}/studio`);
    await page.locator('canvas.studio-canvas').waitFor();
    const before = await canvasSize(page);
    const snap = () => page.evaluate(() => (document.querySelector('canvas.studio-canvas') as HTMLCanvasElement).toDataURL());
    const still = await snap();
    await page.waitForTimeout(400);
    const isStill = (await snap()) === still; // an empty picture does not change on its own
    const px = await canvasPixel(page, before.width / 2, before.height / 2);
    await studioTab(page, 'Notes');
    const area = page.getByRole('textbox', { name: /Notes/ });
    await area.fill('Ask about pricing\nThank the sponsors');
    await expect(page.getByTestId('notes-count')).toHaveText('6 words · 36 characters');
    await page.reload();
    await studioTab(page, 'Notes');
    await expect(page.getByRole('textbox', { name: /Notes/ })).toHaveValue('Ask about pricing\nThank the sponsors');
    // Not on the canvas: no text appears (the middle of an empty picture is unchanged) and nothing was sent anywhere.
    expect(await canvasPixel(page, before.width / 2, before.height / 2)).toEqual(px);
    if (isStill) expect(await snap()).toBe(still);
    const stored = await page.evaluate((id) => localStorage.getItem(`streambird:studio:notes:v1:${id}`), stream.id);
    expect(stored).toBe('Ask about pricing\nThank the sponsors');
  });

  test.describe('QR code on the picture', () => {
    test.beforeEach(async ({ browser }) => patchFreePlan(browser, { watermark: false }));
    test.afterEach(async ({ browser }) => patchFreePlan(browser, { watermark: true }));

    test('Show draws a scannable code in the chosen corner, Hide removes it; default is the watch link', async ({ page, context }) => {
      await page.setViewportSize(DESKTOP);
      const { api } = await signIn(context);
      const stream = await newLiveStream(api);
      await page.route('**/api/streams/*/status', (route) =>
        route.fulfill({
          json: {
            status: 'live',
            relayInputStatus: 'idle',
            destinations: stream.destinations.map((d) => ({ id: d.id, platformConnectionId: d.platformConnectionId, status: 'live', platformStatus: null, viewerCount: null, watchUrl: 'https://watch.example.com/abc', errorMessage: null })),
          },
        }),
      );
      await page.goto(`/streams/${stream.id}/studio`);
      await page.locator('canvas.studio-canvas').waitFor();
      const { width: W, height: H } = await canvasSize(page);
      await studioTab(page, 'Widgets');
      const input = page.locator('#qrText');
      await expect(input).toHaveAttribute('placeholder', 'https://watch.example.com/abc', { timeout: 15_000 });
      const toggle = page.getByTestId('qr-toggle');
      await expect(toggle).toHaveText(/Show QR code/);

      const target = 'https://watch.example.com/abc';
      const matrix = qrMatrix(target)!;
      const rect = qrRect(W, H, 'bl', 'm', 0, null);
      const { mod, pad } = qrModuleBox(matrix.length, rect.w);
      // The middle of the top-left finder pattern is a dark module; the card's corner is white.
      const finder: [number, number] = [rect.x + pad + 3.5 * mod, rect.y + pad + 3.5 * mod];
      const corner: [number, number] = [rect.x + 1, rect.y + 1];
      const isWhite = (p: number[]) => p.every((v) => v > 240);
      const isDark = (p: number[]) => p.every((v) => v < 15);

      expect(isWhite(await canvasPixel(page, ...corner))).toBe(false); // nothing until it is asked for
      await toggle.click();
      await expect(toggle).toHaveText(/Hide QR code/);
      await expect.poll(async () => isWhite(await canvasPixel(page, ...corner))).toBe(true);
      expect(isDark(await canvasPixel(page, ...finder))).toBe(true);
      // Every module of the code is where the encoder put it (a full read-back, so the code on screen is the one for the link).
      for (let r = 0; r < matrix.length; r++) {
        for (let c = 0; c < matrix.length; c++) {
          const p = await canvasPixel(page, rect.x + pad + c * mod + mod / 2, rect.y + pad + r * mod + mod / 2);
          expect(matrix[r][c] ? isDark(p) : isWhite(p), `module ${r},${c}`).toBe(true);
        }
      }

      // Another corner and size move it.
      await page.getByRole('group', { name: 'Corner' }).getByRole('button', { name: 'Top right' }).click();
      const tr = qrRect(W, H, 'tr', 'm', 0, null);
      await expect.poll(async () => isWhite(await canvasPixel(page, tr.x + 1, tr.y + 1))).toBe(true);
      expect(isWhite(await canvasPixel(page, ...corner))).toBe(false);

      // Typing another link changes the code; Hide takes it off.
      await input.fill('https://example.org/other');
      const other = qrMatrix('https://example.org/other')!;
      const o = qrModuleBox(other.length, tr.w);
      await expect
        .poll(async () => {
          const p = await canvasPixel(page, tr.x + o.pad + 3.5 * o.mod, tr.y + o.pad + 3.5 * o.mod);
          return isDark(p);
        })
        .toBe(true);
      await toggle.click();
      await expect(toggle).toHaveText(/Show QR code/);
      await expect.poll(async () => isWhite(await canvasPixel(page, tr.x + 1, tr.y + 1))).toBe(false);
      // The choice of corner and link is remembered for this stream; showing it is not.
      await page.reload();
      await studioTab(page, 'Widgets');
      await expect(page.locator('#qrText')).toHaveValue('https://example.org/other');
      await expect(page.getByTestId('qr-toggle')).toHaveText(/Show QR code/);
    });

    test('on a plan with the Powered by mark the code steps clear of it', async ({ page, context, browser }) => {
      await patchFreePlan(browser, { watermark: true });
      await page.setViewportSize(DESKTOP);
      const { api } = await signIn(context);
      const stream = await newLiveStream(api);
      await page.goto(`/streams/${stream.id}/studio`);
      await page.locator('canvas.studio-canvas').waitFor();
      const { width: W, height: H } = await canvasSize(page);
      await studioTab(page, 'Widgets');
      await page.locator('#qrText').fill('https://example.org/mark');
      await page.getByRole('group', { name: 'Corner' }).getByRole('button', { name: 'Bottom right' }).click();
      await page.getByRole('group', { name: 'Size' }).getByRole('button', { name: 'Large' }).click();
      await page.getByTestId('qr-toggle').click();
      const mark = poweredByBox(W, H, 0);
      const rect = qrRect(W, H, 'br', 'l', 0, mark);
      expect(rect.y + rect.h).toBeLessThanOrEqual(mark.y); // sits above the mark, never on it
      await expect.poll(async () => (await canvasPixel(page, rect.x + 1, rect.y + 1)).every((v) => v > 240)).toBe(true);
    });
  });

  test('the loader says "Entering the studio…" with a rotating one-line tip', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    await page.route(`**/api/streams/${stream.id}`, async (route) => {
      await gate;
      await route.continue();
    });
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByText('Entering the studio…')).toBeVisible();
    const tip = page.getByTestId('loader-tip');
    await expect(tip).toContainText('Tip:');
    const first = await tip.innerText();
    await expect(tip).not.toHaveText(first, { timeout: 8000 });
    release();
    await expect(page.getByRole('toolbar', { name: 'Live controls' })).toBeVisible();
  });
});

test.describe('persistent end screen', () => {
  test('ending the stream keeps the screen: This stream has ended, watch links, Return to Home; nothing redirects', async ({ page, context }) => {
    await page.setViewportSize(DESKTOP);
    const { api } = await signIn(context);
    const stream = await newLiveStream(api);
    await page.route('**/api/streams/*/status', (route) =>
      route.fulfill({
        json: {
          status: 'live',
          relayInputStatus: 'idle',
          destinations: stream.destinations.map((d) => ({ id: d.id, platformConnectionId: d.platformConnectionId, status: 'live', platformStatus: null, viewerCount: null, watchUrl: 'https://watch.example.com/ended', errorMessage: null })),
        },
      }),
    );
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByRole('toolbar', { name: 'Live controls' })).toBeVisible();
    await page.getByRole('button', { name: 'End stream' }).click();
    await page.getByRole('button', { name: 'End stream' }).last().click();
    const ended = page.getByTestId('stream-ended');
    await expect(ended).toBeVisible({ timeout: 15_000 });
    await expect(ended.getByRole('heading', { name: 'This stream has ended' })).toBeVisible();
    await expect(ended.getByRole('link', { name: 'Return to Home' })).toHaveAttribute('href', '/dashboard');
    await expect(ended.getByRole('link', { name: /Watch on Quick Twitch/ })).toHaveAttribute('href', 'https://watch.example.com/ended');
    await expect(ended.getByTestId('ended-download')).toHaveCount(0); // nothing was recorded
    // The old behaviour redirected after 1.5 s; wait well past it.
    await page.waitForTimeout(3500);
    await expect(page).toHaveURL(new RegExp(`/streams/${stream.id}/studio$`));
    await expect(ended).toBeVisible();
    await ended.getByRole('link', { name: 'Return to Home' }).click();
    await expect(page).toHaveURL(/\/dashboard$/);
  });

  test.describe('with a local recording', () => {
    test.beforeEach(async ({ browser }) => {
      const adminCtx = await browser.newContext();
      const admin = await signIn(adminCtx, { superadmin: true });
      await admin.api.patch(`${APP}/api/superadmin/plans/free`, { data: { canRecord: true }, headers: apiHeaders });
      await adminCtx.close();
    });
    test.afterEach(async ({ browser }) => {
      const adminCtx = await browser.newContext();
      const admin = await signIn(adminCtx, { superadmin: true });
      await admin.api.patch(`${APP}/api/superadmin/plans/free`, { data: { canRecord: false }, headers: apiHeaders });
      await adminCtx.close();
    });

    test('a recording that was running when the stream ended can be downloaded again from the end screen', async ({ page, context }) => {
      await page.setViewportSize(DESKTOP);
      const { api } = await signIn(context);
      const stream = await newLiveStream(api);
      await page.addInitScript(() => {
        (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined; // download mode: the file is kept in memory
      });
      await page.goto(`/streams/${stream.id}/studio`);
      await page.getByRole('button', { name: 'Record to this computer', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
      await page.waitForTimeout(2500);
      const firstDownload = page.waitForEvent('download'); // stopping starts the automatic download
      await page.getByRole('button', { name: 'End stream' }).click();
      await page.getByRole('button', { name: 'End stream' }).last().click();
      await firstDownload;
      const button = page.getByTestId('ended-download');
      await expect(button).toBeVisible({ timeout: 15_000 });
      const again = page.waitForEvent('download');
      await button.click();
      expect((await again).suggestedFilename()).toMatch(/^streambird-.*\.(mp4|webm)$/);
    });
  });
});
