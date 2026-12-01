import { useState } from 'react';
import type { Client, DeliveryStatus, Endpoint, EventSummary } from '../api';
import { DeliveryDrawer, JsonBlock, StatusBadge } from '../components';
import { fullTime, shortId, timeAgo } from '../format';
import { usePolling } from '../hooks';

/** "3/3 delivered", with a warning colour when something is retrying or dead. */
function DeliverySummary({ counts }: { counts: EventSummary['deliveryCounts'] }) {
  const total = Object.values(counts).reduce((sum, n) => sum + (n ?? 0), 0);
  if (total === 0) return <span className="muted">no subscribers</span>;
  const delivered = counts.succeeded ?? 0;
  const tone = counts.dead ? 'bad-text' : counts.failed ? 'warn-text' : delivered === total ? 'ok-text' : 'muted';
  return (
    <span className={tone}>
      {delivered}/{total} delivered
      {counts.failed ? ` · ${counts.failed} retrying` : ''}
      {counts.dead ? ` · ${counts.dead} dead` : ''}
    </span>
  );
}

function SendTestEvent({ client, onSent }: { client: Client; onSent: () => void }) {
  const [eventType, setEventType] = useState('order.created');
  const [payload, setPayload] = useState('{\n  "orderId": "ord_1001",\n  "total": 499\n}');
  const [message, setMessage] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const parsed = JSON.parse(payload) as Record<string, unknown>;
      await client.sendEvent(eventType, parsed);
      setMessage('Sent ✓');
      onSent();
    } catch (err) {
      setMessage(err instanceof SyntaxError ? 'Payload is not valid JSON' : (err as Error).message);
    }
  };

  return (
    <form className="card form" onSubmit={submit}>
      <h3>Send a test event</h3>
      <label>
        Event type
        <input value={eventType} onChange={(e) => setEventType(e.target.value)} />
      </label>
      <label>
        Payload (JSON)
        <textarea rows={5} value={payload} onChange={(e) => setPayload(e.target.value)} spellCheck={false} />
      </label>
      <div className="row">
        <button className="button primary" type="submit">
          Send event
        </button>
        {message && <span className="small">{message}</span>}
      </div>
    </form>
  );
}

function EventDetailPanel({
  client,
  eventId,
  endpointsById,
  onOpenDelivery,
}: {
  client: Client;
  eventId: string;
  endpointsById: Map<string, Endpoint>;
  onOpenDelivery: (id: string) => void;
}) {
  const { data: event, error } = usePolling(() => client.event(eventId), 2000, [eventId]);
  if (error) return <div className="card error">{error.message}</div>;
  if (!event) return <div className="card muted">Loading…</div>;

  return (
    <div className="card">
      <div className="muted small">Event {event.id}</div>
      <h2>{event.eventType}</h2>
      <div className="muted small">{fullTime(event.createdAt)}</div>

      <h3>Deliveries</h3>
      {event.deliveries.length === 0 && <p className="muted">No endpoint was subscribed to this event type.</p>}
      {event.deliveries.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Endpoint</th>
              <th>Status</th>
              <th>Attempts</th>
              <th>Last result</th>
            </tr>
          </thead>
          <tbody>
            {event.deliveries.map((d) => (
              <tr key={d.id} className="clickable" onClick={() => onOpenDelivery(d.id)}>
                <td className="truncate">{endpointsById.get(d.endpointId)?.url ?? shortId(d.endpointId)}</td>
                <td>
                  <StatusBadge status={d.status as DeliveryStatus} />
                </td>
                <td>{d.attemptCount}</td>
                <td className="small">
                  {d.lastStatusCode ? `HTTP ${d.lastStatusCode}` : d.lastError ? <span className="error">{d.lastError}</span> : '—'}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <h3>Payload</h3>
      <JsonBlock value={event.payload} />
    </div>
  );
}

export function EventsView({ client, endpointsById }: { client: Client; endpointsById: Map<string, Endpoint> }) {
  const { data: events, error, refresh } = usePolling(() => client.events(50), 3000);
  const [selected, setSelected] = useState<string | null>(null);
  const [openDelivery, setOpenDelivery] = useState<string | null>(null);

  return (
    <div className="split">
      <section>
        <div className="card">
          <h2>Recent events</h2>
          {error && <p className="error">{error.message}</p>}
          {events && events.length === 0 && <p className="muted">No events yet. Send one with the form.</p>}
          {events && events.length > 0 && (
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Type</th>
                  <th>Deliveries</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr
                    key={event.id}
                    className={`clickable ${selected === event.id ? 'selected' : ''}`}
                    onClick={() => setSelected(event.id)}
                  >
                    <td className="muted" title={fullTime(event.createdAt)}>
                      {timeAgo(event.createdAt)}
                    </td>
                    <td>
                      <code>{event.eventType}</code>
                    </td>
                    <td className="small">
                      <DeliverySummary counts={event.deliveryCounts} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <SendTestEvent client={client} onSent={refresh} />
      </section>

      <section>
        {selected ? (
          <EventDetailPanel
            client={client}
            eventId={selected}
            endpointsById={endpointsById}
            onOpenDelivery={setOpenDelivery}
          />
        ) : (
          <div className="card muted">Click an event to see where it was delivered.</div>
        )}
      </section>

      {openDelivery && (
        <DeliveryDrawer
          client={client}
          deliveryId={openDelivery}
          endpointsById={endpointsById}
          onClose={() => setOpenDelivery(null)}
        />
      )}
    </div>
  );
}
