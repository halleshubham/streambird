import { randomBytes } from 'crypto';
import { STREAM_PROVIDERS } from '../../src/providers/provider.tokens';
import { PlatformConnectionsService } from '../../src/platform-connections/platform-connections.service';
import { Platform } from '../../src/common/enums/platform.enum';
import type { StreamProvider } from '../../src/providers/stream-provider.interface';
import { describeE2E, bootApp, Client, Harness } from './harness';

const rand = () => randomBytes(4).toString('hex');

describeE2E('GET /streams/:id/comments', () => {
  let h: Harness;
  let yt: StreamProvider;
  let tw: StreamProvider;

  beforeAll(async () => {
    h = await bootApp({ mediamtx: true });
    const all = h.app.get(STREAM_PROVIDERS) as StreamProvider[];
    yt = all.find((p) => p.identifier === Platform.YOUTUBE)!;
    tw = all.find((p) => p.identifier === Platform.TWITCH)!;
  });
  afterAll(() => h.close());
  afterEach(() => jest.restoreAllMocks());

  async function liveYouTubeStream() {
    const { client, accountId } = await h.signIn();
    const conns = h.app.get(PlatformConnectionsService);
    const y = await conns.upsertYouTubeConnection(accountId, { channelId: `UC${rand()}`, channelTitle: 'Chat Channel' }, { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600_000 });
    jest.spyOn(yt, 'createBroadcast').mockResolvedValue({ ingestUrl: 'rtmp://live.example.com/app', streamKey: 'k', platformBroadcastId: 'vid-1', watchUrl: null });
    const created = await client.post('/streams', { title: 'chat', destinationConnectionIds: [y.id] });
    expect(created.status).toBe(201);
    return { client, id: created.body.id as string };
  }

  it('needs a login and only serves the owner account', async () => {
    const { id } = await liveYouTubeStream();
    const anon = await new Client(h.baseUrl).get(`/streams/${id}/comments`);
    expect([401, 403]).toContain(anon.status);
    const other = await h.signIn();
    expect((await other.client.get(`/streams/${id}/comments`)).status).toBe(404);
  });

  it('serves the YouTube chat of a live destination, only what is new after `since`', async () => {
    const { client, id } = await liveYouTubeStream();
    const spy = jest.spyOn(yt, 'getLiveComments' as never).mockResolvedValue({
      comments: [
        { id: 'a', author: 'Asha', text: 'first', at: '2026-01-01T00:00:00Z' },
        { id: 'b', author: 'Ravi', text: 'second', at: '2026-01-01T00:00:01Z' },
      ],
      cursor: { chatId: 'chat-1', pageToken: 'p1' },
      pollAfterMs: 5000,
    } as never);
    const first = await client.get(`/streams/${id}/comments`);
    expect(first.status).toBe(200);
    expect(first.body.state).toBe('ok');
    expect(first.body.comments.map((c: { text: string }) => c.text)).toEqual(['first', 'second']);
    expect(first.body.latest).toBe(2);
    expect(JSON.stringify(first.body)).not.toMatch(/accessToken|refreshToken|Bearer/);

    const next = await client.get(`/streams/${id}/comments?since=1`);
    expect(next.body.comments.map((c: { text: string }) => c.text)).toEqual(['second']);
    expect(spy).toHaveBeenCalledTimes(1); // served from memory inside the 15 s window
  });

  it('a stream with no YouTube destination says so instead of failing', async () => {
    const { client } = await h.signIn();
    const t = await client.post('/platform-connections/twitch/manual', { label: 'Just Twitch', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: `key-${rand()}` });
    jest.spyOn(tw, 'createBroadcast').mockResolvedValue({ ingestUrl: 'rtmp://live.example.com/app', streamKey: 'k', platformBroadcastId: 'tw-1', watchUrl: null });
    const created = await client.post('/streams', { title: 'twitch only', destinationConnectionIds: [t.body.id] });
    const r = await client.get(`/streams/${created.body.id}/comments`);
    expect(r.status).toBe(200);
    expect(r.body.state).toBe('unavailable');
    expect(r.body.comments).toEqual([]);
  });

  it('a malformed id is a 400', async () => {
    const { client } = await h.signIn();
    expect((await client.get('/streams/not-a-uuid/comments')).status).toBe(400);
  });
});
