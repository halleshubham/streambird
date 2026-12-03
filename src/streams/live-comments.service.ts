import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DestinationStatus } from '../common/enums/destination-status.enum';
import { PlatformConnection } from '../platform-connections/entities/platform-connection.entity';
import type { LiveComment, LiveCommentsCursor } from '../providers/stream-provider.interface';
import { StreamsService } from './streams.service';

/** Most recent messages kept per destination (a studio shows the latest few dozen). */
export const COMMENTS_BUFFER = 300;
/** Never read a chat more often than this, however many tabs ask (YouTube: ~5 quota units per read). */
export const COMMENTS_MIN_INTERVAL_MS = 15_000;
/** Chat reads allowed per UTC day for the whole project: 5 units each = ~3,000 of YouTube's 10,000 daily units. */
export const COMMENTS_DAILY_READS = 600;
/** One stream may use at most this many of those reads per UTC day, so a single long show cannot starve everyone else. */
export const COMMENTS_DAILY_READS_PER_STREAM = 300;
/** A feed nobody has asked about for this long is forgotten (its messages leave memory). */
export const COMMENTS_IDLE_MS = 10 * 60_000;
const MAX_TEXT = 500;
const MAX_AUTHOR = 60;

export type CommentsState = 'ok' | 'unavailable' | 'paused';

export interface StudioComment extends LiveComment {
  /** Increasing number per stream; the studio asks for `since=<last seq>`. */
  seq: number;
  platform: string;
  /** Which destination (connection label) it came from. */
  source: string;
}

interface Feed {
  cursor: LiveCommentsCursor;
  nextReadAt: number;
  seen: Set<string>;
  buffer: StudioComment[];
  error: string | null;
  inflight: Promise<void> | null;
  lastAskedAt: number;
  streamId: string;
}

function clean(s: string, max: number): string {
  // Control characters and invisible format characters (bidi overrides, zero-width) can spoof text on air.
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u0008\u000b-\u001f\u007f\p{Cf}]/gu, '').slice(0, max);
}

/**
 * Live chat of the stream's YouTube destinations, read on demand: a destination is only read while a studio asks for
 * comments, at most once per COMMENTS_MIN_INTERVAL_MS, and the whole project stays under a daily read budget so chat
 * can never use up the quota that going live depends on. State is in memory (single backend process).
 */
@Injectable()
export class LiveCommentsService implements OnModuleDestroy {
  private readonly feeds = new Map<string, Feed>();
  private seq = new Map<string, number>(); // per stream
  private budget = { day: '', used: 0 };
  private perStream = { day: '', used: new Map<string, number>() };
  private readonly sweeper = setInterval(() => this.sweep(Date.now()), 60_000).unref();

  constructor(
    private readonly streams: StreamsService,
    @InjectRepository(PlatformConnection) private readonly connections: Repository<PlatformConnection>,
  ) {}

  onModuleDestroy() {
    clearInterval(this.sweeper);
  }

  /** Drops feeds (and their viewer messages) that no studio has asked about for a while. */
  sweep(now: number) {
    for (const [id, f] of this.feeds) if (now - f.lastAskedAt > COMMENTS_IDLE_MS) this.feeds.delete(id);
    const active = new Set([...this.feeds.values()].map((f) => f.streamId));
    for (const streamId of this.seq.keys()) if (!active.has(streamId)) this.seq.delete(streamId);
  }

  private takeBudget(streamId: string, now: number): boolean {
    const day = new Date(now).toISOString().slice(0, 10);
    if (this.budget.day !== day) this.budget = { day, used: 0 };
    if (this.perStream.day !== day) this.perStream = { day, used: new Map() };
    const mine = this.perStream.used.get(streamId) ?? 0;
    if (this.budget.used >= COMMENTS_DAILY_READS || mine >= COMMENTS_DAILY_READS_PER_STREAM) return false;
    this.budget.used += 1;
    this.perStream.used.set(streamId, mine + 1);
    return true;
  }

  async get(streamId: string, accountId: string, since: number) {
    const stream = await this.streams.findByIdOrThrow(streamId, accountId);
    const now = Date.now();
    const live = stream.destinations.filter((d) => d.status === DestinationStatus.LIVE && d.platformBroadcastId);
    let state: CommentsState = 'unavailable';
    let message: string | null = 'Comments are shown for YouTube destinations. This stream has none that is live.';
    const reads: Promise<void>[] = [];
    const used: Array<{ id: string; label: string }> = [];

    for (const d of live) {
      const conn = await this.connections.findOne({ where: { id: d.platformConnectionId } });
      if (!conn) continue;
      const provider = this.streams.resolveProvider(conn);
      if (!provider.getLiveComments) continue;
      used.push({ id: d.id, label: conn.label });
      let feed = this.feeds.get(d.id);
      if (!feed) {
        feed = { cursor: {}, nextReadAt: 0, seen: new Set(), buffer: [], error: null, inflight: null, lastAskedAt: now, streamId };
        this.feeds.set(d.id, feed);
      }
      const f = feed;
      f.lastAskedAt = now;
      if (!f.inflight && now >= f.nextReadAt) {
        if (!this.takeBudget(streamId, now)) {
          f.error = 'paused';
        } else {
          f.nextReadAt = now + COMMENTS_MIN_INTERVAL_MS;
          f.inflight = (async () => {
            try {
              const page = await provider.getLiveComments!(conn, d.platformBroadcastId!, f.cursor);
              f.cursor = page.cursor;
              f.nextReadAt = Date.now() + Math.max(COMMENTS_MIN_INTERVAL_MS, page.pollAfterMs);
              f.error = null;
              for (const c of page.comments) {
                if (f.seen.has(c.id)) continue;
                f.seen.add(c.id);
                const next = (this.seq.get(streamId) ?? 0) + 1;
                this.seq.set(streamId, next);
                f.buffer.push({
                  ...c,
                  text: clean(c.text, MAX_TEXT),
                  author: clean(c.author, MAX_AUTHOR).trim() || 'Viewer',
                  seq: next,
                  platform: conn.platform,
                  source: conn.label,
                });
              }
              if (f.buffer.length > COMMENTS_BUFFER) f.buffer.splice(0, f.buffer.length - COMMENTS_BUFFER);
              if (f.seen.size > COMMENTS_BUFFER * 4) f.seen = new Set(f.buffer.map((b) => b.id));
            } catch (e) {
              // Back off a minute; the message is shown as-is to the host but never contains tokens (callApi errors carry the API body only).
              f.nextReadAt = Date.now() + 60_000;
              f.error = /no live chat/i.test(String((e as Error).message)) ? 'no_chat' : 'failed';
            } finally {
              f.inflight = null;
            }
          })();
          reads.push(f.inflight);
        }
      } else if (f.inflight) {
        reads.push(f.inflight);
      }
    }
    await Promise.allSettled(reads);

    const comments: StudioComment[] = [];
    const errors: string[] = [];
    for (const u of used) {
      const f = this.feeds.get(u.id)!;
      for (const c of f.buffer) if (c.seq > since) comments.push(c);
      if (f.error) errors.push(f.error);
    }
    comments.sort((a, b) => a.seq - b.seq);
    if (used.length > 0) {
      if (errors.length === used.length) {
        state = errors[0] === 'paused' ? 'paused' : 'unavailable';
        message =
          errors[0] === 'paused'
            ? 'Comments are paused for now to protect the YouTube quota. They come back tomorrow.'
            : errors[0] === 'no_chat'
              ? 'This broadcast has chat turned off on YouTube.'
              : 'Could not read YouTube chat right now. Trying again shortly.';
      } else {
        state = 'ok';
        message = null;
      }
    }
    // Forget feeds of destinations that are no longer live.
    const liveIds = new Set(live.map((d) => d.id));
    for (const d of stream.destinations) if (!liveIds.has(d.id)) this.feeds.delete(d.id);
    if (stream.destinations.every((d) => !liveIds.has(d.id))) this.seq.delete(streamId);
    return { state, message, comments, latest: this.seq.get(streamId) ?? 0, pollAfterMs: COMMENTS_MIN_INTERVAL_MS };
  }
}
