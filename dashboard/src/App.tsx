import { useCallback, useEffect, useMemo, useState } from 'react';
import { ApiError, createClient, loadApiKey, saveApiKey, type Client } from './api';
import { StatsBar } from './components';
import { usePolling } from './hooks';
import { DeadLettersView } from './views/DeadLettersView';
import { EndpointsView } from './views/EndpointsView';
import { EventsView } from './views/EventsView';

type Tab = 'events' | 'endpoints' | 'dead';

function Login({ onLogin }: { onLogin: (key: string) => void }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setChecking(true);
    setError(null);
    try {
      await createClient(key.trim()).stats();
      onLogin(key.trim());
    } catch (err) {
      setError(err instanceof ApiError && err.status === 401 ? 'That API key is not valid.' : (err as Error).message);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="login">
      <form className="card form" onSubmit={submit}>
        <div className="logo">
          <span className="logo-mark">→</span> Relay
        </div>
        <p className="muted">Enter an API key to open the dashboard.</p>
        <label>
          API key
          <input
            type="password"
            autoFocus
            placeholder="rk_..."
            value={key}
            onChange={(e) => setKey(e.target.value)}
          />
        </label>
        <button className="button primary" disabled={!key.trim() || checking}>
          {checking ? 'Checking…' : 'Open dashboard'}
        </button>
        {error && <p className="error small">{error}</p>}
        <p className="muted small">
          No key yet? In the project folder run <code>npm run api-key -- create "dashboard"</code>
        </p>
      </form>
    </div>
  );
}

function Dashboard({ client, onLogout }: { client: Client; onLogout: () => void }) {
  const [tab, setTab] = useState<Tab>('events');
  const stats = usePolling(() => client.stats(), 3000);
  const endpoints = usePolling(() => client.endpoints(), 5000);
  const endpointsById = useMemo(() => new Map((endpoints.data ?? []).map((e) => [e.id, e])), [endpoints.data]);

  // A revoked key or a stopped API shows up here instead of failing silently.
  const problem = stats.error;
  const keyRejected = problem instanceof ApiError && problem.status === 401;
  useEffect(() => {
    if (keyRejected) onLogout();
  }, [keyRejected, onLogout]);

  const deadCount = stats.data?.deliveries.dead ?? 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="logo">
          <span className="logo-mark">→</span> Relay
        </div>
        <nav className="tabs">
          <button className={tab === 'events' ? 'tab active' : 'tab'} onClick={() => setTab('events')}>
            Events
          </button>
          <button className={tab === 'endpoints' ? 'tab active' : 'tab'} onClick={() => setTab('endpoints')}>
            Endpoints
          </button>
          <button className={tab === 'dead' ? 'tab active' : 'tab'} onClick={() => setTab('dead')}>
            Dead {deadCount > 0 && <span className="count">{deadCount}</span>}
          </button>
        </nav>
        <div className="topbar-right">
          <span className={problem ? 'live offline' : 'live'} title={problem?.message}>
            {problem ? 'Offline' : 'Live'}
          </span>
          <button className="button ghost" onClick={onLogout}>
            Log out
          </button>
        </div>
      </header>

      <main>
        <StatsBar stats={stats.data} />
        {tab === 'events' && <EventsView client={client} endpointsById={endpointsById} />}
        {tab === 'endpoints' && (
          <EndpointsView
            client={client}
            endpoints={endpoints.data}
            onChanged={() => {
              endpoints.refresh();
              stats.refresh();
            }}
          />
        )}
        {tab === 'dead' && <DeadLettersView client={client} endpointsById={endpointsById} />}
      </main>
    </div>
  );
}

export function App() {
  const [apiKey, setApiKey] = useState<string | null>(() => loadApiKey());
  const client = useMemo(() => (apiKey ? createClient(apiKey) : null), [apiKey]);
  const logout = useCallback(() => {
    saveApiKey(null);
    setApiKey(null);
  }, []);

  if (!client) {
    return (
      <Login
        onLogin={(key) => {
          saveApiKey(key);
          setApiKey(key);
        }}
      />
    );
  }

  return (
    <Dashboard client={client} onLogout={logout} />
  );
}
