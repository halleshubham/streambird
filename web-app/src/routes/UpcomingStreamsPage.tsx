import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarPlus, History } from 'lucide-react';
import { listStreams } from '../api/streams';
import { BirdLoader } from '../components/BirdLoader';
import { StreamListItem as UsedStreamItem } from '../components/StreamListItem';
import { UpcomingStreamItem } from '../components/UpcomingStreamItem';
import { PageHeader } from '../components/host/HostKit';
import { dayHeading, isUsedScheduledStream } from '../lib/schedule';
import { confirmAndDelete } from '../lib/deleteUpcoming';
import { Card, EmptyState, buttonClass } from '../components/ui';
import type { StreamListItem } from '../types/api';

type Tab = 'active' | 'used';

export function UpcomingStreamsPage() {
  const [tab, setTab] = useState<Tab>('active');
  const [items, setItems] = useState<StreamListItem[] | null>(null);
  const [used, setUsed] = useState<StreamListItem[] | null>(null);
  const [usedError, setUsedError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    listStreams(100, 0, 'upcoming')
      .then((res) => setItems(res.items))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load upcoming streams.'));
  }, []);

  // The Used list is only fetched when its tab is first opened.
  useEffect(() => {
    if (tab !== 'used' || used !== null) return;
    listStreams(100, 0)
      .then((res) => setUsed(res.items.filter(isUsedScheduledStream)))
      .catch((err) => setUsedError(err instanceof Error ? err.message : 'Failed to load used streams.'));
  }, [tab, used]);

  const handleDelete = async (stream: StreamListItem) => {
    if (await confirmAndDelete(stream, setError)) setItems((prev) => prev?.filter((s) => s.id !== stream.id) ?? prev);
  };

  if (error && !items) {
    return (
      <div className="ha-page">
        <EmptyState
          tone="error"
          title="We couldn't load your upcoming streams"
          action={
            <button type="button" className={buttonClass('secondary')} onClick={() => window.location.reload()}>
              Try again
            </button>
          }
        >
          {error}
        </EmptyState>
      </div>
    );
  }
  if (!items) return <BirdLoader loading compact label="Loading upcoming streams…" />;

  // Soonest first (the API already sorts), bucketed by local calendar day.
  const groups: Array<{ heading: string; streams: StreamListItem[] }> = [];
  for (const s of items) {
    if (!s.scheduledAt) continue;
    const heading = dayHeading(s.scheduledAt);
    const last = groups[groups.length - 1];
    if (last && last.heading === heading) last.streams.push(s);
    else groups.push({ heading, streams: [s] });
  }

  return (
    <div className="ha-page upcoming-page">
      <PageHeader
        title="Upcoming streams"
        subtitle="Scheduled streams, soonest first."
        actions={
          <Link to="/streams/new?mode=schedule" className={buttonClass('primary')}>
            <CalendarPlus size={16} aria-hidden="true" /> Schedule a stream
          </Link>
        }
      />

      <div className="ha-tabs" role="tablist" aria-label="Upcoming streams view">
        <button type="button" role="tab" id="upcoming-tab-active" aria-selected={tab === 'active'} aria-controls="upcoming-panel-active" onClick={() => setTab('active')}>
          Active
        </button>
        <button type="button" role="tab" id="upcoming-tab-used" aria-selected={tab === 'used'} aria-controls="upcoming-panel-used" onClick={() => setTab('used')}>
          Used
        </button>
      </div>

      {error && (
        <p className="ha-error" role="alert">
          {error}
        </p>
      )}

      {tab === 'active' && (
        <div role="tabpanel" id="upcoming-panel-active" aria-labelledby="upcoming-tab-active" className="ha-stack">
          {groups.length === 0 ? (
            <EmptyState
              icon={<CalendarPlus size={28} />}
              title="You have nothing scheduled yet"
              action={
                <Link to="/streams/new?mode=schedule" className={buttonClass('primary')}>
                  Schedule a stream
                </Link>
              }
            >
              Schedule a stream and invite your guests by email. It shows up here until you start it.
            </EmptyState>
          ) : (
            groups.map((g) => (
              <section key={g.heading} className="ha-day" aria-label={g.heading}>
                <h2 className="upcoming-day">{g.heading}</h2>
                <Card style={{ padding: '8px 24px' }}>
                  <ul className="ha-list">
                    {g.streams.map((s) => (
                      <UpcomingStreamItem key={s.id} stream={s} onDelete={(x) => void handleDelete(x)} />
                    ))}
                  </ul>
                </Card>
              </section>
            ))
          )}
        </div>
      )}

      {tab === 'used' && (
        <div role="tabpanel" id="upcoming-panel-used" aria-labelledby="upcoming-tab-used" className="ha-stack" data-testid="upcoming-used">
          {usedError ? (
            <p className="ha-error" role="alert">
              {usedError}
            </p>
          ) : used === null ? (
            <BirdLoader loading compact label="Loading used streams…" />
          ) : used.length === 0 ? (
            <EmptyState icon={<History size={28} />} title="Nothing used yet">
              Scheduled streams you have started, finished or cancelled move here, so this list stays about what is coming up.
            </EmptyState>
          ) : (
            <Card style={{ padding: '8px 24px' }}>
              <ul className="ha-list">
                {used.map((s) => (
                  <UsedStreamItem key={s.id} stream={s} />
                ))}
              </ul>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
