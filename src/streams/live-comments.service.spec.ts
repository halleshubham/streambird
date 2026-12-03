import { LiveCommentsService, COMMENTS_DAILY_READS, COMMENTS_DAILY_READS_PER_STREAM, COMMENTS_IDLE_MS, COMMENTS_MIN_INTERVAL_MS } from './live-comments.service';
import { DestinationStatus } from '../common/enums/destination-status.enum';
import { Platform } from '../common/enums/platform.enum';

function build(opts: { pages: any[]; withProvider?: boolean }) {
  const pages = [...opts.pages];
  const getLiveComments = jest.fn(async () => {
    const next = pages.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  const provider = opts.withProvider === false ? {} : { getLiveComments };
  const stream = {
    id: 's1',
    destinations: [{ id: 'd1', status: DestinationStatus.LIVE, platformBroadcastId: 'b1', platformConnectionId: 'c1' }],
  };
  const streams = { findByIdOrThrow: jest.fn(async () => stream), resolveProvider: jest.fn(() => provider) } as any;
  const connections = { findOne: jest.fn(async () => ({ id: 'c1', platform: Platform.YOUTUBE, label: 'My channel' })) } as any;
  return { svc: new LiveCommentsService(streams, connections), getLiveComments, stream };
}

const page = (ids: string[], pollAfterMs = 5000) => ({
  comments: ids.map((id) => ({ id, author: `a${id}`, text: `t${id}`, at: '2026-01-01T00:00:00Z' })),
  cursor: { chatId: 'chat', pageToken: `after-${ids.join('')}` },
  pollAfterMs,
});

describe('LiveCommentsService', () => {
  beforeEach(() => jest.useFakeTimers().setSystemTime(new Date('2026-03-01T10:00:00Z')));
  afterEach(() => jest.useRealTimers());

  it('numbers comments per stream, serves only those after `since`, and never repeats an id', async () => {
    const { svc, getLiveComments } = build({ pages: [page(['1', '2']), page(['2', '3'])] });
    const first = await svc.get('s1', 'acc', 0);
    expect(first.state).toBe('ok');
    expect(first.comments.map((c) => [c.seq, c.text])).toEqual([[1, 't1'], [2, 't2']]);
    expect(first.comments[0]).toMatchObject({ platform: 'youtube', source: 'My channel' });

    // Too soon: no second read, same data served from memory.
    const again = await svc.get('s1', 'acc', 1);
    expect(getLiveComments).toHaveBeenCalledTimes(1);
    expect(again.comments.map((c) => c.seq)).toEqual([2]);

    jest.advanceTimersByTime(COMMENTS_MIN_INTERVAL_MS + 1);
    const later = await svc.get('s1', 'acc', 2);
    expect(getLiveComments).toHaveBeenCalledTimes(2);
    expect(later.comments.map((c) => [c.seq, c.text])).toEqual([[3, 't3']]); // '2' was a duplicate
    expect(later.latest).toBe(3);
  });

  it('strips control characters and caps the length', async () => {
    const long = 'x'.repeat(900);
    const { svc } = build({ pages: [{ comments: [{ id: '1', author: 'A\u0007sha', text: `hi\u0000${long}`, at: 'x' }], cursor: {}, pollAfterMs: 1000 }] });
    const r = await svc.get('s1', 'acc', 0);
    expect(r.comments[0].author).toBe('Asha');
    expect(r.comments[0].text.startsWith('hi')).toBe(true);
    expect(r.comments[0].text.length).toBe(500);
  });

  it('reports a read failure without throwing and backs off for a minute', async () => {
    const { svc, getLiveComments } = build({ pages: [new Error('YouTube API GET failed (403): quota'), page(['1'])] });
    const r = await svc.get('s1', 'acc', 0);
    expect(r.state).toBe('unavailable');
    expect(r.message).toMatch(/Could not read YouTube chat/);
    jest.advanceTimersByTime(30_000);
    await svc.get('s1', 'acc', 0);
    expect(getLiveComments).toHaveBeenCalledTimes(1); // still backing off
    jest.advanceTimersByTime(31_000);
    const ok = await svc.get('s1', 'acc', 0);
    expect(ok.state).toBe('ok');
  });

  it('tells the host when chat is off on the broadcast', async () => {
    const { svc } = build({ pages: [new Error('This broadcast has no live chat (chat may be turned off)')] });
    expect((await svc.get('s1', 'acc', 0)).message).toMatch(/chat turned off/);
  });

  it('one stream cannot use more than its share of the day, so the others keep their comments', async () => {
    const { svc, getLiveComments } = build({ pages: [] });
    getLiveComments.mockImplementation(async () => page([]));
    for (let i = 0; i < COMMENTS_DAILY_READS_PER_STREAM; i++) {
      jest.advanceTimersByTime(COMMENTS_MIN_INTERVAL_MS + 1);
      await svc.get('s1', 'acc', 0);
    }
    expect(getLiveComments).toHaveBeenCalledTimes(COMMENTS_DAILY_READS_PER_STREAM);
    jest.advanceTimersByTime(COMMENTS_MIN_INTERVAL_MS + 1);
    const over = await svc.get('s1', 'acc', 0);
    expect(over.state).toBe('paused');
    expect(getLiveComments).toHaveBeenCalledTimes(COMMENTS_DAILY_READS_PER_STREAM);
    expect(COMMENTS_DAILY_READS_PER_STREAM).toBeLessThan(COMMENTS_DAILY_READS);
  });

  it('the project-wide budget stops every stream, and a new UTC day resets both', async () => {
    const { svc, getLiveComments } = build({ pages: [] });
    getLiveComments.mockImplementation(async () => page([]));
    (svc as any).budget = { day: '2026-03-01', used: COMMENTS_DAILY_READS };
    expect((await svc.get('s1', 'acc', 0)).state).toBe('paused');
    expect(getLiveComments).not.toHaveBeenCalled();
    jest.setSystemTime(new Date('2026-03-02T00:00:01Z'));
    expect((await svc.get('s1', 'acc', 0)).state).toBe('ok');
    expect(getLiveComments).toHaveBeenCalledTimes(1);
  });

  it('forgets a feed (and its viewer messages) nobody has asked about for a while', async () => {
    const { svc } = build({ pages: [page(['1'])] });
    await svc.get('s1', 'acc', 0);
    expect((svc as any).feeds.size).toBe(1);
    svc.sweep(Date.now() + COMMENTS_IDLE_MS + 1);
    expect((svc as any).feeds.size).toBe(0);
    expect((svc as any).seq.size).toBe(0);
  });

  it('removes invisible format characters and never leaves a blank author', async () => {
    const { svc } = build({ pages: [{ comments: [{ id: '1', author: '\u202e\u200b', text: 'a\u202eb\u200bc', at: 'x' }], cursor: {}, pollAfterMs: 1000 }] });
    const r = await svc.get('s1', 'acc', 0);
    expect(r.comments[0].text).toBe('abc');
    expect(r.comments[0].author).toBe('Viewer');
  });

  it('explains when no destination can have comments', async () => {
    const { svc } = build({ pages: [], withProvider: false });
    const r = await svc.get('s1', 'acc', 0);
    expect(r.state).toBe('unavailable');
    expect(r.comments).toEqual([]);
  });
});
