import { expect, Page, test } from '@playwright/test';
import { APP, apiHeaders, signIn } from './helpers';

// "Could not create a broadcast on any requested destination" now says which destination failed and why: the 422 body
// carries `message.destinations`, shown under the generic line with a Reconnect link when the connection is the problem.
// A go-live where only some destinations failed shows a non-blocking warning in the studio.

const SHOTS = process.env.SHOTS_DIR; // set to also write review screenshots

const refused = {
  statusCode: 422,
  message: {
    statusCode: 422,
    message: 'Could not create a broadcast on any requested destination',
    error: 'Unprocessable Entity',
    destinations: [
      { connectionId: 'c-yt', platform: 'youtube', label: 'Morning Show Channel', message: 'YouTube refused the request (403 liveStreamingNotEnabled): The user is not enabled for live streaming.', code: 'live_not_enabled' },
      { connectionId: 'c-fb', platform: 'facebook', label: 'Morning Show Page', message: 'Facebook API POST /1/live_videos failed (400): Error validating access token: Session has expired (OAuthException 190) -- reconnect this Facebook Page to fix this.', code: 'token_expired' },
    ],
  },
  timestamp: new Date().toISOString(),
};

async function addTwitch(api: Awaited<ReturnType<typeof signIn>>['api']): Promise<{ id: string }> {
  const res = await api.post(`${APP}/api/platform-connections/twitch/manual`, {
    data: { label: 'Failing Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'k' },
    headers: apiHeaders,
  });
  return res.json();
}

async function expectExplained(page: Page, shot: string) {
  const alert = page.getByRole('alert').filter({ hasText: 'Could not create a broadcast on any requested destination' }).first();
  await expect(alert).toBeVisible(); // the original line stays first
  const list = page.getByTestId('destination-failures');
  await expect(list).toBeVisible();
  await expect(list).toHaveAttribute('role', 'alert');
  const rows = list.getByTestId('destination-failure');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('YouTube');
  await expect(rows.nth(0)).toContainText('Morning Show Channel');
  await expect(rows.nth(0)).toContainText('not enabled for live streaming');
  await expect(rows.nth(0).getByRole('link', { name: 'Reconnect' })).toHaveCount(0); // not a connection problem
  await expect(rows.nth(1)).toContainText('Facebook');
  await expect(rows.nth(1)).toContainText('Morning Show Page');
  await expect(rows.nth(1)).toContainText('Session has expired');
  await expect(rows.nth(1).getByRole('link', { name: 'Reconnect' })).toHaveAttribute('href', '/connections');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${shot}-${page.viewportSize()!.width}.png`, fullPage: true });
}

for (const size of [{ width: 1366, height: 800 }, { width: 390, height: 800 }]) {
  test.describe(`all destinations failed at ${size.width}px`, () => {
    test.use({ viewport: size });

    test('the dashboard "Go live now" card lists each destination and its reason', async ({ page, context }) => {
      const { api } = await signIn(context);
      await addTwitch(api);
      await page.route('**/api/streams', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify(refused) }) : route.continue()));
      await page.goto('/dashboard');
      await page.getByRole('article', { name: 'Go live' }).getByRole('button', { name: 'Go live now' }).click();
      await expectExplained(page, 'dashboard');
      await page.getByTestId('destination-failure').nth(1).getByRole('link', { name: 'Reconnect' }).click();
      await expect(page).toHaveURL(/\/connections$/);
    });

    test('the New stream page shows the same list', async ({ page, context }) => {
      const { api } = await signIn(context);
      await addTwitch(api);
      await page.route('**/api/streams', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify(refused) }) : route.continue()));
      await page.goto('/streams/new');
      await page.getByRole('checkbox', { name: /Failing Twitch/ }).check({ force: true });
      await page.getByRole('button', { name: 'Go live now', exact: true }).last().click();
      await expectExplained(page, 'new-stream');
    });
  });
}

test('an old-style 422 without destinations still shows just the one line', async ({ page, context }) => {
  const { api } = await signIn(context);
  await addTwitch(api);
  const old = { statusCode: 422, message: { statusCode: 422, message: 'Could not create a broadcast on any requested destination', error: 'Unprocessable Entity' }, timestamp: new Date().toISOString() };
  await page.route('**/api/streams', (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify(old) }) : route.continue()));
  await page.goto('/dashboard');
  await page.getByRole('article', { name: 'Go live' }).getByRole('button', { name: 'Go live now' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'any requested destination' })).toBeVisible();
  await expect(page.getByTestId('destination-failures')).toHaveCount(0);
});

for (const size of [{ width: 1366, height: 800 }, { width: 390, height: 800 }]) {
  test(`partial failure: the studio warns, non-blocking, with the reason and a Reconnect link at ${size.width}px`, async ({ page, context }) => {
    await page.setViewportSize(size);
    const { api } = await signIn(context);
    const conn = await addTwitch(api);
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Partial', destinationConnectionIds: [conn.id] }, headers: apiHeaders })).json();
    const dest = stream.destinations[0];
    await page.route(`**/api/streams/${stream.id}/status`, (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'live',
          relayInputStatus: null,
          destinations: [{ id: dest.id, platformConnectionId: conn.id, status: 'failed', platformStatus: null, viewerCount: null, watchUrl: null, errorMessage: 'Twitch refused the request (401): Invalid Credentials. Reconnect it.' }],
        }),
      }),
    );
    await page.goto(`/streams/${stream.id}/studio`);
    const warn = page.getByTestId('destination-failures');
    await expect(warn).toBeVisible({ timeout: 15_000 });
    await expect(warn).toHaveAttribute('role', 'status'); // not an alert: the stream is fine
    await expect(warn).toContainText('could not be set up');
    await expect(warn).toContainText('Failing Twitch');
    await expect(warn).toContainText('Invalid Credentials');
    await expect(warn.getByRole('link', { name: 'Reconnect' })).toHaveAttribute('href', '/connections');
    // Nothing is blocked: the studio's own controls are still usable.
    await expect(page.getByRole('button', { name: 'Go live', exact: true })).toBeEnabled({ timeout: 15_000 });
    if (SHOTS) await page.screenshot({ path: `${SHOTS}/studio-warning-${size.width}.png` });
    await warn.getByRole('button', { name: 'Dismiss destination warning' }).click();
    await expect(warn).toHaveCount(0);
  });
}
