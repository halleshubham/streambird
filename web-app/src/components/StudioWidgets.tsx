import { useEffect, useRef, useState } from 'react';
import { MessageSquare, Check, Copy, Download, ExternalLink, Eye, Gauge, Mail, MessageCircle, NotebookPen, QrCode } from 'lucide-react';
import { noteStats, loadNotes, saveNotes, NOTES_MAX_CHARS } from '../studio/notes';
import { qualityBadgeLabel, liveTimerText } from '../studio/stageBadges';
import { QR_CORNERS, QR_SIZES, qrMatrix } from '../studio/qrOverlay';
import type { QrSettings } from '../studio/qrOverlay';
import { guestCapacityNote, inviteShareLinks } from '../studio/inviteShare';
import { PlatformBadge } from './PlatformBadge';
import type { Platform } from '../types/api';
import { getLiveComments } from '../api/streams';
import type { LiveCommentItem } from '../api/streams';

/**
 * Small badges over the studio picture (host chrome, never drawn on the canvas): the live timer and viewer count while live,
 * and the picture size being sent. Positioned over the canvas by `.studio-stage`.
 */
export function StageBadges({
  isLive,
  liveSince,
  viewers,
  sent,
  canvas,
  limited,
  recordOnly = false,
}: {
  /** Record only: the badge says REC and there are no viewers. */
  recordOnly?: boolean;
  isLive: boolean;
  liveSince: number | null;
  viewers: number | null;
  sent: { width: number; height: number } | null;
  canvas: { width: number; height: number };
  limited: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isLive) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [isLive]);
  const label = qualityBadgeLabel(isLive ? sent : null, canvas);
  return (
    <div className="studio-stage-badges">
      {isLive && (
        <div className="stage-badge stage-badge--live" role="status" aria-live="off" data-testid={recordOnly ? 'rec-badge' : 'live-badge'}>
          <span className="stage-badge-dot" aria-hidden="true" />
          <span className="stage-badge-word">{recordOnly ? 'REC' : 'LIVE'}</span>
          <span data-testid="live-timer">{liveSince ? liveTimerText(liveSince, now) : '00:00'}</span>
          {viewers !== null && (
            <span className="stage-badge-viewers" data-testid="live-viewers" title={`${viewers} watching`} aria-label={`${viewers} ${viewers === 1 ? 'viewer' : 'viewers'}`}>
              <Eye size={13} aria-hidden="true" /> {viewers}
            </span>
          )}
        </div>
      )}
      <div
        className={`stage-badge stage-badge--quality${limited ? ' stage-badge--limited' : ''}`}
        data-testid="resolution-badge"
        title={isLive ? 'The picture size being sent right now' : 'The picture size of this stream'}
      >
        <Gauge size={12} aria-hidden="true" /> {label}
      </div>
    </div>
  );
}

/** Private notes for this stream: stay in this browser, are never sent and never drawn on the broadcast. */
export function NotesPanel({ streamId }: { streamId: string }) {
  const [text, setText] = useState(() => loadNotes(streamId));
  const stats = noteStats(text);
  return (
    <div className="panel studio-notes" data-testid="studio-notes">
      <label className="studio-section-label" htmlFor="studioNotes">
        <NotebookPen size={14} /> Notes
      </label>
      <textarea
        id="studioNotes"
        rows={12}
        maxLength={NOTES_MAX_CHARS}
        placeholder="Talking points, questions, links. Only you see this."
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          saveNotes(streamId, e.target.value);
        }}
      />
      <p className="field-hint studio-notes-meta">
        <span data-testid="notes-count">
          {stats.words} {stats.words === 1 ? 'word' : 'words'} · {stats.chars} {stats.chars === 1 ? 'character' : 'characters'}
        </span>
      </p>
      <p className="field-hint">Private to you: saved on this computer, never shown to guests or viewers, and never drawn on the picture.</p>
    </div>
  );
}

/** QR code widget: on demand over the picture, drawn in the browser. */
export function QrPanel({
  qr,
  shown,
  defaultUrl,
  onChange,
  onShown,
}: {
  qr: QrSettings;
  shown: boolean;
  defaultUrl: string;
  onChange: (patch: Partial<QrSettings>) => void;
  onShown: (on: boolean) => void;
}) {
  const target = qr.text.trim() || defaultUrl;
  const valid = qrMatrix(target) !== null;
  return (
    <div className="panel studio-qr" data-testid="studio-qr">
      <label className="studio-section-label" htmlFor="qrText">
        <QrCode size={14} /> QR code
      </label>
      <input
        id="qrText"
        type="text"
        inputMode="url"
        maxLength={500}
        placeholder={defaultUrl || 'https://… (the link viewers should open)'}
        value={qr.text}
        onChange={(e) => onChange({ text: e.target.value })}
      />
      <p className="field-hint">{qr.text.trim() ? 'The code opens this address.' : defaultUrl ? 'Empty = your stream’s watch link.' : 'Type the link the code should open.'}</p>

      <label id="qrCornerLabel">Corner</label>
      <div className="segmented" role="group" aria-labelledby="qrCornerLabel">
        {QR_CORNERS.map((c) => (
          <button key={c.id} type="button" className={qr.corner === c.id ? 'active' : ''} aria-pressed={qr.corner === c.id} onClick={() => onChange({ corner: c.id })}>
            {c.label}
          </button>
        ))}
      </div>
      <label id="qrSizeLabel">Size</label>
      <div className="segmented" role="group" aria-labelledby="qrSizeLabel">
        {QR_SIZES.map((s) => (
          <button key={s.id} type="button" className={qr.size === s.id ? 'active' : ''} aria-pressed={qr.size === s.id} onClick={() => onChange({ size: s.id })}>
            {s.label}
          </button>
        ))}
      </div>

      <div className="studio-toolbar" style={{ marginTop: 12 }}>
        <button
          type="button"
          className={`icon-btn${shown ? ' icon-btn--accent' : ''}`}
          aria-pressed={shown}
          disabled={!valid && !shown}
          onClick={() => onShown(!shown)}
          data-testid="qr-toggle"
        >
          <QrCode size={14} /> {shown ? 'Hide QR code' : 'Show QR code'}
        </button>
      </div>
      {!valid && <p className="field-hint">Add a link above to show a code.</p>}
      <p className="field-hint">Shown on the picture only while you want it, above everything except the Powered by mark.</p>
    </div>
  );
}

/** Share row for the invite popover: Email, WhatsApp and Copy, plus the plan's guest capacity (display only). */
export function InviteShare({
  invite,
  title,
  maxGuests,
}: {
  invite: { url: string; passwordProtected: boolean } | null;
  title: string;
  maxGuests: number | null;
}) {
  const [copied, setCopied] = useState(false);
  const note = guestCapacityNote(maxGuests);
  const links = invite ? inviteShareLinks(invite.url, title, invite.passwordProtected) : null;
  async function copy() {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard blocked: the link is shown above
    }
  }
  return (
    <div className="studio-invite-share" data-testid="invite-share">
      {invite && links && (
        <>
          <p className="studio-popover-note studio-invite-url" data-testid="invite-url">
            {invite.url}
          </p>
          <div className="studio-invite-share-row">
            <a className="icon-btn icon-btn--small" href={links.email} data-testid="invite-share-email">
              <Mail size={14} /> Email
            </a>
            <a className="icon-btn icon-btn--small" href={links.whatsapp} target="_blank" rel="noopener noreferrer" data-testid="invite-share-whatsapp">
              <MessageCircle size={14} /> WhatsApp
            </a>
            <button type="button" className="icon-btn icon-btn--small" onClick={() => void copy()} data-testid="invite-share-copy">
              {copied ? <Check size={14} /> : <Copy size={14} />} {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
          {invite.passwordProtected && <p className="studio-popover-note">The password is not in the message. Send it separately.</p>}
        </>
      )}
      {note && (
        <p className="studio-popover-note" data-testid="invite-capacity">
          {note}
        </p>
      )}
    </div>
  );
}

export interface EndedDestination {
  id: string;
  platform: Platform;
  label: string;
  watchUrl: string;
}

/** The persistent end screen: nothing redirects, the host leaves when ready. */
export function EndScreen({
  destinations,
  recording,
  recordOnly = false,
}: {
  /** Record only: nothing was published, so the screen is about the recording. */
  recordOnly?: boolean;
  destinations: EndedDestination[];
  recording: { fileName: string; savedToDisk: boolean; blob: Blob | null } | null;
}) {
  function download() {
    if (!recording?.blob) return;
    const url = URL.createObjectURL(recording.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = recording.fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return (
    <div className="studio-ended" role="status" data-testid="stream-ended">
      <div className="studio-ended-card">
        <h2>{recordOnly ? 'Your recording session has ended' : 'This stream has ended'}</h2>
        <p>
          {recordOnly
            ? recording
              ? 'Nothing was published. Your recording is below.'
              : 'Nothing was published, and no recording was made this time.'
            : 'Your broadcast has stopped on every destination.'}
        </p>
        {destinations.length > 0 && (
          <ul className="studio-ended-links" aria-label="Watch the recording on your destinations" data-testid="ended-watch-links">
            {destinations.map((d) => (
              <li key={d.id}>
                <PlatformBadge platform={d.platform} />
                <a href={d.watchUrl} target="_blank" rel="noopener noreferrer" aria-label={`Watch on ${d.label}`}>
                  {d.label} <ExternalLink size={13} aria-hidden="true" />
                </a>
              </li>
            ))}
          </ul>
        )}
        {recording &&
          (recording.blob ? (
            <button type="button" className="ui-btn ui-btn--secondary studio-ended-download" onClick={download} data-testid="ended-download">
              <Download size={16} aria-hidden="true" /> Download recording
            </button>
          ) : (
            <p className="studio-ended-saved" data-testid="ended-recording-saved">
              Your recording was saved on this computer as {recording.fileName}.
            </p>
          ))}
        <a className="ui-btn ui-btn--primary" href="/dashboard">
          Return to Home
        </a>
      </div>
    </div>
  );
}

const COMMENTS_KEEP = 200;

/**
 * Live YouTube chat beside the picture. Read through our own server (which reads YouTube at most every 15 s, however many
 * tabs ask), polled only while this panel is open. "Show on stream" puts one message on the picture as a lower third.
 */
export function CommentsPanel({
  streamId,
  isLive,
  active,
  canShow,
  onShow,
}: {
  streamId: string;
  isLive: boolean;
  active: boolean;
  canShow: boolean;
  onShow: (author: string, text: string) => void;
}) {
  const [items, setItems] = useState<LiveCommentItem[]>([]);
  const [note, setNote] = useState<string | null>(null);
  const [shownId, setShownId] = useState<string | null>(null);
  const since = useRef(0);

  useEffect(() => {
    if (!isLive || !active) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      let wait = 15_000;
      if (document.visibilityState === 'hidden') {
        timer = setTimeout(tick, wait); // nobody is looking: do not spend YouTube quota
        return;
      }
      try {
        const r = await getLiveComments(streamId, since.current);
        if (stop) return;
        wait = Math.max(5_000, r.pollAfterMs);
        setNote(r.state === 'ok' ? null : r.message);
        if (r.latest < since.current) {
          // The server restarted and forgot its numbering: start the list over (the next read returns the backlog again).
          since.current = 0;
          setItems([]);
          timer = setTimeout(tick, 1_000);
          return;
        }
        if (r.comments.length > 0) {
          since.current = r.comments[r.comments.length - 1].seq;
          setItems((cur) => [...cur, ...r.comments].slice(-COMMENTS_KEEP));
        }
      } catch {
        if (!stop) setNote('Could not load comments. Trying again shortly.');
      }
      if (!stop) timer = setTimeout(tick, wait);
    };
    void tick();
    return () => {
      stop = true;
      if (timer) clearTimeout(timer);
    };
  }, [streamId, isLive, active]);

  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [items.length]);

  return (
    <div className="panel studio-comments" data-testid="studio-comments">
      <p className="studio-section-label">
        <MessageSquare size={14} /> Comments
      </p>
      {!isLive && <p className="field-hint">Comments from your YouTube viewers appear here once you are live.</p>}
      {isLive && note && (
        <p className="field-hint" data-testid="comments-note" role="status">
          {note}
        </p>
      )}
      {isLive && !note && items.length === 0 && <p className="field-hint">No comments yet. They appear here within about 15 seconds of being posted.</p>}
      {items.length > 0 && (
        <ul className="studio-comments-list" ref={listRef} aria-label="Live comments">
          {items.map((c) => (
            <li key={`${c.source}-${c.id}`} className={shownId === c.id ? 'is-shown' : undefined} data-testid="comment-item">
              <div className="studio-comment-head">
                <PlatformBadge platform={c.platform as Platform} />
                <strong>{c.author}</strong>
              </div>
              <p>{c.text}</p>
              <button
                type="button"
                className="ha-btn ha-btn-ghost studio-comment-show"
                disabled={!canShow}
                title={canShow ? undefined : 'Banners are not available on this plan or layout'}
                aria-label={`Show ${c.author}'s comment on the stream`}
                onClick={() => {
                  onShow(c.author, c.text);
                  setShownId(c.id);
                }}
              >
                Show on stream
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="field-hint">YouTube comments only, read-only. Showing one uses the Banners lower third and replaces its text.</p>
    </div>
  );
}
