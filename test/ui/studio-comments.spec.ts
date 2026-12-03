import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { APP, apiHeaders, patchFreePlan, signIn, studioTab } from './helpers';

// Studio Comments tab (YouTube live chat read through our server) and the studio notice that clears itself.

async function liveStream(context: Parameters<typeof signIn>[0]) {
  const { api } = await signIn(context);
  const conn = await (
    await api.post(`${APP}/api/platform-connections/twitch/manual`, {
      data: { label: 'Comments Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'k' },
      headers: apiHeaders,
    })
  ).json();
  const r = await api.post(`${APP}/api/streams`, { data: { title: 'Comments stream', destinationConnectionIds: [conn.id] }, headers: apiHeaders });
  expect(r.ok()).toBeTruthy();
  return (await r.json()) as { id: string };
}

async function fakeWhip(page: Page) {
  await page.addInitScript(() => {
    RTCPeerConnection.prototype.setRemoteDescription = async () => undefined;
  });
  await page.route('**/*whip*', (route) => route.fulfill({ status: 201, contentType: 'application/sdp', headers: { Location: '/whip/resource' }, body: 'v=0\r\n' }));
}

test.describe('Comments tab', () => {
  test('lists live comments in order, asks only for new ones, and shows one on the stream', async ({ page, context, browser }) => {
    await page.setViewportSize({ width: 1366, height: 800 });
    await patchFreePlan(browser, { canLowerThird: true });
    test.info().annotations.push({ type: 'plan', description: 'free plan lower thirds on for this test' });
    const stream = await liveStream(context);
    await fakeWhip(page);
    const asked: string[] = [];
    const msg = (seq: number, author: string, text: string) => ({ seq, id: `m${seq}`, author, text, at: '2026-01-01T00:00:00Z', platform: 'youtube', source: 'My channel' });
    await page.route('**/api/streams/*/comments*', (route) => {
      const since = new URL(route.request().url()).searchParams.get('since') ?? '0';
      asked.push(since);
      const body =
        since === '0'
          ? { state: 'ok', message: null, comments: [msg(1, 'Asha', 'Namaste from Pune'), msg(2, 'Ravi', 'Great stream')], latest: 2, pollAfterMs: 5000 }
          : { state: 'ok', message: null, comments: [], latest: 2, pollAfterMs: 5000 };
      return route.fulfill({ json: body });
    });
    await page.goto(`/streams/${stream.id}/studio`);
    await page.getByRole('button', { name: /Start my camera/ }).click();
    await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
    await page.getByRole('button', { name: /Go live/ }).click();
    await expect(page.getByRole('button', { name: 'Live', exact: true })).toBeVisible();

    await studioTab(page, 'Comments');
    const items = page.getByTestId('comment-item');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText('Asha');
    await expect(items.nth(0)).toContainText('Namaste from Pune');
    await expect(items.nth(1)).toContainText('Ravi');
    await expect(page.getByText(/read-only/)).toBeVisible();

    await page.getByRole('button', { name: "Show Asha's comment on the stream" }).click();
    await expect(items.nth(0)).toHaveClass(/is-shown/);

    await expect.poll(() => asked.length, { timeout: 15_000 }).toBeGreaterThan(1);
    expect(asked[0]).toBe('0');
    expect(asked[1]).toBe('2'); // only what is new
    await patchFreePlan(browser, { canLowerThird: false });
  });

  test('says why when comments are unavailable', async ({ page, context }) => {
    await page.setViewportSize({ width: 390, height: 800 });
    const stream = await liveStream(context);
    await fakeWhip(page);
    await page.route('**/api/streams/*/comments*', (route) =>
      route.fulfill({ json: { state: 'unavailable', message: 'Comments are shown for YouTube destinations. This stream has none that is live.', comments: [], latest: 0, pollAfterMs: 15000 } }),
    );
    await page.goto(`/streams/${stream.id}/studio`);
    await page.getByRole('button', { name: /Start my camera/ }).click();
    await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
    await page.getByRole('button', { name: /Go live/ }).click();
    await expect(page.getByRole('button', { name: 'Live', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Customize' }).click(); // on a phone the side panels sit behind Customize
    await studioTab(page, 'Comments');
    await expect(page.getByTestId('comments-note')).toContainText('YouTube destinations');
    await expect(page.getByTestId('comment-item')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
});

test.describe('studio notices', () => {
  test('a plain confirmation goes away by itself', async ({ page, context }) => {
    await page.setViewportSize({ width: 1366, height: 800 });
    const stream = await liveStream(context);
    await fakeWhip(page);
    await page.goto(`/streams/${stream.id}/studio`);
    await page.getByRole('button', { name: /Start my camera/ }).click();
    await expect(page.getByRole('button', { name: /Camera on/ })).toBeVisible();
    const toast = page.locator('.studio-status-toast p.status');
    await expect(toast.first()).toBeVisible();
    await expect(toast).toHaveCount(0, { timeout: 12_000 }); // fades on its own (about 6 s)
  });
});
