import { useState } from 'react';
import type { Client, DeliveryStatus, Endpoint, Stats } from './api';
import { fullTime, shortId, timeAgo } from './format';
import { usePolling } from './hooks';

const STATUS_LABEL: Record<DeliveryStatus, string> = {
  pending: 'Pending',
  in_progress: 'Sending',
  succeeded: 'Delivered',
  failed: 'Retrying',
  dead: 'Dead',
};

export function StatusBadge({ status }: { status: DeliveryStatus }) {
  return <span className={`badge badge-${status}`}>{STATUS_LABEL[status]}</span>;
}

export function StatsBar({ stats }: { stats: Stats | null }) {
  const d = stats?.deliveries;
  const items = [
    { label: 'Events (24h)', value: stats?.eventsLast24h, tone: '' },
    { label: 'Delivered', value: d?.succeeded, tone: 'ok' },
    { label: 'Waiting', value: d ? d.pending + d.in_progress : undefined, tone: '' },
    { label: 'Retrying', value: d?.failed, tone: 'warn' },
    { label: 'Dead', value: d?.dead, tone: 'bad' },
    { label: 'Paused endpoints', value: stats?.endpoints.circuitOpen, tone: 'warn' },
  ];
  return (
    <div className="stats">
      {items.map((item) => (
        <div key={item.label} className={`stat ${item.value ? item.tone : ''}`}>
          <div className="stat-value">{item.value ?? '–'}</div>
          <div className="stat-label">{item.label}</div>
        </div>
      ))}
    </div>
  );
}

export function JsonBlock({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

/** Side drawer: one delivery, every attempt made for it, and the replay button. */
export function DeliveryDrawer({
  client,
  deliveryId,
  endpointsById,
  onClose,
}: {
  client: Client;
  deliveryId: string;
  endpointsById: Map<string, Endpoint>;
  onClose: () => void;
}) {
  const { data: delivery, error, refresh } = usePolling(() => client.delivery(deliveryId), 2000, [deliveryId]);
  const [replayState, setReplayState] = useState<'idle' | 'sending' | 'done' | string>('idle');

  const replay = async () => {
    setReplayState('sending');
    try {
      await client.replay(deliveryId);
      setReplayState('done');
      refresh();
    } catch (err) {
      setReplayState((err as Error).message);
    }
  };

  const canReplay = delivery && ['succeeded', 'failed', 'dead'].includes(delivery.status);
  const endpoint = delivery ? endpointsById.get(delivery.endpointId) : undefined;

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()} aria-label="Delivery details">
        <header className="drawer-header">
          <div>
            <div className="muted small">Delivery {shortId(deliveryId)}</div>
            <h2>{endpoint?.url ?? 'Delivery'}</h2>
          </div>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>

        {error && <p className="error">{error.message}</p>}
        {!delivery && !error && <p className="muted">Loading…</p>}

        {delivery && (
          <>
            <div className="drawer-summary">
              <StatusBadge status={delivery.status} />
              <span className="muted">
                {delivery.attemptCount} attempt{delivery.attemptCount === 1 ? '' : 's'}
              </span>
              {delivery.status === 'failed' && (
                <span className="muted">next try {timeAgo(delivery.nextAttemptAt)}</span>
              )}
            </div>

            <div className="drawer-actions">
              <button className="button primary" disabled={!canReplay || replayState === 'sending'} onClick={replay}>
                {replayState === 'sending' ? 'Replaying…' : 'Replay now'}
              </button>
              {!canReplay && <span className="muted small">Can replay once it's delivered, retrying or dead.</span>}
              {replayState === 'done' && <span className="ok-text small">Queued again ✓</span>}
              {!['idle', 'sending', 'done'].includes(replayState) && <span className="error small">{replayState}</span>}
            </div>

            <h3>Attempts</h3>
            {delivery.attempts.length === 0 && <p className="muted">Not sent yet.</p>}
            <ol className="attempts">
              {[...delivery.attempts].reverse().map((attempt) => (
                <li key={attempt.attemptNumber} className={attempt.succeeded ? 'attempt ok' : 'attempt bad'}>
                  <div className="attempt-head">
                    <strong>#{attempt.attemptNumber}</strong>
                    <span>{attempt.statusCode ? `HTTP ${attempt.statusCode}` : 'No response'}</span>
                    <span className="muted">{attempt.durationMs} ms</span>
                    <span className="muted" title={fullTime(attempt.createdAt)}>
                      {timeAgo(attempt.createdAt)}
                    </span>
                  </div>
                  {attempt.error && <div className="error small">{attempt.error}</div>}
                  {attempt.responseBody && <pre className="response">{attempt.responseBody}</pre>}
                </li>
              ))}
            </ol>
          </>
        )}
      </aside>
    </div>
  );
}
