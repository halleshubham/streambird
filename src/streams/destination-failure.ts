/**
 * Turns whatever a platform provider threw while creating a broadcast into text that is safe to store on a
 * destination row and show to the host (and to support): short, readable, and free of tokens, stream keys, ingest
 * URLs and raw Google/Meta response bodies. Also derives a coarse machine code when that is cheap and reliable.
 */

export type DestinationFailureCode = 'token_expired' | 'not_connected' | 'live_not_enabled' | 'quota' | 'permission' | 'unknown';

/** One destination that could not be set up, as returned to clients (error body `message.destinations`, `destinationFailures`). */
export interface DestinationFailure {
  connectionId: string;
  platform: string;
  /** The channel / Page name the host gave or the platform reported. */
  label: string;
  message: string;
  code: DestinationFailureCode;
}

export const MAX_FAILURE_MESSAGE_LENGTH = 200;

/** Removes anything credential-shaped from free text. Order matters: most specific first. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(?:rtmps?|srt|rtsp|https?):\/\/[^\s"')]*/gi, '[url removed]') // ingest URLs carry the stream key
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [removed]')
    .replace(/\b(access_token|refresh_token|id_token|client_secret|api[_-]?key|stream[_-]?key|streamName|authorization)(["']?\s*[:=]\s*)(["']?)[^\s"',&)}]+/gi, '$1$2$3[removed]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[removed]') // Google access token
    .replace(/\b1\/\/[A-Za-z0-9._-]{20,}/g, '[removed]') // Google refresh token
    .replace(/\bEA[A-Za-z0-9]{30,}/g, '[removed]') // Meta access token
    .replace(/\blive_\d+_[A-Za-z0-9]+/g, '[removed]') // Twitch stream key
    .replace(/[A-Za-z0-9_-]{32,}/g, '[removed]'); // any other long opaque string
}

function cut(text: string, max = MAX_FAILURE_MESSAGE_LENGTH): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
}

interface GoogleError {
  error?: { code?: number; message?: string; status?: string; errors?: Array<{ reason?: string; message?: string }> } | string;
  error_description?: string;
}

function classify(raw: string, reason?: string): DestinationFailureCode {
  const r = (reason ?? '').toLowerCase();
  if (r === 'livestreamingnotenabled' || /live ?streaming (is )?not enabled|not enabled for live ?streaming/i.test(raw)) return 'live_not_enabled';
  if (/quota|ratelimit|dailylimit|usagelimit/.test(r) || /quota|rate limit|too many (calls|requests)/i.test(raw)) return 'quota';
  if (r === 'autherror' || /invalid_grant|invalid_token|invalid credentials|unauthenticated|token (has been )?(expired|revoked)|error validating access token|OAuthException 190|reconnect|\(401\)/i.test(raw)) return 'token_expired';
  if (/not connected|no longer connected|disconnected|connection .*not found/i.test(raw)) return 'not_connected';
  if (/insufficientpermissions|insufficient permission|forbidden|accessnotconfigured|scope|permission|OAuthException (10|200)\b|\(403\)/i.test(`${r} ${raw}`)) return 'permission';
  return 'unknown';
}

/** The failure text and code for one thrown value. Never throws. */
export function describeDestinationError(err: unknown): { message: string; code: DestinationFailureCode } {
  const raw = err instanceof Error ? err.message : String(err);
  let text = raw;
  let reason: string | undefined;

  // YouTube provider: "YouTube API POST /path failed (403): {json body}". Keep Google's own sentence and reason, drop the body.
  const brace = raw.indexOf('{');
  if (brace > 0) {
    const head = raw.slice(0, brace).replace(/[:\s]+$/, '');
    const body = raw.slice(brace);
    let parsed: GoogleError | null = null;
    try {
      parsed = JSON.parse(body) as GoogleError;
    } catch {
      parsed = null; // truncated or followed by other text: the regexes below still find the sentence and the reason
    }
    const gErr = parsed && typeof parsed.error === 'object' ? parsed.error : undefined;
    const sentence = gErr ? (gErr.message ?? gErr.errors?.[0]?.message) : (parsed?.error_description ?? /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(body)?.[1]);
    reason = gErr ? (gErr.errors?.[0]?.reason ?? gErr.status) : /"reason"\s*:\s*"([^"]+)"/.exec(body)?.[1];
    const status = /\((\d{3})\)/.exec(head)?.[1];
    const platform = /^(\w+) API/.exec(head)?.[1];
    // No readable sentence (or an unparseable body): the head says which call failed and the HTTP status, which is enough.
    text = sentence
      ? `${platform ? `${platform} refused the request` : 'The platform refused the request'}${status ? ` (${status}${reason ? ` ${reason}` : ''})` : ''}: ${sentence}`
      : head;
  }

  return { message: cut(redactSecrets(text)) || 'Unknown error', code: classify(raw, reason) };
}

/** One client-facing failure entry for a connection and the value its provider threw. */
export function toDestinationFailure(conn: { id: string; platform: string; label: string }, err: unknown): DestinationFailure {
  const { message, code } = describeDestinationError(err);
  return { connectionId: conn.id, platform: conn.platform, label: redactSecrets(conn.label ?? ''), message, code };
}
