import { withPoweredBy } from './powered-by';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { LiveStream } from './entities/live-stream.entity';
import { LiveStreamDestination } from './entities/live-stream-destination.entity';
import { StreamThumbnail } from './entities/stream-thumbnail.entity';
import { PlatformConnection } from '../platform-connections/entities/platform-connection.entity';
import { CreateStreamDto } from './dto/create-stream.dto';
import { StreamStatus } from '../common/enums/stream-status.enum';
import { DestinationStatus } from '../common/enums/destination-status.enum';
import { STREAM_PROVIDERS } from '../providers/provider.tokens';
import { StreamProvider } from '../providers/stream-provider.interface';
import { RELAY_PROVIDER, RelayProvider, RelayLiveInput } from '../relay/relay-provider.interface';
import { MediaMtxService } from '../relay/mediamtx.service';
import { StudioSessionsService } from '../studio/studio-sessions.service';
import { AccountsService } from '../accounts/accounts.service';
import { withTimeout } from '../common/with-timeout';
import { BrandKitsService } from '../assets/brand-kits.service';
import type { ThumbnailImage } from './thumbnail.util';
import { describeDestinationError, toDestinationFailure, type DestinationFailure } from './destination-failure';

/** How long ending a stream waits on each outside call before giving up on it (see StreamsService.end). */
const PLATFORM_END_TIMEOUT_MS = 12_000;
const CLEANUP_TIMEOUT_MS = 8_000;
/** The brand kit thumbnail is sent while going live; give it this long at most. */
const KIT_THUMBNAIL_TIMEOUT_MS = 10_000;

@Injectable()
export class StreamsService {
  private readonly logger = new Logger(StreamsService.name);
  // Last successful platform status read per destination id -- see getStatus.
  private readonly platformReadCache = new Map<string, { at: number; status: string | null | undefined }>();

  constructor(
    @InjectRepository(LiveStream)
    private readonly liveStreams: Repository<LiveStream>,
    @InjectRepository(LiveStreamDestination)
    private readonly destinations: Repository<LiveStreamDestination>,
    @InjectRepository(PlatformConnection)
    private readonly platformConnections: Repository<PlatformConnection>,
    @InjectRepository(StreamThumbnail)
    private readonly thumbnails: Repository<StreamThumbnail>,
    @Inject(STREAM_PROVIDERS)
    private readonly providers: StreamProvider[],
    @Inject(RELAY_PROVIDER)
    private readonly relay: RelayProvider,
    private readonly mediaMtx: MediaMtxService,
    private readonly studioSessions: StudioSessionsService,
    private readonly accountsService: AccountsService,
    private readonly brandKits: BrandKitsService,
  ) {}

  /**
   * The description to send to the platforms: the host's own, plus the "Powered by StreamBird" line when the
   * account's plan shows the mark (Free). Never stored, so it follows the plan and never shows in the edit box.
   */
  async platformDescription(accountId: string, description: string | null | undefined): Promise<string | undefined> {
    const limits = await this.accountsService.getLimits(accountId);
    if (limits.watermark) return withPoweredBy(description);
    return description ?? undefined;
  }

  /** Public: StreamSchedulingService pre-creates/updates/deletes platform broadcasts through the same providers. */
  resolveProvider(connection: PlatformConnection): StreamProvider {
    const provider = this.providers.find((p) => p.identifier === connection.platform);
    if (!provider) {
      throw new UnprocessableEntityException(
        `No StreamProvider registered for platform '${connection.platform}'`,
      );
    }
    return provider;
  }

  /**
   * The title and description a new stream is stored with. An explicit one in the request wins (trimmed); a blank or
   * omitted one falls back to the brand kit's default (BrandKitsService.defaultTextFor / pickKitText: the first
   * destination, in request order, whose kit has one); the title then falls back to `opts.fallbackTitle` (a preset's name),
   * and if there is still none the request is refused: 400 "A title is required". Copied onto the stream, never linked.
   * `connections` must be in request order. Public: scheduling uses it too.
   */
  async resolveText(
    accountId: string,
    input: { title?: string | null; description?: string | null },
    connections: ReadonlyArray<Pick<PlatformConnection, 'brandKitId'>>,
    kitChoice?: string | null,
    opts: { fallbackTitle?: string } = {},
  ): Promise<{ title: string; description: string | null; titleKit: { id: string; name: string } | null; descriptionKit: { id: string; name: string } | null }> {
    const own = { title: input.title?.trim() || null, description: input.description?.trim() || null };
    const kit = own.title && own.description ? null : await this.brandKits.defaultTextFor(accountId, connections, kitChoice);
    const title = own.title ?? kit?.title ?? opts.fallbackTitle?.trim() ?? null;
    if (!title) throw new BadRequestException('A title is required.');
    return {
      title,
      description: own.description ?? kit?.description ?? null,
      titleKit: own.title ? null : kit?.titleKit ?? null,
      descriptionKit: own.description ? null : kit?.descriptionKit ?? null,
    };
  }

  async create(accountId: string, dto: CreateStreamDto, opts: { fallbackTitle?: string } = {}): Promise<LiveStream> {
    // Checked before anything else -- a blocked account shouldn't even
    // reach the point of creating a LiveStream row or touching a
    // provider's API. Never blocks a stream that's already running (see
    // AccountsService.assertCanStartStream's docstring).
    if (dto.recordOnly === true) return this.createRecordOnly(accountId, dto, opts);

    const destinationIds = dto.destinationConnectionIds ?? [];
    await this.accountsService.assertCanStartStream(accountId);
    await this.accountsService.assertDestinationCount(accountId, new Set(destinationIds).size);

    const connections = await this.platformConnections.find({
      where: { id: In(destinationIds), accountId },
    });

    if (connections.length !== destinationIds.length) {
      throw new UnprocessableEntityException(
        'One or more destinationConnectionIds do not belong to this account',
      );
    }

    // In request order: the first destination whose kit has a default title/description supplies it (resolveText).
    const ordered = destinationIds.map((id) => connections.find((c) => c.id === id)!);
    const text = await this.resolveText(accountId, dto, ordered, dto.thumbnailBrandKitId, opts);

    const stream = this.liveStreams.create({
      accountId,
      title: text.title,
      description: text.description,
      scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : null,
      visibility: dto.visibility ?? null,
      orientation: dto.orientation ?? 'landscape',
      status: StreamStatus.SCHEDULED,
    });
    await this.liveStreams.save(stream);

    // Every stream gets a studio session up front, independent of whether
    // destination fan-out below ultimately succeeds — the guest-join room
    // is a property of "this go-live attempt," not of any one destination.
    const studioSession = await this.studioSessions.createForStream(stream);
    stream.studioSessionId = studioSession.id;

    const started = await this.provision(stream, connections, {
      title: text.title,
      description: text.description ?? undefined,
      scheduledAt: dto.scheduledAt ? new Date(dto.scheduledAt) : undefined,
      visibility: dto.visibility,
    });
    // Go live now: a stream without a thumbnail of its own (the client uploads its own right after this call returns,
    // and lands later) gets its destination's brand kit thumbnail. Never blocks or fails going live.
    if (started.status === StreamStatus.LIVE && dto.thumbnailBrandKitId !== null) {
      const applied = await this.applyKitThumbnailsAfterCreate(started, connections, dto.thumbnailBrandKitId);
      Object.assign(started, applied);
    }
    Object.assign(started, {
      titleFromKit: !!text.titleKit,
      descriptionFromKit: !!text.descriptionKit,
      titleKit: text.titleKit,
      descriptionKit: text.descriptionKit,
    });
    return started;
  }

  /**
   * Record only: a stream with no destination, no relay input and no MediaMTX path. The studio composes and records on
   * the host's own computer; nothing leaves it. It goes LIVE at once (the same "studio open, press the big button"
   * state a go-live-now stream is in) so the end/usage/session-limit/host-gone logic is exactly the normal one, and
   * the hours are counted like any studio session. `whipUrl` stays null, which is also what keeps the stale-stream
   * reaper's picture checks and the glitch slate away from it (see StaleStreamReaperService for the abandoned case).
   */
  private async createRecordOnly(accountId: string, dto: CreateStreamDto, opts: { fallbackTitle?: string }): Promise<LiveStream> {
    if (dto.destinationConnectionIds !== undefined && !(Array.isArray(dto.destinationConnectionIds) && dto.destinationConnectionIds.length === 0)) {
      throw new UnprocessableEntityException('A record-only stream has no destinations: leave destinationConnectionIds out.');
    }
    await this.accountsService.assertCanStartStream(accountId);
    await this.accountsService.assertCanRecord(accountId);

    const text = await this.resolveText(accountId, dto, [], dto.thumbnailBrandKitId, opts);
    const stream = this.liveStreams.create({
      accountId,
      title: text.title,
      description: text.description,
      visibility: null,
      orientation: dto.orientation ?? 'landscape',
      status: StreamStatus.LIVE,
      startedAt: new Date(),
      recordOnly: true,
    });
    await this.liveStreams.save(stream);
    await this.studioSessions.createForStream(stream);

    const created = await this.findByIdOrThrow(stream.id, accountId);
    Object.assign(created, {
      titleFromKit: !!text.titleKit,
      descriptionFromKit: !!text.descriptionKit,
      titleKit: text.titleKit,
      descriptionKit: text.descriptionKit,
    });
    return created;
  }

  /**
   * The brand kit thumbnail for one destination: `override` (kit id; null = none) else the connection's kit, else the
   * account default kit. See BrandKitsService.thumbnailForConnection. Public: scheduling uses it too.
   */
  kitThumbnailFor(accountId: string, conn: PlatformConnection, override?: string | null) {
    return this.brandKits.thumbnailForConnection(accountId, conn.brandKitId ?? null, override);
  }

  /** Sends each destination's kit thumbnail to its broadcast; best effort, bounded in time, failures come back as warnings. */
  private async applyKitThumbnailsAfterCreate(
    stream: LiveStream,
    connections: PlatformConnection[],
    override: string | undefined,
  ): Promise<{ thumbnailKit?: { id: string; name: string } | null; thumbnailWarnings?: string[] }> {
    const warnings: string[] = [];
    let kit: { id: string; name: string } | null = null;
    try {
      if (await this.thumbnails.findOne({ where: { liveStreamId: stream.id }, select: ['liveStreamId'] })) return {}; // an explicit thumbnail always wins
      await withTimeout(
        Promise.all(
          stream.destinations
            .filter((d) => d.platformBroadcastId)
            .map(async (d) => {
              const conn = connections.find((c) => c.id === d.platformConnectionId);
              if (!conn) return;
              const provider = this.resolveProvider(conn);
              if (!provider.setBroadcastThumbnail) return;
              const found = await this.kitThumbnailFor(stream.accountId, conn, override);
              if (!found) return;
              kit = kit ?? { id: found.kitId, name: found.kitName };
              try {
                await provider.setBroadcastThumbnail(conn, d.platformBroadcastId!, found.image);
                this.logger.log(`Brand kit "${found.kitName}" thumbnail set on ${conn.platform} broadcast ${d.platformBroadcastId} (stream ${stream.id})`);
              } catch (err) {
                this.logger.warn(`Could not set the brand kit thumbnail for stream ${stream.id} on ${conn.platform}: ${(err as Error).message}`);
                warnings.push(`${conn.platform} (${conn.label}): couldn't set the brand kit thumbnail (${(err as Error).message}).`);
              }
            }),
        ),
        KIT_THUMBNAIL_TIMEOUT_MS,
        'Setting the brand kit thumbnail',
      );
    } catch (err) {
      this.logger.warn(`Brand kit thumbnail for stream ${stream.id} skipped: ${(err as Error).message}`);
      warnings.push(`The brand kit thumbnail could not be sent (${(err as Error).message}).`);
    }
    return { thumbnailKit: kit, ...(warnings.length ? { thumbnailWarnings: warnings } : {}) };
  }

  /**
   * Creates the platform broadcasts, registers the MediaMTX forward and
   * flips the stream LIVE -- the part of going live that talks to the
   * outside world. Shared by create() (go live now) and start() (a
   * previously scheduled stream whose time has come).
   */
  private async provision(
    stream: LiveStream,
    connections: PlatformConnection[],
    meta: { title: string; description?: string; scheduledAt?: Date; visibility?: 'public' | 'unlisted' | 'private' },
    /** Broadcasts already created on the platform (scheduled streams that pre-created them), keyed by connection id -- used as-is instead of creating a new one. */
    reuse?: Map<string, Awaited<ReturnType<StreamProvider['createBroadcast']>>>,
  ): Promise<LiveStream> {
    // Fan out createBroadcast() in parallel; a rejection here never blocks
    // the destinations that succeeded — that is the whole point of
    // Promise.allSettled over Promise.all for this step.
    const platformDescription = await this.platformDescription(stream.accountId, meta.description);
    const settled = await Promise.allSettled(
      connections.map(async (conn) => {
        const reused = reuse?.get(conn.id);
        if (reused) return { conn, result: reused };
        const provider = this.resolveProvider(conn);
        const result = await provider.createBroadcast(conn, {
          title: meta.title,
          description: platformDescription,
          scheduledAt: meta.scheduledAt,
          visibility: meta.visibility,
        });
        return { conn, result };
      }),
    );

    const succeeded: Array<{ conn: PlatformConnection; result: Awaited<ReturnType<StreamProvider['createBroadcast']>> }> = [];
    const destinationRows: LiveStreamDestination[] = [];
    const failures: DestinationFailure[] = [];

    settled.forEach((outcome, index) => {
      const conn = connections[index];
      if (outcome.status === 'fulfilled') {
        succeeded.push(outcome.value);
        destinationRows.push(
          this.destinations.create({
            liveStreamId: stream.id,
            platformConnectionId: conn.id,
            platformBroadcastId: outcome.value.result.platformBroadcastId,
            ingestUrl: outcome.value.result.ingestUrl,
            streamKey: outcome.value.result.streamKey,
            watchUrl: outcome.value.result.watchUrl,
            status: DestinationStatus.READY,
          }),
        );
      } else {
        const failure = toDestinationFailure(conn, outcome.reason);
        failures.push(failure);
        this.logger.warn(`Stream ${stream.id}: could not create a broadcast on ${conn.platform} (${conn.id}): ${failure.message}`);
        destinationRows.push(
          this.destinations.create({
            liveStreamId: stream.id,
            platformConnectionId: conn.id,
            status: DestinationStatus.FAILED,
            errorMessage: failure.message,
          }),
        );
      }
    });

    if (succeeded.length === 0) {
      await this.destinations.save(destinationRows);
      stream.status = StreamStatus.FAILED;
      await this.liveStreams.save(stream);
      // Same status and message as ever; `destinations` says which ones failed and why (the exception filter keeps the
      // whole object under the response's `message`).
      throw new UnprocessableEntityException({
        statusCode: 422,
        message: 'Could not create a broadcast on any requested destination',
        error: 'Unprocessable Entity',
        destinations: failures,
      });
    }

    // A RelayProvider is optional and only used for its own value-add
    // (hosted preview, recording) -- skip creating a live input at all
    // when it isn't actually configured, rather than let every call to an
    // unconfigured provider's API fail.
    let liveInput: RelayLiveInput | null = null;
    if (this.relay.isConfigured()) {
      liveInput = await this.relay.createLiveInput({ name: stream.id });
      stream.relayLiveInputId = liveInput.uid;
      stream.ingestUrl = liveInput.ingestUrl;
      stream.streamKey = liveInput.streamKey;
    }

    // The browser host studio always publishes WHIP through our own
    // MediaMTX instance, never straight to a platform or RelayProvider --
    // see MediaMtxService for why. MediaMTX forwards the same stream on as
    // RTMP directly to every ready destination's own ingest, plus the
    // configured RelayProvider's ingest too, if there is one.
    const forwardDests = destinationRows
      .filter((row) => row.status === DestinationStatus.READY)
      .map((row) => `${row.ingestUrl!.replace(/\/$/, '')}/${row.streamKey}`);

    if (liveInput) {
      forwardDests.push(`${liveInput.ingestUrl.replace(/\/$/, '')}/${liveInput.streamKey}`);
    }

    stream.whipUrl = await this.mediaMtx.registerForward(stream.id, forwardDests);

    for (const row of destinationRows) {
      if (row.status === DestinationStatus.READY) {
        row.status = DestinationStatus.LIVE;
      }
    }

    await this.destinations.save(destinationRows);

    stream.status = StreamStatus.LIVE;
    stream.startedAt = new Date();
    await this.liveStreams.save(stream);

    // Some destinations failed but at least one is live: the stream starts, and the response says what did not.
    const live = await this.findByIdOrThrow(stream.id, stream.accountId);
    if (failures.length > 0) Object.assign(live, { destinationFailures: failures });
    return live;
  }

  /**
   * Starts a scheduled stream: creates the broadcasts on every chosen
   * destination and flips it LIVE (billing starts here, not when it was
   * scheduled). If every destination fails, the stream goes back to
   * SCHEDULED with its destinations intact so the host can fix the
   * connection and try again.
   */
  async start(id: string, accountId: string): Promise<LiveStream> {
    const stream = await this.findByIdOrThrow(id, accountId);
    if (!stream.isScheduledEvent || stream.status !== StreamStatus.SCHEDULED) {
      throw new UnprocessableEntityException('Only a scheduled stream that has not started yet can be started.');
    }

    await this.accountsService.assertCanStartStream(accountId);
    await this.accountsService.assertDestinationCount(accountId, stream.destinations.length);

    const connectionIds = stream.destinations.map((d) => d.platformConnectionId);
    const connections = await this.platformConnections.find({ where: { id: In(connectionIds), accountId } });
    if (connections.length === 0) {
      throw new UnprocessableEntityException('None of this stream\'s destinations are connected any more.');
    }

    // Broadcasts the host pre-created on the platforms when scheduling are
    // reused -- but only if still alive (not deleted or completed on the
    // platform since); a dead one is silently created afresh instead.
    const reuse = await this.collectReusableBroadcasts(stream.destinations, connections);

    // Snapshot the rows so a failed start can put them back exactly as they were.
    const snapshot = stream.destinations.map((d) => ({
      liveStreamId: d.liveStreamId,
      platformConnectionId: d.platformConnectionId,
      platformBroadcastId: d.platformBroadcastId,
      ingestUrl: d.ingestUrl,
      streamKey: d.streamKey,
      watchUrl: d.watchUrl,
      status: d.status,
      errorMessage: d.errorMessage,
    }));

    // Placeholder rows would collide with the real ones (unique per
    // stream + connection), so clear them for the provisioning run. Then
    // re-read the stream WITHOUT its destinations relation: saving the
    // already-loaded entity after its placeholders are gone makes TypeORM
    // try to null out their foreign keys (a NOT NULL violation).
    await this.destinations.delete({ liveStreamId: stream.id });
    const fresh = await this.liveStreams.findOne({ where: { id: stream.id, accountId } });
    if (!fresh) throw new NotFoundException(`LiveStream ${id} not found`);

    try {
      const started = await this.provision(
        fresh,
        connections,
        {
          title: fresh.title,
          description: fresh.description ?? undefined,
          visibility: (fresh.visibility as 'public' | 'unlisted' | 'private' | null) ?? undefined,
        },
        reuse,
      );
      await this.applyThumbnailToFreshBroadcasts(started, connections, reuse);
      return started;
    } catch (err) {
      // provision() marked it FAILED and left FAILED destination rows --
      // undo that so a scheduled stream is never lost to one bad start.
      await this.destinations.delete({ liveStreamId: stream.id });
      await this.destinations.save(snapshot.map((row) => this.destinations.create(row)));
      fresh.status = StreamStatus.SCHEDULED;
      await this.liveStreams.save(fresh);
      throw err;
    }
  }

  /**
   * The host's thumbnail goes onto broadcasts created at start (the ones not
   * reused from scheduling, which already got it) on platforms where it
   * still means something once live (YouTube). Best-effort: a rejection
   * must never undo or fail a stream that is already live.
   */
  private async applyThumbnailToFreshBroadcasts(
    stream: LiveStream,
    connections: PlatformConnection[],
    reuse: Map<string, unknown>,
  ): Promise<void> {
    const row = await this.thumbnails.findOne({ where: { liveStreamId: stream.id } });
    const explicit: ThumbnailImage | null = row ? { contentType: row.contentType as 'image/jpeg' | 'image/png', data: row.data, width: row.width, height: row.height } : null;

    await Promise.all(
      stream.destinations
        .filter((d) => d.platformBroadcastId && !reuse.has(d.platformConnectionId))
        .map(async (d) => {
          const conn = connections.find((c) => c.id === d.platformConnectionId);
          if (!conn) return;
          const provider = this.resolveProvider(conn);
          if (!provider.thumbnailAppliesWhenLive || !provider.setBroadcastThumbnail) return;
          try {
            // The host's own thumbnail wins; without one, this destination's brand kit (else the default kit) supplies it.
            const image = explicit ?? (await this.kitThumbnailFor(stream.accountId, conn))?.image;
            if (!image) return;
            await provider.setBroadcastThumbnail(conn, d.platformBroadcastId!, image);
          } catch (err) {
            this.logger.warn(`Could not set the thumbnail for stream ${stream.id} on ${conn.platform}: ${(err as Error).message}`);
          }
        }),
    );
  }

  /**
   * For each destination that already has a platform broadcast (pre-created
   * while scheduling), checks the platform still considers it usable and
   * Anything dead, missing or erroring is
   * left out so start() creates a fresh broadcast for that destination.
   */
  private async collectReusableBroadcasts(
    rows: LiveStreamDestination[],
    connections: PlatformConnection[],
  ): Promise<Map<string, { ingestUrl: string; streamKey: string; platformBroadcastId: string; watchUrl: string | null }>> {
    const DEAD_STATUSES = new Set(['complete', 'revoked', 'LIVE_STOPPED', 'VOD']);
    const reuse = new Map<string, { ingestUrl: string; streamKey: string; platformBroadcastId: string; watchUrl: string | null }>();

    await Promise.all(
      rows.map(async (row) => {
        if (!row.platformBroadcastId || !row.ingestUrl || !row.streamKey) return;
        const conn = connections.find((c) => c.id === row.platformConnectionId);
        if (!conn) return;
        try {
          const provider = this.resolveProvider(conn);
          if (provider.getBroadcastStatus) {
            const status = await provider.getBroadcastStatus(conn, row.platformBroadcastId);
            if (!status || DEAD_STATUSES.has(status)) return; // gone/finished on the platform -- recreate
          }
          reuse.set(conn.id, {
            ingestUrl: row.ingestUrl,
            streamKey: row.streamKey,
            platformBroadcastId: row.platformBroadcastId,
            watchUrl: row.watchUrl,
          });
        } catch {
          // Can't confirm it's usable -- fall back to a fresh broadcast.
        }
      }),
    );
    return reuse;
  }

  async findByIdOrThrow(id: string, accountId: string): Promise<LiveStream> {
    const stream = await this.liveStreams.findOne({
      where: { id, accountId },
      relations: ['destinations'],
    });
    if (!stream) {
      throw new NotFoundException(`LiveStream ${id} not found`);
    }

    // studioSessionId isn't a persisted column on this table (see the entity
    // comment) — look it up by liveStreamId every time so it survives a
    // reload, not just the one create() response that happened to set it
    // on this in-memory instance.
    const studioSession = await this.studioSessions.findByLiveStreamId(stream.id);
    stream.studioSessionId = studioSession?.id;

    return stream;
  }

  async findAllForAccount(
    accountId: string,
    limit: number,
    offset: number,
    upcomingOnly = false,
  ): Promise<{ items: LiveStream[]; total: number }> {
    // "Upcoming" = deliberately scheduled, not yet started, soonest first.
    const [items, total] = await this.liveStreams.findAndCount({
      where: upcomingOnly
        ? { accountId, isScheduledEvent: true, status: StreamStatus.SCHEDULED }
        : { accountId },
      relations: ['destinations', 'destinations.platformConnection'],
      order: upcomingOnly ? { scheduledAt: 'ASC' } : { createdAt: 'DESC' },
      take: limit,
      skip: offset,
    });
    return { items, total };
  }

  private rememberPlatformRead(destinationId: string, status: string | null | undefined): void {
    const now = Date.now();
    this.platformReadCache.set(destinationId, { at: now, status });
    if (this.platformReadCache.size > 500) {
      // Entries for finished streams are never read again; drop the stale ones.
      for (const [key, entry] of this.platformReadCache) {
        if (now - entry.at > 10 * 60_000) this.platformReadCache.delete(key);
      }
    }
  }

  /** Used by StreamSchedulingService: scheduled streams are held to the same destination cap as live ones. */
  assertDestinationCount(accountId: string, count: number): Promise<void> {
    return this.accountsService.assertDestinationCount(accountId, count);
  }

  async getStatus(id: string, accountId: string) {
    const stream = await this.findByIdOrThrow(id, accountId);

    // Best-effort viewer-count + real-platform-status refresh: a failed read
    // never flips stored status, it just leaves the last known values. The
    // platform status (platformStatus below) is fetched fresh every call,
    // not persisted -- it's the ground truth for "is this destination
    // actually receiving data and airing," which our own `status` column
    // (LIVE as soon as forwarding is configured, regardless of whether the
    // platform has seen a single byte yet) deliberately does not track.
    const platformStatuses = new Map<string, string | null>();
    await Promise.allSettled(
      stream.destinations
        .filter((d) => d.status === DestinationStatus.LIVE)
        .map(async (d) => {
          const conn = await this.platformConnections.findOneOrFail({
            where: { id: d.platformConnectionId },
          });
          const provider = this.resolveProvider(conn);
          if (!d.platformBroadcastId) return;

          // Metered platforms (YouTube) are read at most once per
          // statusMinIntervalMs per destination, however many pages poll;
          // in between, the last read is served as-is (and the stored
          // viewerCount is left untouched).
          const minInterval = provider.statusMinIntervalMs ?? 0;
          const cached = this.platformReadCache.get(d.id);
          if (minInterval > 0 && cached && Date.now() - cached.at < minInterval) {
            if (cached.status !== undefined) platformStatuses.set(d.id, cached.status);
            return;
          }

          if (provider.getViewerCount) {
            const count = await provider.getViewerCount(conn, d.platformBroadcastId);
            d.viewerCount = count;
            await this.destinations.save(d);
          }
          let status: string | null | undefined;
          if (provider.getBroadcastStatus) {
            status = await provider.getBroadcastStatus(conn, d.platformBroadcastId);
            platformStatuses.set(d.id, status);
          }
          if (minInterval > 0) this.rememberPlatformRead(d.id, status);
        }),
    );

    // Whether the optional RelayProvider's own live input is connected --
    // platform destinations are delivered by MediaMTX directly now (see
    // create()), so this is just the RelayProvider's own preview/recording
    // health, not a per-destination status.
    let relayInputStatus: 'idle' | 'connected' | null = null;
    if (stream.relayLiveInputId) {
      try {
        relayInputStatus = (await this.relay.getLiveInputStatus(stream.relayLiveInputId)).status;
      } catch {
        // Best-effort -- a RelayProvider API hiccup here shouldn't break
        // the whole status response, it just omits this extra detail.
      }
    }

    return {
      status: stream.status,
      relayInputStatus,
      destinations: stream.destinations.map((d) => ({
        id: d.id,
        platformConnectionId: d.platformConnectionId,
        status: d.status,
        // Real platform-reported lifecycle status (e.g. YouTube's created/
        // ready/testing/live/complete) when the provider supports reading
        // it, so "StreamBird says LIVE" and "YouTube says testing/no data
        // yet" are both visible instead of only the former.
        platformStatus: platformStatuses.get(d.id) ?? null,
        viewerCount: d.viewerCount,
        watchUrl: d.watchUrl,
        errorMessage: d.errorMessage,
      })),
    };
  }

  async retryDestination(streamId: string, destinationId: string, accountId: string) {
    const stream = await this.findByIdOrThrow(streamId, accountId);
    const destination = stream.destinations.find((d) => d.id === destinationId);
    if (!destination) {
      throw new NotFoundException(`Destination ${destinationId} not found on stream ${streamId}`);
    }

    const conn = await this.platformConnections.findOneOrFail({
      where: { id: destination.platformConnectionId },
    });
    const provider = this.resolveProvider(conn);

    try {
      const result = await provider.createBroadcast(conn, {
        title: stream.title,
        description: await this.platformDescription(stream.accountId, stream.description),
        scheduledAt: stream.scheduledAt ?? undefined,
        visibility: (stream.visibility as 'public' | 'unlisted' | 'private' | null) ?? undefined,
      });
      destination.platformBroadcastId = result.platformBroadcastId;
      destination.ingestUrl = result.ingestUrl;
      destination.streamKey = result.streamKey;
      destination.watchUrl = result.watchUrl;
      destination.errorMessage = null;
      destination.retryCount += 1;
      destination.status = DestinationStatus.LIVE;

      // MediaMTX's forward list is a full replace, not an append -- so a
      // retry recomputes every currently-live destination's ingest (this
      // one included, with its freshly minted key) plus the RelayProvider's
      // ingest if one is configured, same as create().
      const forwardDests = stream.destinations
        .filter((d) => d.ingestUrl && d.streamKey && d.status !== DestinationStatus.FAILED)
        .map((d) => `${d.ingestUrl!.replace(/\/$/, '')}/${d.streamKey}`);

      if (stream.relayLiveInputId && stream.ingestUrl && stream.streamKey) {
        forwardDests.push(`${stream.ingestUrl.replace(/\/$/, '')}/${stream.streamKey}`);
      }

      await this.mediaMtx.updateForward(stream.id, forwardDests);
    } catch (err) {
      destination.status = DestinationStatus.FAILED;
      destination.errorMessage = this.describeError(err);
      destination.retryCount += 1;
    }

    await this.destinations.save(destination);
    return destination;
  }

  /**
   * `opts.reason` (an automatic end: no video arrived, the picture froze) is shown on the ended destinations so the
   * host can see why; `opts.usageUntil` bills hours only up to that moment (a stream that never sent a picture bills none).
   */
  async end(id: string, accountId: string, opts: { reason?: string; usageUntil?: Date } = {}): Promise<LiveStream> {
    const stream = await this.findByIdOrThrow(id, accountId);

    // Ending is idempotent: a repeat call (the Android app's stale-stream card plus its own End, a retry after a
    // timeout, two tabs) must not record the usage hours a second time or move endedAt.
    if (stream.status === StreamStatus.ENDED) return stream;

    // Ending must always finish. Each outside call (the platform, the relay, MediaMTX) has no timeout of its own, so
    // one that hangs used to hang the whole end -- worst for a superadmin's "Force end" of a stuck stream. Every step
    // is now bounded and best-effort: whatever cannot be reached is logged and the stream still ends here.
    await Promise.all(
      stream.destinations
        .filter((d) => d.status === DestinationStatus.LIVE)
        .map(async (d) => {
          try {
            if (d.platformBroadcastId) {
              const conn = await this.platformConnections.findOneOrFail({ where: { id: d.platformConnectionId } });
              const provider = this.resolveProvider(conn);
              await withTimeout(provider.endBroadcast(conn, d.platformBroadcastId), PLATFORM_END_TIMEOUT_MS, `Ending the ${conn.platform} broadcast`);
            }
          } catch (err) {
            this.logger.warn(`Stream ${id}: could not confirm the end on destination ${d.id}: ${this.describeError(err)}`);
            d.errorMessage = `Could not confirm the end on the platform: ${this.describeError(err)}`;
          }
          d.status = DestinationStatus.ENDED;
          if (opts.reason && !d.errorMessage) d.errorMessage = opts.reason;
          await this.destinations.save(d);
        }),
    );

    if (stream.relayLiveInputId) {
      await withTimeout(this.relay.deleteLiveInput(stream.relayLiveInputId), CLEANUP_TIMEOUT_MS, 'Removing the relay input').catch((err) =>
        this.logger.warn(`Stream ${id}: relay cleanup failed: ${this.describeError(err)}`),
      );
    }
    if (stream.whipUrl) {
      await withTimeout(this.mediaMtx.removeForward(stream.id), CLEANUP_TIMEOUT_MS, 'Removing the MediaMTX path').catch((err) =>
        this.logger.warn(`Stream ${id}: MediaMTX cleanup failed: ${this.describeError(err)}`),
      );
    }

    // A host token can't outlive the stream it authenticates studio access
    // for -- otherwise a leaked token from an ended show would still work.
    await this.studioSessions.revokeHostTokensForStream(stream.id);

    // Guest invites no longer carry their own TTL (they're valid for the
    // whole stream) -- this is now the only thing that ends their lifetime.
    await this.studioSessions.revokeInvitesForStream(stream.id);

    stream.status = StreamStatus.ENDED;
    stream.endedAt = new Date();
    await this.liveStreams.save(stream);

    // Usage is recorded by actual wall-clock duration, only for a stream
    // that really went live (startedAt is only ever set once create()
    // reaches StreamStatus.LIVE) -- a stream that failed before going live
    // never accrues usage. Best-effort: a failure here shouldn't block the
    // stream from ending.
    if (stream.startedAt) {
      const billedUntil = opts.usageUntil && opts.usageUntil.getTime() < stream.endedAt.getTime() ? opts.usageUntil : stream.endedAt;
      const hours = Math.max(0, (billedUntil.getTime() - stream.startedAt.getTime()) / 3_600_000);
      if (hours > 0) await this.accountsService.recordStreamUsage(accountId, hours).catch(() => {});
    }

    return this.findByIdOrThrow(id, accountId);
  }

  /** Safe, short text for a thrown value (no tokens, stream keys or raw platform bodies); see destination-failure.ts. */
  private describeError(err: unknown): string {
    return describeDestinationError(err).message;
  }
}
