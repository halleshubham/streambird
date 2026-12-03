import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import { StudioSession } from './entities/studio-session.entity';
import { StudioGuestInvite } from './entities/studio-guest-invite.entity';
import { StudioParticipant, ParticipantRole } from './entities/studio-participant.entity';
import { StudioHostToken } from './entities/studio-host-token.entity';
import { CreateInviteDto } from './dto/create-invite.dto';
import { LiveStream } from '../streams/entities/live-stream.entity';

const HOST_TOKEN_TTL_HOURS = 6;

@Injectable()
export class StudioSessionsService {
  constructor(
    @InjectRepository(StudioSession)
    private readonly sessions: Repository<StudioSession>,
    @InjectRepository(StudioGuestInvite)
    private readonly invites: Repository<StudioGuestInvite>,
    @InjectRepository(StudioParticipant)
    private readonly participants: Repository<StudioParticipant>,
    @InjectRepository(StudioHostToken)
    private readonly hostTokens: Repository<StudioHostToken>,
    private readonly config: ConfigService,
  ) {}

  /** Same simple sha256 approach as AuthService.hash() -- this guards invite access, not a security-critical credential store. */
  private hash(value: string): string {
    return crypto.createHash('sha256').update(value).digest('hex');
  }

  async createForStream(liveStream: LiveStream): Promise<StudioSession> {
    const session = this.sessions.create({
      liveStreamId: liveStream.id,
      layoutConfig: { layout: 'grid', overlays: [] },
    });
    return this.sessions.save(session);
  }

  async findByLiveStreamId(liveStreamId: string): Promise<StudioSession | null> {
    return this.sessions.findOne({ where: { liveStreamId } });
  }

  /** Whether the host's studio ever connected to this stream's session (a record-only stream nobody opened is abandoned). */
  async hostEverJoined(liveStreamId: string): Promise<boolean> {
    const session = await this.findByLiveStreamId(liveStreamId);
    if (!session) return false;
    return (await this.participants.count({ where: { studioSessionId: session.id, role: ParticipantRole.HOST } })) > 0;
  }

  /** Unscoped by account -- used by StudioSignalingGateway's host-disconnect
   * handling, which only ever has a sessionId (from the socket's own
   * connection state) and needs the LiveStream's accountId/status to decide
   * whether to end it, not to authorize anything against a caller-supplied
   * account. */
  async findByIdWithLiveStream(sessionId: string): Promise<StudioSession | null> {
    return this.sessions.findOne({ where: { id: sessionId }, relations: ['liveStream'] });
  }

  /** Account-scoped: verifies the session's LiveStream belongs to this account. */
  async findByIdOrThrow(sessionId: string, accountId: string): Promise<StudioSession> {
    const session = await this.sessions.findOne({
      where: { id: sessionId },
      relations: ['liveStream'],
    });
    if (!session || session.liveStream.accountId !== accountId) {
      throw new NotFoundException(`StudioSession ${sessionId} not found`);
    }
    return session;
  }

  /**
   * Invites no longer carry a TTL -- they stay valid for the entire
   * lifetime of the stream (expiresAt is always null now) and only stop
   * working once the host ends the stream, which revokes every invite on
   * the session (see StreamsService.end -> revokeInvitesForStream). An
   * optional password can be set; if so, a guest must supply it to join
   * (see joinAsGuest).
   */
  async createInvite(
    sessionId: string,
    accountId: string,
    dto: CreateInviteDto,
  ): Promise<{ id: string; token: string; joinUrl: string; expiresAt: Date | null }> {
    const session = await this.findByIdOrThrow(sessionId, accountId);

    const token = crypto.randomBytes(24).toString('base64url');

    const invite = this.invites.create({
      studioSessionId: session.id,
      token,
      label: dto.label ?? null,
      email: dto.email ? dto.email.trim().toLowerCase() : null,
      expiresAt: null,
      passwordHash: dto.password ? this.hash(dto.password) : null,
    });
    await this.invites.save(invite);

    const baseUrl = this.config.get<string>('publicBaseUrl');
    const joinUrl = `${baseUrl}/join/${token}`;

    return { id: invite.id, token, joinUrl, expiresAt: invite.expiresAt };
  }

  joinUrlFor(token: string): string {
    return `${this.config.get<string>('publicBaseUrl')}/join/${token}`;
  }

  /** Every non-revoked invite on the session, oldest first -- the owner's view of who was invited. */
  async listActiveInvites(sessionId: string, accountId: string): Promise<StudioGuestInvite[]> {
    await this.findByIdOrThrow(sessionId, accountId); // ownership check
    return this.invites.find({
      where: { studioSessionId: sessionId, revokedAt: IsNull() },
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Internal (not exposed by the controller, which would leak the password
   * hash): creates an invite addressed to one email and returns the row.
   * Takes either a plain password or an already-hashed one, so a guest
   * added later can share the stream's existing password.
   */
  async createEmailInvite(
    sessionId: string,
    accountId: string,
    opts: { email: string; password?: string; passwordHash?: string | null },
  ): Promise<StudioGuestInvite> {
    await this.findByIdOrThrow(sessionId, accountId); // ownership check
    const email = opts.email.trim().toLowerCase();
    return this.invites.save(
      this.invites.create({
        studioSessionId: sessionId,
        token: crypto.randomBytes(24).toString('base64url'),
        label: email,
        email,
        expiresAt: null,
        passwordHash: opts.passwordHash ?? (opts.password ? this.hash(opts.password) : null),
      }),
    );
  }

  /** Number of email-addressed, non-revoked invites per live stream -- for list views. */
  async countGuestsByStream(liveStreamIds: string[]): Promise<Map<string, number>> {
    if (liveStreamIds.length === 0) return new Map();
    const rows = await this.invites
      .createQueryBuilder('i')
      .innerJoin('i.studioSession', 's')
      .select('s.liveStreamId', 'liveStreamId')
      .addSelect('COUNT(*)', 'count')
      .where('s.liveStreamId IN (:...ids)', { ids: liveStreamIds })
      .andWhere('i.email IS NOT NULL')
      .andWhere('i.revokedAt IS NULL')
      .groupBy('s.liveStreamId')
      .getRawMany<{ liveStreamId: string; count: string }>();
    return new Map(rows.map((r) => [r.liveStreamId, Number(r.count)]));
  }

  async markInviteEmailed(inviteId: string): Promise<void> {
    await this.invites.update({ id: inviteId }, { emailedAt: new Date() });
  }

  async revokeInvite(sessionId: string, inviteId: string, accountId: string): Promise<void> {
    await this.findByIdOrThrow(sessionId, accountId); // ownership check
    const result = await this.invites.update(
      { id: inviteId, studioSessionId: sessionId },
      { revokedAt: new Date() },
    );
    if (result.affected === 0) {
      throw new NotFoundException(`Invite ${inviteId} not found on session ${sessionId}`);
    }
  }

  async listParticipants(sessionId: string, accountId: string): Promise<StudioParticipant[]> {
    await this.findByIdOrThrow(sessionId, accountId);
    return this.participants.find({ where: { studioSessionId: sessionId } });
  }

  async updateLayout(
    sessionId: string,
    accountId: string,
    layoutConfig: Record<string, unknown>,
  ): Promise<StudioSession> {
    const session = await this.findByIdOrThrow(sessionId, accountId);
    session.layoutConfig = layoutConfig;
    return this.sessions.save(session);
  }

  /**
   * Public (no API key) — used by the guest join page and the signaling
   * gateway to validate a token before a guest is let into the room. Never
   * consumes or otherwise mutates the invite -- an invite stays valid for
   * repeat/reconnect joins until the host revokes it (explicitly, or by
   * ending the stream). expiresAt is legacy/defensive: new invites are
   * always created with it null, but an old row that still has one set is
   * still honored.
   */
  async resolveInviteToken(token: string): Promise<StudioGuestInvite> {
    const invite = await this.invites.findOne({ where: { token } });
    if (!invite) {
      throw new NotFoundException('Invite not found');
    }
    if (invite.revokedAt) {
      throw new BadRequestException('This invite has been revoked');
    }
    if (invite.expiresAt && invite.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This invite has expired');
    }
    return invite;
  }

  /**
   * Lets the join page reject a wrong password on the form itself instead of letting the guest
   * into a room whose socket then refuses them. Same rule as joinAsGuest, which stays the
   * authority (a guest who skips this check is still refused there).
   */
  async checkInvitePassword(token: string, password?: string): Promise<void> {
    const invite = await this.resolveInviteToken(token);
    this.assertPassword(invite, password);
  }

  private assertPassword(invite: StudioGuestInvite, password?: string): void {
    if (invite.passwordHash && (!password || this.hash(password) !== invite.passwordHash)) {
      throw new BadRequestException('This invite requires the correct password to join');
    }
  }

  /**
   * Validates the token (and password, if the invite requires one) and
   * records the guest as a StudioParticipant. Unlike the old
   * consumeInviteAndJoin, this does NOT revoke the invite -- a guest whose
   * socket drops (network blip, tab refresh) can call this again with the
   * same link and rejoin. The invite only stops working once the host
   * revokes it or ends the stream (revokeInvitesForStream).
   */
  async joinAsGuest(
    token: string,
    displayName: string,
    password?: string,
  ): Promise<StudioParticipant> {
    const invite = await this.resolveInviteToken(token);

    this.assertPassword(invite, password);

    const participant = this.participants.create({
      studioSessionId: invite.studioSessionId,
      role: ParticipantRole.GUEST,
      displayName,
      joinedAt: new Date(),
    });
    return this.participants.save(participant);
  }

  async recordParticipantLeft(participantId: string): Promise<void> {
    await this.participants.update({ id: participantId }, { leftAt: new Date() });
  }

  async recordHostJoined(sessionId: string, displayName: string): Promise<StudioParticipant> {
    const participant = this.participants.create({
      studioSessionId: sessionId,
      role: ParticipantRole.HOST,
      displayName,
      joinedAt: new Date(),
    });
    return this.participants.save(participant);
  }

  /**
   * Mints a fresh host token for this session, revoking any prior
   * non-revoked one first — one active host token per session, same as
   * only the latest browser tab should be able to drive a live show.
   * Unlike a guest invite, this token is reusable until expiry/revocation
   * (the host's page may reconnect the socket repeatedly during a show),
   * so it must never be sent anywhere but this authenticated response.
   */
  async mintHostToken(
    sessionId: string,
    accountId: string,
  ): Promise<{ token: string; expiresAt: Date }> {
    const session = await this.findByIdOrThrow(sessionId, accountId);

    // Re-stamping an already-revoked row's revokedAt is harmless, so this
    // doesn't need an IS NULL filter to stay correct.
    await this.hostTokens.update({ studioSessionId: session.id }, { revokedAt: new Date() });

    const token = crypto.randomBytes(24).toString('base64url');
    const expiresAt = new Date(Date.now() + HOST_TOKEN_TTL_HOURS * 60 * 60_000);

    const hostToken = this.hostTokens.create({
      studioSessionId: session.id,
      token,
      expiresAt,
    });
    await this.hostTokens.save(hostToken);

    return { token, expiresAt };
  }

  /**
   * Used only by the signaling gateway to authenticate a host socket
   * connection — mirrors resolveInviteToken's checks but, unlike a guest
   * invite, is NOT consumed here: the host may reconnect many times
   * before the token expires or is revoked.
   */
  async resolveHostToken(token: string): Promise<StudioHostToken> {
    const hostToken = await this.hostTokens.findOne({ where: { token } });
    if (!hostToken) {
      throw new NotFoundException('Host token not found');
    }
    if (hostToken.revokedAt) {
      throw new BadRequestException('This host token has been revoked');
    }
    if (hostToken.expiresAt.getTime() < Date.now()) {
      throw new BadRequestException('This host token has expired');
    }
    return hostToken;
  }

  /** Called from StreamsService.end() so a token can't outlive its stream. */
  async revokeHostTokensForStream(liveStreamId: string): Promise<void> {
    const session = await this.findByLiveStreamId(liveStreamId);
    if (!session) return;
    await this.hostTokens.update({ studioSessionId: session.id }, { revokedAt: new Date() });
  }

  /**
   * Called from StreamsService.end() so guest invite links genuinely stop
   * working once the show ends -- invites no longer carry their own TTL
   * (see createInvite), so this is now the only thing that ends their
   * lifetime.
   */
  async revokeInvitesForStream(liveStreamId: string): Promise<void> {
    const session = await this.findByLiveStreamId(liveStreamId);
    if (!session) return;
    await this.invites.update({ studioSessionId: session.id }, { revokedAt: new Date() });
  }
}
