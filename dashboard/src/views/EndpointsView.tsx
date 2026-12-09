import { useState } from 'react';
import type { Client, Endpoint } from '../api';
import { timeAgo } from '../format';

function AddEndpoint({ client, onAdded }: { client: Client; onAdded: () => void }) {
  const [url, setUrl] = useState('');
  const [eventTypes, setEventTypes] = useState('');
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      const created = await client.createEndpoint({
        url: url.trim(),
        eventTypes: eventTypes
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean),
      });
      setSecret(created.secret);
      setUrl('');
      setEventTypes('');
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <form className="card form" onSubmit={submit}>
      <h3>Add an endpoint</h3>
      <label>
        URL
        <input
          type="url"
          required
          placeholder="https://webhook.site/your-unique-id"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
      </label>
      <label>
        Event types <span className="muted">(comma separated, empty = all)</span>
        <input placeholder="order.created, invoice.paid" value={eventTypes} onChange={(e) => setEventTypes(e.target.value)} />
      </label>
      <div className="row">
        <button className="button primary" type="submit">
          Add endpoint
        </button>
        {error && <span className="error small">{error}</span>}
      </div>
      {secret && (
        <div className="secret">
          <strong>Signing secret (shown only once):</strong>
          <code>{secret}</code>
          <span className="small muted">The receiver uses it to verify the Relay-Signature header.</span>
        </div>
      )}
    </form>
  );
}

function EndpointState({ endpoint }: { endpoint: Endpoint }) {
  if (!endpoint.isActive) return <span className="badge badge-paused">Paused</span>;
  if (endpoint.circuitState === 'open')
    return (
      <span className="badge badge-failed" title="Too many failures in a row. Relay is waiting before trying again.">
        Circuit open · retry {timeAgo(endpoint.circuitOpenUntil)}
      </span>
    );
  if (endpoint.consecutiveFailures > 0)
    return <span className="badge badge-failed">{endpoint.consecutiveFailures} failures in a row</span>;
  return <span className="badge badge-succeeded">Healthy</span>;
}

export function EndpointsView({
  client,
  endpoints,
  demo,
  onChanged,
}: {
  client: Client;
  endpoints: Endpoint[] | null;
  /** Demo keys can't add endpoints (so nobody can use the demo to send webhooks to any URL). */
  demo: boolean;
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);

  const toggle = async (endpoint: Endpoint) => {
    setBusy(endpoint.id);
    try {
      await client.setEndpointActive(endpoint.id, !endpoint.isActive);
      onChanged();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="split">
      <section className="card">
        <h2>Endpoints</h2>
        {endpoints && endpoints.length === 0 && <p className="muted">No endpoints yet. Add one to start receiving events.</p>}
        {endpoints && endpoints.length > 0 && (
          <table className="table">
            <thead>
              <tr>
                <th>URL</th>
                <th>Receives</th>
                <th>State</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {endpoints.map((endpoint) => (
                <tr key={endpoint.id}>
                  <td className="truncate" title={endpoint.url}>
                    {endpoint.url}
                  </td>
                  <td className="small">
                    {endpoint.eventTypes.length === 0 ? <span className="muted">all events</span> : endpoint.eventTypes.join(', ')}
                  </td>
                  <td>
                    <EndpointState endpoint={endpoint} />
                  </td>
                  <td>
                    <button className="button" disabled={busy === endpoint.id} onClick={() => toggle(endpoint)}>
                      {endpoint.isActive ? 'Pause' : 'Resume'}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
      <section>
        {demo ? (
          <div className="card">
            <h3>Demo endpoints</h3>
            <p className="muted">
              In the demo, events go only to these 3 receivers built into Relay. Adding your own URL is turned off,
              so nobody can use a public demo to send requests to other websites.
            </p>
            <p className="muted">
              Try pausing one: new events skip it. Resume it and its queued deliveries are sent.
            </p>
          </div>
        ) : (
          <AddEndpoint client={client} onAdded={onChanged} />
        )}
      </section>
    </div>
  );
}
