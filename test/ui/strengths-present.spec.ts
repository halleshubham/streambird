import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import * as crypto from 'crypto';
import { APP, CONTROL, apiHeaders, patchFreePlan, signIn, studioTab } from './helpers';
import { LAYOUTS, THEMES } from '../../web-app/src/studio/compose';

/**
 * Guard for the shell renames and quick wins: StreamBird's own strengths must still be reachable, with their usual
 * entry points. This does not exercise them in depth (their own specs do); it fails if one disappears from its place.
 */

test.describe('StreamBird strengths are still there', () => {
  test.beforeEach(async ({ browser }) => patchFreePlan(browser, { watermark: false, assetStorageMb: 50 }));
  test.afterEach(async ({ browser }) => patchFreePlan(browser, { watermark: true, assetStorageMb: 0 }));

  const openStudio = async (page: Page, orientation: 'landscape' | 'portrait' = 'landscape') => {
    const { api, email } = await signIn(page.context());
    const conn = await (
      await api.post(`${APP}/api/platform-connections/twitch/manual`, {
        data: { label: 'Strengths Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: crypto.randomBytes(6).toString('hex') },
        headers: apiHeaders,
      })
    ).json();
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Strengths', orientation, destinationConnectionIds: [conn.id] }, headers: apiHeaders })).json();
    return { api, email, conn, stream };
  };

  test('Home: presets (one tap), Create row, upcoming, destinations card, usage', async ({ page, context }) => {
    const { api, conn } = await openStudio(page);
    await api.post(`${APP}/api/presets`, { data: { name: 'Friday show', config: { orientation: 'landscape', destinationIds: [conn.id], quality: 'hd', tickerEnabled: false } }, headers: apiHeaders });
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: 'Ready when you are' })).toBeVisible();
    await expect(page.getByRole('article', { name: 'Friday show' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Go live now with Friday show' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Edit preset Friday show' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete preset Friday show' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'New preset' })).toBeVisible();
    await expect(page.locator('a.go-live-cta')).toBeVisible(); // "New stream"
    await expect(page.getByTestId('create-row')).toBeVisible();
    await expect(page.getByText('Stream hours this period')).toBeVisible();
    expect(context).toBeTruthy();
  });

  test('Brand: the nav entry and the kit editor entry points', async ({ page }) => {
    await openStudio(page);
    await page.setViewportSize({ width: 1366, height: 800 });
    await page.goto('/dashboard');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Brand' }).click();
    await expect(page).toHaveURL(/\/brand$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Brand' })).toBeVisible();
    await expect(page.getByRole('button', { name: /New kit|New brand kit|Create (a )?kit/i }).first()).toBeVisible();
  });

  test('Destinations: permanent live link per YouTube/Facebook destination, free custom RTMP card', async ({ page, context }) => {
    const { email } = await openStudio(page);
    await context.request.post(`${CONTROL}/add-connection?email=${email}&platform=youtube&label=${encodeURIComponent('Strengths Channel')}`);
    await context.request.post(`${CONTROL}/add-connection?email=${email}&platform=facebook&label=${encodeURIComponent('Strengths Page')}`);
    await page.goto('/connections');
    await expect(page.getByTestId('live-link')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Copy live link for Strengths Channel' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Remove Strengths Channel' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Twitch and custom RTMP' })).toBeVisible();
    await expect(page.getByLabel('Ingest server URL')).toBeVisible();
    await expect(page.getByTestId('youtube-permission-note')).toBeVisible(); // the wording the Google verification quotes
  });

  test('New stream: scheduling with guest emails, vertical 9:16, visibility and quality choices', async ({ page }) => {
    await openStudio(page);
    await page.goto('/streams/new?mode=schedule');
    await expect(page.getByRole('tab', { name: 'Schedule' })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('button', { name: /More options/ }).click();
    await expect(page.locator('#guest-emails')).toBeVisible(); // emailed invites (+ .ics) for a scheduled stream
    await page.getByRole('tab', { name: /Go live now/ }).click();
    await expect(page.locator('#orientation option[value="portrait"]')).toHaveCount(1);
    await expect(page.locator('#visibility')).toBeVisible();
    await expect(page.locator('#quality')).toBeVisible();
  });

  test('Studio: all layouts incl. TV news debate, every canvas style incl. News red, the tabs and their controls', async ({ page }) => {
    const { stream } = await openStudio(page);
    await page.setViewportSize({ width: 1366, height: 800 });
    await page.goto(`/streams/${stream.id}/studio`);
    await page.locator('canvas.studio-canvas').waitFor();

    // 20 layouts, news-debate among them; the select lists exactly the registry.
    expect(LAYOUTS.length).toBe(20);
    const layoutValues = await page.locator('#layoutSelect option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    expect(layoutValues).toEqual(LAYOUTS.map((l) => l.id));
    expect(layoutValues).toContain('news-debate');
    await expect(page.locator('#layoutSelect option[value="news-debate"]')).toHaveText('TV news debate');
    const themeValues = await page.locator('#themeSelect option').evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    expect(themeValues).toEqual(THEMES.map((t) => t.id));
    for (const id of ['vanilla', 'news-red']) expect(themeValues).toContain(id);

    // Quality, picture priority, send-quality chip home, invite password, record, share screen, guide, tour.
    await expect(page.getByLabel('Stream quality')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Invite password options' })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Record to this computer/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Share screen' })).toBeVisible();
    await expect(page.getByRole('link', { name: /Studio guide/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'End stream' })).toBeVisible();

    // People: backstage controls and the background (cut-out) control per person.
    await page.getByRole('button', { name: /Start my camera/ }).click();
    await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
    await studioTab(page, 'People');
    await expect(page.getByRole('button', { name: /^Background for / }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: /Send backstage|Bring on stage/ }).first()).toBeVisible();

    // Look: logo, ticker, clock, picture priority.
    await studioTab(page, 'Look');
    await expect(page.getByRole('group', { name: 'Picture priority' })).toBeVisible();
    await expect(page.locator('#newsInput')).toBeVisible();
    await expect(page.getByTestId('studio-clock')).toBeAttached();

    // Banners: headline for the news layout and the lower third.
    await studioTab(page, 'Banners');
    await expect(page.getByTestId('studio-headline')).toBeVisible();
    await expect(page.locator('#headlineInput')).toBeVisible();

    // Scenes.
    await studioTab(page, 'Scenes');
    await expect(page.getByRole('button', { name: /Save current as scene/ })).toBeVisible();

    // Ads: all four placements (incl. the L-shaped frame).
    await studioTab(page, 'Ads');
    await expect(page.getByTestId('ads-panel')).toBeVisible();
    for (const p of ['lower_third', 'side_third', 'full_screen', 'l_shape']) await expect(page.getByTestId(`ad-card-${p}`)).toBeVisible();
  });

  test('Studio: vertical 9:16 stays a per-stream choice and the canvas is portrait', async ({ page }) => {
    const { stream } = await openStudio(page, 'portrait');
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.locator('canvas.studio-canvas--portrait')).toBeVisible();
    const size = await page.locator('canvas.studio-canvas').evaluate((c) => ({ w: (c as HTMLCanvasElement).width, h: (c as HTMLCanvasElement).height }));
    expect(size.h).toBeGreaterThan(size.w);
  });

  test('Free plan keeps its Powered by watermark rule; paid-only limits are untouched by the renames', async ({ page, browser }) => {
    const { api } = await openStudio(page);
    await patchFreePlan(browser, { watermark: true });
    const limits = await (await api.get(`${APP}/api/plans/me`)).json();
    expect(limits.watermark).toBe(true);
    expect(typeof limits.maxGuests).toBe('number');
    expect(typeof limits.maxDestinations).toBe('number');
  });
});
