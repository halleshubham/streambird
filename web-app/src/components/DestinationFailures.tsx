import { Link } from 'react-router-dom';
import { AlertTriangle, X } from 'lucide-react';
import type { DestinationFailure, Platform } from '../types/api';
import { PLATFORM_LABELS, PlatformBadge } from './PlatformBadge';

/** True when reconnecting the destination is the likely fix: the server's code when it sent one, else the wording of the message. */
export function needsReconnect(f: Pick<DestinationFailure, 'code' | 'message'>): boolean {
  if (f.code) return f.code === 'token_expired' || f.code === 'not_connected';
  return /reconnect|expired|revoked|invalid_grant|invalid credentials|OAuthException 190|\(401\)|not connected/i.test(f.message);
}

/**
 * The per-destination reasons behind "Could not create a broadcast on any requested destination" (or a partial
 * go-live): platform, channel / Page name, the reason, and a Reconnect link when the connection is the problem.
 * `tone="error"` sits under the error line (role=alert); `tone="warn"` is the non-blocking studio notice (role=status).
 */
export function DestinationFailures({
  items,
  tone = 'error',
  title,
  onDismiss,
}: {
  items: ReadonlyArray<Pick<DestinationFailure, 'platform' | 'label' | 'message' | 'code'> & { key?: string }>;
  tone?: 'error' | 'warn';
  title?: string;
  onDismiss?: () => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className={`dest-failures dest-failures--${tone}`} role={tone === 'error' ? 'alert' : 'status'} data-testid="destination-failures">
      {(title || onDismiss) && (
        <div className="dest-failures-head">
          {title && (
            <p className="dest-failures-title">
              {tone === 'warn' && <AlertTriangle size={14} aria-hidden="true" />}
              {title}
            </p>
          )}
          {onDismiss && (
            <button type="button" className="icon-btn icon-btn--small" aria-label="Dismiss destination warning" title="Dismiss" onClick={onDismiss}>
              <X size={14} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
      <ul>
        {items.map((f, i) => (
          <li key={f.key ?? `${f.platform}-${f.label}-${i}`} data-testid="destination-failure">
            <span className="dest-failure-who">
              {f.platform in PLATFORM_LABELS ? <PlatformBadge platform={f.platform as Platform} /> : <strong>{f.platform}</strong>}
              {f.label && <span className="dest-failure-label">{f.label}</span>}
            </span>
            <span className="dest-failure-reason">{f.message}</span>
            {needsReconnect(f) && (
              <Link to="/connections" className="chip-link chip-link--sm">
                Reconnect
              </Link>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
