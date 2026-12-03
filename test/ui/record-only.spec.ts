import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import * as path from 'path';
import { APP, CONTROL, acceptConfirm, apiHeaders, confirmDialog, signIn } from './helpers';

// Record only: the third tab on New stream. The studio with no destination; the recording is saved on the host's computer.

const SHOTS = process.env.SHOTS_DIR;
const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
};
const noSidewaysScroll = async (page: Page) => {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
};
/** Puts this test's account on a plan (the control endpoint changes that account only, never the shared plan rows). */
async function setPlan(email: string, plan: 'starter' | 'pro') {
  const res = await fetch(`${CONTROL}/set-usage?email=${encodeURIComponent(email)}&hours=0&plan=${plan}`, { method: 'POST' });
  expect(res.ok).toBeTruthy();
}

const DESKTOP = { width: 1366, height: 800 };
const PHONE = { width: 390, height: 800 };

test.describe('Record only: the New stream tab', () => {
  test('a plan with recording: a third tab that needs no destination, the form says nothing is published, and it opens the studio', async ({ page, context }) => {
    const { email } = await signIn(context);
    await setPlan(email, 'pro');
    await page.setViewportSize(DESKTOP);
    await page.goto('/streams/new');
    // No platform connected at all: the old two tabs still ask for a destination ...
    await expect(page.getByRole('tab', { name: 'Go live now' })).toBeVisible();
    await expect(page.getByRole('tab', { name: 'Schedule' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Where should this stream go?' })).toBeVisible();
    // ... but Record only does not.
    const tab = page.getByRole('tab', { name: 'Record only' });
    await expect(tab).toBeEnabled();
    await expect(page.getByTestId('record-locked-note')).toHaveCount(0);
    await tab.click();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('record-only-notice')).toContainText('Nothing is published');
    await expect(page.getByRole('heading', { name: 'Where should this stream go?' })).toHaveCount(0);
    await expect(page.getByText('Stream to')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Start recording' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Go live now' })).toHaveCount(0);
    await shot(page, 'create-record-desktop');

    // Platform-only options are gone from More options; the studio ones stay.
    await page.getByRole('button', { name: /More options/ }).click();
    await expect(page.locator('#orientation')).toBeVisible();
    await expect(page.locator('#quality')).toBeVisible();
    await expect(page.locator('#visibility')).toHaveCount(0);
    await expect(page.locator('#description')).toHaveCount(0);
    await expect(page.getByText('Thumbnail (optional)')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save these settings as a preset' })).toHaveCount(0);

    await page.locator('#title').fill('Podcast take 1');
    await page.getByRole('button', { name: 'Start recording' }).click();
    await expect(page).toHaveURL(/\/streams\/[0-9a-f-]+\/studio$/);
    await expect(page.getByRole('banner').or(page.locator('.studio-title')).first()).toBeVisible();
    await expect(page.locator('.studio-title')).toHaveText('Podcast take 1');
  });

  test('the phone layout fits: three tabs, no sideways scroll', async ({ page, context }) => {
    const { email } = await signIn(context);
    await setPlan(email, 'pro');
    await page.setViewportSize(PHONE);
    await page.goto('/streams/new');
    await page.getByRole('tab', { name: 'Record only' }).click();
    await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();
    await noSidewaysScroll(page);
    const box = (await page.getByRole('tablist', { name: 'When to stream' }).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
    await shot(page, 'create-record-phone');
  });

  test('a plan without recording: the tab is greyed out with the reason and a link to billing, and the server refuses too', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'starter');
    await page.setViewportSize(DESKTOP);
    await page.goto('/streams/new');
    const tab = page.getByRole('tab', { name: 'Record only' });
    await expect(tab).toBeVisible();
    await expect(tab).toBeDisabled();
    const note = page.getByTestId('record-locked-note');
    await expect(note).toContainText('Recording needs Pro');
    await note.getByRole('link', { name: 'See plans' }).click();
    await expect(page).toHaveURL(/\/billing$/);
    await page.goBack();
    // The other tabs are untouched.
    await expect(page.getByRole('tab', { name: 'Go live now' })).toHaveAttribute('aria-selected', 'true');
    await shot(page, 'create-record-locked-desktop');

    await page.setViewportSize(PHONE);
    await expect(note).toBeVisible();
    await noSidewaysScroll(page);
    await shot(page, 'create-record-locked-phone');

    // Not just hidden in the UI: the API says no, so a Free-style account cannot use the studio as a free recorder.
    const res = await api.post(`${APP}/api/streams`, { data: { title: 'sneaky', recordOnly: true }, headers: apiHeaders });
    expect(res.status()).toBe(403);
    expect(JSON.stringify(await res.json())).toContain('Record only needs a plan with recording');
  });
});

test.describe('Record only: the studio', () => {
  test('says recording, not live: no Go live, Start recording writes a file, End shows the download and no watch links', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const created = await api.post(`${APP}/api/streams`, { data: { title: 'Rehearsal', recordOnly: true }, headers: apiHeaders });
    expect(created.status()).toBe(201);
    const stream = await created.json();
    expect(stream).toMatchObject({ recordOnly: true, destinations: [], whipUrl: null });

    // No file picker: the recording is downloaded when it stops (works the same in every browser).
    await page.addInitScript(() => {
      (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined;
    });
    await page.setViewportSize(DESKTOP);
    await page.goto(`/streams/${stream.id}/studio`);

    // Before: a plain explanation and the one big button; none of the live wording or controls.
    await expect(page.getByTestId('record-only-banner')).toContainText('nothing is published');
    await expect(page.getByTestId('preview-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Go live', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Record to this computer', exact: true })).toHaveCount(0);
    await expect(page.getByText('On air')).toHaveCount(0);
    await expect(page.getByTestId('live-badge')).toHaveCount(0);
    await expect(page.locator('.studio-resolution-select select')).toBeEnabled();
    await shot(page, 'studio-record-ready-desktop');

    const start = page.getByRole('button', { name: 'Start recording' });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
    await expect(page.getByTestId('rec-badge')).toContainText('REC');
    await expect(page.getByTestId('live-viewers')).toHaveCount(0);
    await expect(page.locator('.studio-live-pill')).toContainText('Recording');
    await expect(page.getByTestId('record-only-banner')).toHaveCount(0);
    await expect(page.locator('.studio-resolution-select select')).toBeDisabled();
    await expect(page.getByText(/viewers can’t hear you/)).toHaveCount(0);
    await page.waitForTimeout(2500);
    await shot(page, 'studio-recording-desktop');

    // Stop makes the file; the same button can start another one.
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Stop recording' }).click();
    expect((await download).suggestedFilename()).toMatch(/^streambird-rehearsal-.*\.(mp4|webm)$/);
    await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible();

    // End: one confirm that talks about the recording, then the end screen is about the recording.
    await page.getByRole('button', { name: 'End stream' }).click();
    await expect(confirmDialog(page)).toContainText('End the recording session?');
    await acceptConfirm(page);
    const ended = page.getByTestId('stream-ended');
    await expect(ended).toContainText('Your recording session has ended');
    await expect(ended).toContainText('Nothing was published');
    await expect(ended.getByTestId('ended-download')).toBeVisible();
    await expect(page.getByTestId('ended-watch-links')).toHaveCount(0);
    await shot(page, 'studio-ended-desktop');

    // The server agrees it is over, and it bills like any studio session (nothing to tear down).
    const after = await (await api.get(`${APP}/api/streams/${stream.id}`)).json();
    expect(after.status).toBe('ended');
  });

  test('ending while a recording is running finishes and offers it; the stream page explains the record-only session; phone width fits', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Phone check', recordOnly: true }, headers: apiHeaders })).json();
    await page.addInitScript(() => {
      (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = undefined;
    });

    await page.setViewportSize(DESKTOP);
    await page.goto(`/streams/${stream.id}`);
    await expect(page.getByTestId('record-only-note')).toContainText('nothing is published');
    await expect(page.getByRole('link', { name: 'Open studio' })).toBeVisible();

    await page.setViewportSize(PHONE);
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByTestId('record-only-banner')).toBeVisible();
    await shot(page, 'studio-record-ready-phone');
    await page.getByRole('button', { name: 'Start recording' }).click();
    await expect(page.getByRole('button', { name: 'Stop recording' })).toBeVisible();
    await noSidewaysScroll(page);
    await page.waitForTimeout(2000);
    await shot(page, 'studio-recording-phone');
    await page.getByRole('button', { name: 'End stream' }).click();
    await acceptConfirm(page);
    await expect(page.getByTestId('stream-ended')).toContainText('Your recording session has ended');
    await expect(page.getByTestId('ended-download')).toBeVisible();
    await shot(page, 'studio-ended-phone');
  });

  test('a normal go-live studio is unchanged: Go live, no record-only banner, the Record button is where it was', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const conn = await (await api.post(`${APP}/api/platform-connections/twitch/manual`, { data: { label: 'UI Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'k' }, headers: apiHeaders })).json();
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Normal', destinationConnectionIds: [conn.id] }, headers: apiHeaders })).json();
    expect(stream.recordOnly).toBe(false);
    await page.setViewportSize(DESKTOP);
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByRole('button', { name: 'Go live', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Record to this computer', exact: true })).toBeVisible();
    await expect(page.getByTestId('record-only-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Start recording' })).toHaveCount(0);
    // The leave guard is still only for a stream that is really on air.
    const prevented = await page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    });
    expect(prevented).toBe(false);
  });
  test('no viewer wording ever: a stale "was live" flag does not show the slate banner, and the studio-open leave guard applies before Record is pressed', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Guard', recordOnly: true }, headers: apiHeaders })).json();
    // The flag a normal stream leaves behind after going live (it is what triggers the "resume the slate" banner there).
    await page.addInitScript((id) => {
      localStorage.setItem(`streambird:studio:${id}:v1`, JSON.stringify({ wentLive: true, liveSince: Date.now() - 60_000 }));
    }, stream.id);
    await page.setViewportSize(DESKTOP);
    await page.goto(`/streams/${stream.id}/studio`);
    await expect(page.getByTestId('record-only-banner')).toBeVisible();
    await expect(page.locator('.studio-resume-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Resume stream' })).toHaveCount(0);
    // Not recording yet, but the session is open (hours run, guests can be in the room): leaving asks to confirm.
    const prevented = await page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    });
    expect(prevented).toBe(true);
  });

  test('a blocked audio context warns as soon as the studio is open (not only while recording), in record-only wording', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const stream = await (await api.post(`${APP}/api/streams`, { data: { title: 'Audio', recordOnly: true }, headers: apiHeaders })).json();
    await page.addInitScript(() => {
      const w = window as unknown as { AudioContext: typeof AudioContext; __ctxs: AudioContext[]; __suspend: () => void };
      const Orig = w.AudioContext;
      let forced = false;
      w.__ctxs = [];
      w.__suspend = () => {
        forced = true;
        w.__ctxs.forEach((c) => c.dispatchEvent(new Event('statechange')));
      };
      w.AudioContext = class extends Orig {
        constructor(...a: ConstructorParameters<typeof AudioContext>) {
          super(...a);
          w.__ctxs.push(this);
        }
        get state(): AudioContextState {
          return forced ? 'suspended' : super.state;
        }
      } as typeof AudioContext;
    });
    await page.goto(`/streams/${stream.id}/studio`);
    await page.getByRole('button', { name: 'Start my camera' }).click();
    await expect(page.getByRole('button', { name: 'Camera on' })).toBeVisible();
    await expect(page.getByTestId('record-audio-blocked')).toHaveCount(0);
    await page.evaluate(() => (window as unknown as { __suspend: () => void }).__suspend());
    const banner = page.getByTestId('record-audio-blocked');
    await expect(banner).toContainText('a recording would have no sound yet');
    await expect(banner).not.toContainText('viewers');
    await expect(banner.getByRole('button', { name: 'Enable audio' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Start recording' })).toBeVisible(); // still not recording
  });

  test('Record only form ignores the hidden destination pick for its title and kit hint, even with one picked on the other tab', async ({ page, context }) => {
    const { email, api } = await signIn(context);
    await setPlan(email, 'pro');
    const conn = await (await api.post(`${APP}/api/platform-connections/twitch/manual`, { data: { label: 'Kit Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'k' }, headers: apiHeaders })).json();
    await api.post(`${APP}/api/brand-kits`, { data: { name: 'Account default', title: 'Default show' }, headers: apiHeaders });
    const channel = await (await api.post(`${APP}/api/brand-kits`, { data: { name: 'Channel kit', title: 'Channel show' }, headers: apiHeaders })).json();
    expect((await api.put(`${APP}/api/brand-kits/connections/${conn.id}`, { data: { brandKitId: channel.id }, headers: apiHeaders })).ok()).toBeTruthy();

    await page.goto('/streams/new');
    await page.getByLabel(/Kit Twitch/).check();
    await expect(page.getByLabel('Title')).toHaveValue('Channel show'); // the picked destination's kit, as before
    await page.getByRole('tab', { name: 'Record only' }).click();
    // No destination in this mode, so no kit supplies a title (the server's rule too): the field is empty, not the hidden pick's 'Channel show'.
    await expect(page.getByLabel('Title')).toHaveValue('');
    await page.getByRole('button', { name: /More options/ }).click();
    await expect(page.locator('#brandKit')).toBeVisible();
    await expect(page.getByText('"Default look" uses your account default kit.')).toBeVisible();
    await page.getByRole('button', { name: 'Start recording' }).click();
    await expect(page).toHaveURL(/\/streams\/[0-9a-f-]+\/studio$/);
    await expect(page.locator('.studio-title')).toHaveText('Untitled recording');
    // Back on the live tab nothing changed.
    await page.goto('/streams/new');
    await page.getByLabel(/Kit Twitch/).check();
    await expect(page.getByLabel('Title')).toHaveValue('Channel show');
  });
});
