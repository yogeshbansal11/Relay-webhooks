import { useState } from 'react';
import type { Client, Endpoint } from '../api';
import { DeliveryDrawer } from '../components';
import { fullTime, shortId, timeAgo } from '../format';
import { usePolling } from '../hooks';

/** Deliveries that failed too many times. Fix the receiver, then replay them. */
export function DeadLettersView({ client, endpointsById }: { client: Client; endpointsById: Map<string, Endpoint> }) {
  const { data: dead, error, refresh } = usePolling(() => client.deliveries('dead'), 3000);
  const [open, setOpen] = useState<string | null>(null);
  const [replaying, setReplaying] = useState<Set<string>>(new Set());

  const replay = async (ids: string[]) => {
    setReplaying(new Set(ids));
    await Promise.allSettled(ids.map((id) => client.replay(id)));
    setReplaying(new Set());
    refresh();
  };

  return (
    <div className="card">
      <div className="row space-between">
        <div>
          <h2>Dead deliveries</h2>
          <p className="muted small">Failed too many times in a row. Fix the receiver, then replay them.</p>
        </div>
        {dead && dead.length > 0 && (
          <button className="button primary" disabled={replaying.size > 0} onClick={() => replay(dead.map((d) => d.id))}>
            Replay all ({dead.length})
          </button>
        )}
      </div>

      {error && <p className="error">{error.message}</p>}
      {dead && dead.length === 0 && <p className="empty">Nothing here. Every delivery is either delivered or still being retried. 🎉</p>}
      {dead && dead.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Endpoint</th>
              <th>Event</th>
              <th>Attempts</th>
              <th>Last error</th>
              <th>Died</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {dead.map((d) => (
              <tr key={d.id} className="clickable" onClick={() => setOpen(d.id)}>
                <td className="truncate">{endpointsById.get(d.endpointId)?.url ?? shortId(d.endpointId)}</td>
                <td>
                  <code>{shortId(d.eventId)}</code>
                </td>
                <td>{d.attemptCount}</td>
                <td className="error small truncate">{d.lastError ?? '—'}</td>
                <td className="muted" title={fullTime(d.updatedAt)}>
                  {timeAgo(d.updatedAt)}
                </td>
                <td>
                  <button
                    className="button"
                    disabled={replaying.has(d.id)}
                    onClick={(e) => {
                      e.stopPropagation();
                      void replay([d.id]);
                    }}
                  >
                    {replaying.has(d.id) ? 'Replaying…' : 'Replay'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {open && <DeliveryDrawer client={client} deliveryId={open} endpointsById={endpointsById} onClose={() => setOpen(null)} />}
    </div>
  );
}
