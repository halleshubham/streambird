import { randomBytes } from 'crypto';
import { describeDestinationError, redactSecrets, toDestinationFailure, MAX_FAILURE_MESSAGE_LENGTH } from './destination-failure';

// Credential-looking values are generated, never written as literals (GitGuardian).
const opaque = () => randomBytes(24).toString('base64url');

describe('describeDestinationError', () => {
  it('keeps Google\'s sentence and reason but drops the raw response body', () => {
    const body = JSON.stringify({
      error: { code: 403, message: 'The user is not enabled for live streaming.', errors: [{ reason: 'liveStreamingNotEnabled', domain: 'youtube.liveBroadcast', extendedHelp: 'https://www.youtube.com/verify' }] },
    });
    const out = describeDestinationError(new Error(`YouTube API POST /liveBroadcasts?part=snippet failed (403): ${body}`));
    expect(out.code).toBe('live_not_enabled');
    expect(out.message).toBe('YouTube refused the request (403 liveStreamingNotEnabled): The user is not enabled for live streaming.');
    expect(out.message).not.toContain('{');
    expect(out.message).not.toContain('extendedHelp');
  });

  it('still finds the sentence when the body is truncated or followed by other text', () => {
    const out = describeDestinationError(new Error('YouTube API POST /x failed (403): {"error":{"message":"Channel suspended","errors":[{"reason":"forbidden"}'));
    expect(out.message).toBe('YouTube refused the request (403 forbidden): Channel suspended');
    expect(out.code).toBe('permission');
  });

  it('maps quota, expired-token and permission failures', () => {
    const q = JSON.stringify({ error: { code: 403, message: 'The request cannot be completed because you have exceeded your quota.', errors: [{ reason: 'quotaExceeded' }] } });
    expect(describeDestinationError(new Error(`YouTube API POST /x failed (403): ${q}`)).code).toBe('quota');
    const t = JSON.stringify({ error: { code: 401, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } });
    expect(describeDestinationError(new Error(`YouTube API POST /x failed (401): ${t}`)).code).toBe('token_expired');
    expect(describeDestinationError(new Error('invalid_grant')).code).toBe('token_expired');
    const p = JSON.stringify({ error: { code: 403, message: 'Insufficient Permission', errors: [{ reason: 'insufficientPermissions' }] } });
    expect(describeDestinationError(new Error(`YouTube API POST /x failed (403): ${p}`)).code).toBe('permission');
  });

  it('keeps a Facebook message readable and flags the reconnect case', () => {
    const msg = 'Facebook API POST /123/live_videos failed (400): Error validating access token: Session has expired (OAuthException 190 -- fbtrace_id=Abc123) -- reconnect this Facebook Page to fix this.';
    const out = describeDestinationError(new Error(msg));
    expect(out.code).toBe('token_expired');
    expect(out.message).toContain('Session has expired');
    expect(describeDestinationError(new Error('Facebook API POST /1/live_videos failed (400): (#200) Requires pages_manage_posts permission (OAuthException 200)')).code).toBe('permission');
  });

  it('falls back to unknown, accepts non-Errors and trims to the limit', () => {
    expect(describeDestinationError(new Error('boom')).code).toBe('unknown');
    expect(describeDestinationError('plain string').message).toBe('plain string');
    expect(describeDestinationError(undefined).message).toBe('undefined');
    const long = describeDestinationError(new Error('x '.repeat(500))).message;
    expect(long.length).toBeLessThanOrEqual(MAX_FAILURE_MESSAGE_LENGTH);
    expect(long.endsWith('…')).toBe(true);
  });

  it('never lets tokens, stream keys, ingest URLs or secrets through', () => {
    const access = opaque();
    const refresh = opaque();
    const key = opaque();
    const secret = opaque();
    const inputs = [
      `Request failed with Authorization: Bearer ${access}`,
      `refresh failed: refresh_token=${refresh}&client_secret=${secret}`,
      `Bad ingest rtmps://a.rtmp.youtube.com/live2/${key}`,
      `YouTube API POST /x failed (400): {"error":{"message":"bad stream key ${key}"},"access_token":"${access}"}`,
      `Twitch said no for live_123456789_${key.replace(/[^A-Za-z0-9]/g, '')}`,
      `Facebook EA${'B'.repeat(40)} rejected`,
      `{"streamName":"${key}","ingestionAddress":"rtmp://x/live2"}`,
      `token ya29.${access} and 1//${refresh}`,
    ];
    for (const input of inputs) {
      const { message } = describeDestinationError(new Error(input));
      for (const s of [access, refresh, key, secret, 'ya29.', 'rtmps://', 'rtmp://', 'B'.repeat(40)]) {
        expect(message).not.toContain(s);
      }
    }
  });
});

describe('redactSecrets / toDestinationFailure', () => {
  it('redacts long opaque strings and URLs', () => {
    expect(redactSecrets(`see https://example.com/a?token=${opaque()} now`)).toBe('see [url removed] now');
    expect(redactSecrets(`value ${'a'.repeat(40)}`)).toBe('value [removed]');
    expect(redactSecrets('plain words stay')).toBe('plain words stay');
  });

  it('builds the client entry from a connection and the thrown value', () => {
    const f = toDestinationFailure({ id: 'c1', platform: 'facebook', label: 'My Page' }, new Error('invalid_grant'));
    expect(f).toEqual({ connectionId: 'c1', platform: 'facebook', label: 'My Page', message: 'invalid_grant', code: 'token_expired' });
  });
});
