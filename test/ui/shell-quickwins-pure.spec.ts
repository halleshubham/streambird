import { expect, test } from '@playwright/test';
import { liveTimerText, qualityBadgeLabel, totalViewers } from '../../web-app/src/studio/stageBadges';
import { DEFAULT_QR, QR_CORNERS, QR_SIZES, qrMatrix, qrRect } from '../../web-app/src/studio/qrOverlay';
import { guestCapacityNote, inviteMessage, inviteShareLinks } from '../../web-app/src/studio/inviteShare';
import { noteStats } from '../../web-app/src/studio/notes';
import { RTMP_TILES, capabilityFor, formDefaultsForTile } from '../../web-app/src/lib/destinations';
import { STUDIO_TIPS, tipAt } from '../../web-app/src/lib/tips';
import { isUsedScheduledStream } from '../../web-app/src/lib/schedule';
import { classifySendQuality } from '../../web-app/src/studio/sendQuality';
import { poweredByBox } from '../../web-app/src/studio/poweredBy';

// Pure helpers behind the studio quick wins and the Destinations tiles (no browser involved).

test.describe('live badge helpers', () => {
  test('the timer reads mm:ss, then h:mm:ss, and never goes negative', () => {
    expect(liveTimerText(1000, 1000)).toBe('00:00');
    expect(liveTimerText(0, 83_000)).toBe('01:23');
    expect(liveTimerText(0, 3_725_000)).toBe('1:02:05');
    expect(liveTimerText(5000, 1000)).toBe('00:00'); // clock skew
  });

  test('viewers add up across the destinations that report a count; none reporting = null', () => {
    expect(totalViewers([])).toBeNull();
    expect(totalViewers([{ viewerCount: null }, { viewerCount: null }])).toBeNull();
    expect(totalViewers([{ viewerCount: 3 }, { viewerCount: null }, { viewerCount: 4 }])).toBe(7);
    expect(totalViewers([{ viewerCount: 0 }])).toBe(0);
  });

  test('the quality badge shows the short side of what is being sent, else of the canvas', () => {
    const canvas = { width: 1920, height: 1080 };
    expect(qualityBadgeLabel(null, canvas)).toBe('1080p');
    expect(qualityBadgeLabel({ width: 1280, height: 720 }, canvas)).toBe('720p');
    expect(qualityBadgeLabel({ width: 720, height: 1280 }, { width: 1080, height: 1920 })).toBe('720p'); // vertical stream
    expect(qualityBadgeLabel({ width: 0, height: 0 }, canvas)).toBe('1080p');
  });

  test('the send-quality reading now carries the sent size', () => {
    const q = classifySendQuality({ width: 1280, height: 720, fps: 30, bitrateBps: 3_000_000, limitationReason: null }, { width: 1280, height: 720 });
    expect(q).toMatchObject({ state: 'ok', width: 1280, height: 720 });
  });
});

test.describe('QR code overlay', () => {
  test('encodes text into a square matrix with the three finder patterns; empty or oversized text gives none', () => {
    const m = qrMatrix('https://example.com/watch')!;
    expect(m).not.toBeNull();
    expect(m.length).toBe(m[0].length);
    expect(m.length).toBeGreaterThanOrEqual(21);
    const n = m.length;
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let i = 0; i < 7; i++) {
        expect(m[r0][c0 + i]).toBe(true); // top row of the finder
        expect(m[r0 + 6][c0 + i]).toBe(true); // bottom row
      }
      expect(m[r0 + 1][c0 + 1]).toBe(false); // the white ring
      expect(m[r0 + 3][c0 + 3]).toBe(true); // the centre
    }
    expect(qrMatrix('')).toBeNull();
    expect(qrMatrix('   ')).toBeNull();
    expect(qrMatrix('x'.repeat(5000))).toBeNull();
  });

  test('the same text always gives the same code (so a scan is stable)', () => {
    expect(qrMatrix('https://a.example/x')).toEqual(qrMatrix('https://a.example/x'));
    expect(qrMatrix('https://a.example/x')).not.toEqual(qrMatrix('https://a.example/y'));
  });

  test('every corner and size stays inside the frame, above the ticker, and clear of the Powered by mark', () => {
    for (const [w, h] of [[1280, 720], [1920, 1080], [720, 1280], [1080, 1920]]) {
      const ticker = Math.round(h * 0.08);
      const mark = poweredByBox(w, h, ticker);
      for (const c of QR_CORNERS) {
        for (const s of QR_SIZES) {
          const r = qrRect(w, h, c.id, s.id, ticker, mark);
          expect(r.x).toBeGreaterThanOrEqual(0);
          expect(r.y).toBeGreaterThanOrEqual(0);
          expect(r.x + r.w).toBeLessThanOrEqual(w);
          expect(r.y + r.h).toBeLessThanOrEqual(h - ticker);
          const overlaps = r.x < mark.x + mark.w && r.x + r.w > mark.x && r.y < mark.y + mark.h && r.y + r.h > mark.y;
          expect(overlaps, `${w}x${h} ${c.id} ${s.id} overlaps the mark`).toBe(false);
        }
      }
    }
    expect(DEFAULT_QR).toEqual({ text: '', corner: 'bl', size: 'm' });
  });

  test('larger sizes are larger', () => {
    const [s, m, l] = ['s', 'm', 'l'].map((id) => qrRect(1280, 720, 'tl', id as 's' | 'm' | 'l', 0).w);
    expect(s).toBeLessThan(m);
    expect(m).toBeLessThan(l);
  });
});

test.describe('invite sharing', () => {
  const url = 'https://streambird.example/join/abc123';
  test('Email and WhatsApp links carry the invite, never a password', () => {
    const links = inviteShareLinks(url, 'Friday "show"', true);
    expect(links.email.startsWith('mailto:?subject=')).toBe(true);
    expect(decodeURIComponent(links.email)).toContain(url);
    expect(links.whatsapp.startsWith('https://wa.me/?text=')).toBe(true);
    expect(decodeURIComponent(links.whatsapp.split('text=')[1])).toContain(url);
    expect(inviteMessage(url, 'Show', true)).toContain('separately');
    expect(inviteMessage(url, 'Show', false)).not.toContain('password');
  });

  test('the capacity note comes from the plan and is display only', () => {
    expect(guestCapacityNote(2)).toBe('Up to 2 guests at a time on your plan');
    expect(guestCapacityNote(1)).toBe('Up to 1 guest at a time on your plan');
    expect(guestCapacityNote(null)).toBeNull();
    expect(guestCapacityNote(0)).toBeNull();
  });
});

test('notes count words and characters', () => {
  expect(noteStats('')).toEqual({ words: 0, chars: 0 });
  expect(noteStats('  hello   brave new\nworld ')).toEqual({ words: 4, chars: 26 });
});

test.describe('destinations', () => {
  test('named RTMP tiles: Kick, X, LinkedIn, Vimeo, Instagram, Brightcove, each with a hint; none pre-fills an unverified address', () => {
    expect(RTMP_TILES.map((t) => t.name)).toEqual(['Kick', 'X', 'LinkedIn', 'Vimeo', 'Instagram', 'Brightcove']);
    expect(new Set(RTMP_TILES.map((t) => t.id)).size).toBe(RTMP_TILES.length);
    for (const t of RTMP_TILES) {
      expect(t.hint.length).toBeGreaterThan(20);
      if (t.ingestUrl !== null) expect(t.ingestUrl).toMatch(/^rtmps?:\/\//);
      const d = formDefaultsForTile(t);
      expect(d.label).toBe(t.name);
      expect(d.ingestServerUrl).toBe(t.ingestUrl ?? '');
    }
    // Per-channel / per-event addresses: nothing is guessed (see destinations.ts).
    expect(RTMP_TILES.every((t) => t.ingestUrl === null)).toBe(true);
  });

  test('capability subtitles', () => {
    expect(capabilityFor('youtube')).toMatch(/^YouTube/);
    expect(capabilityFor('facebook')).toMatch(/^Facebook Page/);
    expect(capabilityFor('twitch')).toMatch(/custom RTMP/);
  });
});

test('studio loader tips rotate and wrap', () => {
  expect(STUDIO_TIPS.length).toBeGreaterThan(2);
  expect(tipAt(STUDIO_TIPS, 0)).toBe(STUDIO_TIPS[0]);
  expect(tipAt(STUDIO_TIPS, STUDIO_TIPS.length)).toBe(STUDIO_TIPS[0]);
  expect(tipAt(STUDIO_TIPS, -1)).toBe(STUDIO_TIPS[STUDIO_TIPS.length - 1]);
  expect(tipAt([], 3)).toBe('');
});

test('a scheduled stream is "used" once it has started, ended or been cancelled', () => {
  expect(isUsedScheduledStream({ isScheduledEvent: true, status: 'scheduled' })).toBe(false);
  for (const status of ['live', 'ended', 'failed']) expect(isUsedScheduledStream({ isScheduledEvent: true, status })).toBe(true);
  expect(isUsedScheduledStream({ isScheduledEvent: false, status: 'ended' })).toBe(false); // a plain stream is not a scheduled one
});
