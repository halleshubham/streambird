import { STREAM_PROVIDERS } from '../../src/providers/provider.tokens';
import { MediaMtxService } from '../../src/relay/mediamtx.service';
import { StaleStreamReaperService } from '../../src/streams/stale-stream-reaper.service';
import { describeE2E, bootApp, Harness } from './harness';

const MIN = 60_000;

/**
 * Record only (a studio session with no platform destination), the third option next to Go live and Schedule.
 * Additive on POST /streams: `recordOnly: true`, plan-gated on canRecord; the Android app's create is unchanged.
 */
describeE2E('record only streams', () => {
  let h: Harness;
  let registered: string[];

  beforeAll(async () => {
    h = await bootApp({ mediamtx: true });
    registered = [];
    const mtx = h.app.get(MediaMtxService);
    const register = mtx.registerForward.bind(mtx);
    jest.spyOn(mtx, 'registerForward').mockImplementation(async (id, dests) => {
      registered.push(id);
      return register(id, dests);
    });
    jest.spyOn(mtx, 'listPathStats').mockImplementation(async () => new Map());
  });
  afterAll(() => h.close());

  async function pro() {
    const s = await h.signIn();
    await h.db.query(`UPDATE accounts SET plan_key = 'pro', plan_expires_at = now() + interval '30 days' WHERE id = $1`, [s.accountId]);
    return s;
  }
  const usage = async (accountId: string) => Number((await h.db.query(`SELECT stream_hour_usage_current_period AS u FROM accounts WHERE id = $1`, [accountId])).rows[0].u);
  const rowCount = async (accountId: string) => Number((await h.db.query(`SELECT count(*)::int AS n FROM live_streams WHERE account_id = $1`, [accountId])).rows[0].n);

  it('a Free account is refused with a clear 403 and nothing is created', async () => {
    const { client, accountId } = await h.signIn();
    const r = await client.post('/streams', { title: 'free rec', recordOnly: true });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.body)).toMatch(/Record only needs a plan with recording/);
    expect(await rowCount(accountId)).toBe(0);
  });

  it('a Pro account gets a LIVE stream with no destinations, no publish URL and no MediaMTX path; the studio session works; it ends cleanly and bills the hours', async () => {
    const { client, accountId } = await pro();
    const r = await client.post('/streams', { title: 'Rehearsal', recordOnly: true, orientation: 'portrait' });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ title: 'Rehearsal', status: 'live', recordOnly: true, destinations: [], whipUrl: null, ingestUrl: null, streamKey: null, orientation: 'portrait' });
    expect(r.body.studioSessionId).toBeTruthy();
    expect(registered).not.toContain(r.body.id);
    const id = r.body.id as string;

    // The studio's own reads: the stream, its status (no destinations) and a host token for the socket.
    const got = await client.get(`/streams/${id}`);
    expect(got.body).toMatchObject({ recordOnly: true, destinations: [], status: 'live' });
    expect((await client.get(`/streams/${id}/status`)).body).toMatchObject({ status: 'live', destinations: [] });
    expect((await client.post(`/studio-sessions/${r.body.studioSessionId}/host-token`, {})).status).toBeLessThan(300);

    // The list (what an older Android build reads): the usual shape, empty destinationsSummary, plus the flag.
    const list = await client.get('/streams');
    const row = (list.body.items ?? list.body).find((s: any) => s.id === id);
    expect(row).toMatchObject({ id, title: 'Rehearsal', status: 'live', destinationsSummary: [], recordOnly: true });

    await h.db.query(`UPDATE live_streams SET started_at = now() - interval '2 hours' WHERE id = $1`, [id]);
    const ended = await client.post(`/streams/${id}/end`, {});
    expect(ended.status).toBeLessThan(300);
    expect(ended.body).toMatchObject({ status: 'ended', recordOnly: true, destinations: [] });
    expect(await usage(accountId)).toBeGreaterThan(1.9);
    const again = await client.post(`/streams/${id}/end`, {});
    expect(again.body.endedAt).toBe(ended.body.endedAt); // idempotent like every stream
  });

  it('a Day Pass that includes recording lets a Free account record', async () => {
    const { client, accountId } = await h.signIn();
    expect((await client.post('/streams', { title: 'no pass', recordOnly: true })).status).toBe(403);
    const before = (await h.db.query(`SELECT can_record FROM plans WHERE key = 'day_pass'`)).rows[0].can_record;
    try {
      await h.db.query(`UPDATE plans SET can_record = true WHERE key = 'day_pass'`);
      await h.db.query(`UPDATE accounts SET day_pass_plan_key = 'day_pass', day_pass_expires_at = now() + interval '1 day' WHERE id = $1`, [accountId]);
      expect((await client.post('/streams', { title: 'with pass', recordOnly: true })).status).toBe(201);
    } finally {
      await h.db.query(`UPDATE plans SET can_record = $1 WHERE key = 'day_pass'`, [before]);
    }
  });

  it('refuses destinations and bad input, and still honours the hours limit', async () => {
    const { client, accountId } = await pro();
    const conn = await client.post('/platform-connections/twitch/manual', { label: 'T', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'key-t' });
    expect((await client.post('/streams', { title: 'x', recordOnly: true, destinationConnectionIds: [conn.body.id] })).status).toBe(422);
    expect((await client.post('/streams', { title: 'x', recordOnly: 'yes' })).status).toBe(400);
    expect((await client.post('/streams', { title: 'x', recordOnly: true, destinationConnectionIds: 'nope' })).status).toBe(422);
    expect(await rowCount(accountId)).toBe(0);
    // An empty list is fine for record-only (the web form sends none).
    expect((await client.post('/streams', { title: 'empty list', recordOnly: true, destinationConnectionIds: [] })).status).toBe(201);
    // Out of hours: refused like any go live.
    await h.db.query(`UPDATE accounts SET included_hours_override = 1, stream_hour_usage_current_period = '50' WHERE id = $1`, [accountId]);
    expect((await client.post('/streams', { title: 'no hours', recordOnly: true })).status).toBe(403);
  });

  it('the old create (what the Android app sends) is unchanged: destinations are still required, recordOnly false by default', async () => {
    const { client } = await h.signIn();
    const missing = await client.post('/streams', { title: 'old' });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toMatch(/destinationConnectionIds/);
    expect((await client.post('/streams', { title: 'old', destinationConnectionIds: [] })).status).toBe(400);
    expect((await client.post('/streams', { title: 'old', recordOnly: false })).status).toBe(400);

    const conn = await client.post('/platform-connections/twitch/manual', { label: 'T', ingestServerUrl: 'rtmp://live.example.com/app', streamKey: 'key-t' });
    const twitch: any = (h.app.get(STREAM_PROVIDERS) as any[]).find((p) => p.identifier === 'twitch');
    twitch.createBroadcast = async () => ({ ingestUrl: 'rtmp://live.example.com/app', streamKey: 'k', platformBroadcastId: 'bc-old', watchUrl: null });
    const ok = await client.post('/streams', { title: 'old style', destinationConnectionIds: [conn.body.id], recordOnly: false });
    expect(ok.status).toBe(201);
    expect(ok.body).toMatchObject({ status: 'live', recordOnly: false });
    expect(ok.body.whipUrl).toBeTruthy();
    expect(ok.body.destinations).toHaveLength(1);
  });

  it('a record-only stream nobody opened is ended after 30 minutes and bills nothing; one whose studio connected is left to the studio gateway', async () => {
    const { client, accountId } = await pro();
    const reaper = h.app.get(StaleStreamReaperService);
    const abandoned = (await client.post('/streams', { title: 'abandoned', recordOnly: true })).body;
    const opened = (await client.post('/streams', { title: 'opened', recordOnly: true })).body;
    // The host row is never deleted (leaving only stamps left_at), so a host who recorded and then left or reconnected is not "never opened".
    await h.db.query(`INSERT INTO studio_participants (studio_session_id, role, display_name, joined_at, left_at) VALUES ($1, 'host', 'Host', now() - interval '3 hours', now() - interval '2 hours')`, [opened.studioSessionId]);
    const t0 = Date.now();

    await reaper.tick(t0 + 29 * MIN);
    expect((await client.get(`/streams/${abandoned.id}`)).body.status).toBe('live');
    await reaper.tick(t0 + 31 * MIN);
    expect((await client.get(`/streams/${abandoned.id}`)).body.status).toBe('ended');
    expect((await client.get(`/streams/${opened.id}`)).body.status).toBe('live');
    expect(await usage(accountId)).toBe(0);
  });
});
