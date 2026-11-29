import { randomBytes } from 'crypto';
import { STREAM_PROVIDERS } from '../../src/providers/provider.tokens';
import { PlatformConnectionsService } from '../../src/platform-connections/platform-connections.service';
import { Platform } from '../../src/common/enums/platform.enum';
import type { StreamProvider } from '../../src/providers/stream-provider.interface';
import { describeE2E, bootApp, Client, Harness } from './harness';

const rand = () => randomBytes(4).toString('hex');
const OK = { ingestUrl: 'rtmp://live.example.com/app', streamKey: 'k', platformBroadcastId: 'bc-1', watchUrl: null };

describeE2E('destination failures are explained in the API', () => {
  let h: Harness;
  let yt: StreamProvider;
  let fb: StreamProvider;
  let tw: StreamProvider;
  const token = randomBytes(24).toString('base64url'); // must never appear in a response

  beforeAll(async () => {
    h = await bootApp({ mediamtx: true });
    const all = h.app.get(STREAM_PROVIDERS) as StreamProvider[];
    yt = all.find((p) => p.identifier === Platform.YOUTUBE)!;
    fb = all.find((p) => p.identifier === Platform.FACEBOOK)!;
    tw = all.find((p) => p.identifier === Platform.TWITCH)!;
  });
  afterAll(() => h.close());
  afterEach(() => jest.restoreAllMocks());

  const googleBody = JSON.stringify({ error: { code: 403, message: 'The user is not enabled for live streaming.', errors: [{ reason: 'liveStreamingNotEnabled' }] } });
  const youtubeFails = () => jest.spyOn(yt, 'createBroadcast').mockRejectedValue(new Error(`YouTube API POST /liveBroadcasts failed (403): ${googleBody} Authorization: Bearer ${token}`));
  const facebookFails = () =>
    jest.spyOn(fb, 'createBroadcast').mockRejectedValue(new Error('Facebook API POST /1/live_videos failed (400): Error validating access token: Session has expired (OAuthException 190) -- reconnect this Facebook Page to fix this.'));
  const twitchWorks = () => jest.spyOn(tw, 'createBroadcast').mockResolvedValue(OK);

  async function setup() {
    const { client, accountId } = await h.signIn();
    await h.db.query(`UPDATE accounts SET plan_key = 'pro' WHERE id = $1`, [accountId]); // more than one destination per stream
    const conns = h.app.get(PlatformConnectionsService);
    const y = await conns.upsertYouTubeConnection(accountId, { channelId: `UC${rand()}`, channelTitle: 'My Channel' }, { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
    const f = await client.post('/platform-connections/twitch/manual', { label: 'Standin for Facebook', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: `key-${rand()}` });
    // The manual Twitch connection is switched to the facebook platform so the Facebook provider is the one asked.
    await h.db.query(`UPDATE platform_connections SET platform = 'facebook', label = 'My Page' WHERE id = $1`, [f.body.id]);
    const t = await client.post('/platform-connections/twitch/manual', { label: 'My Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: `key-${rand()}` });
    return { client, yt: y.id, fb: f.body.id as string, tw: t.body.id as string };
  }

  async function post(client: Client, ids: string[]) {
    return client.post('/streams', { title: 'fails', destinationConnectionIds: ids });
  }

  it('all destinations failing: 422, the same message, and one entry per destination saying why', async () => {
    const c = await setup();
    youtubeFails();
    facebookFails();
    const res = await post(c.client, [c.yt, c.fb]);

    expect(res.status).toBe(422);
    expect(res.body.message.message).toBe('Could not create a broadcast on any requested destination'); // what clients already read
    const list = res.body.message.destinations as any[];
    expect(list).toHaveLength(2);
    const byPlatform = Object.fromEntries(list.map((d) => [d.platform, d]));
    expect(byPlatform.youtube).toMatchObject({ connectionId: c.yt, label: 'My Channel', code: 'live_not_enabled' });
    expect(byPlatform.youtube.message).toContain('not enabled for live streaming');
    expect(byPlatform.facebook).toMatchObject({ connectionId: c.fb, label: 'My Page', code: 'token_expired' });
    expect(byPlatform.facebook.message).toContain('Session has expired');
    for (const d of list) expect(d.message.length).toBeLessThanOrEqual(200);

    // Nothing secret or raw leaks into the body, and the saved rows carry the same readable text.
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(token);
    expect(text).not.toContain('{\\"error\\"');
    const rows = await h.db.query(`SELECT d.status, d.error_message FROM live_stream_destinations d JOIN live_streams s ON s.id = d.live_stream_id WHERE d.platform_connection_id = ANY($1)`, [[c.yt, c.fb]]);
    expect(rows.rows.map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(rows.rows.map((r) => r.error_message).join(' ')).not.toContain(token);
  });

  it('some destinations failing: the stream starts and the response lists what did not work', async () => {
    const c = await setup();
    youtubeFails();
    twitchWorks();
    const res = await post(c.client, [c.yt, c.tw]);

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('live');
    expect(res.body.destinationFailures).toEqual([expect.objectContaining({ connectionId: c.yt, platform: 'youtube', label: 'My Channel', code: 'live_not_enabled' })]);
    expect(JSON.stringify(res.body)).not.toContain(token);
    expect(res.body.destinations.find((d: any) => d.platformConnectionId === c.yt).status).toBe('failed');
  });

  it('every destination working leaves destinationFailures out', async () => {
    const c = await setup();
    twitchWorks();
    const res = await post(c.client, [c.tw]);
    expect(res.status).toBe(201);
    expect(res.body.destinationFailures).toBeUndefined();
  });

  it('starting a scheduled stream whose destinations all fail gives the same explained 422', async () => {
    const c = await setup();
    const sched = await c.client.post('/streams/schedule', { title: 'later', scheduledAt: new Date(Date.now() + 3 * 3600_000).toISOString(), timezone: 'UTC', destinationConnectionIds: [c.fb] });
    expect(sched.status).toBe(201);
    facebookFails();
    const res = await c.client.post(`/streams/${sched.body.id}/start`);
    expect(res.status).toBe(422);
    expect(res.body.message.message).toMatch(/any requested destination/);
    expect(res.body.message.destinations).toEqual([expect.objectContaining({ connectionId: c.fb, platform: 'facebook', code: 'token_expired' })]);
  });
});
