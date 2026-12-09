import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  createClient,
  loadSession,
  saveSession,
  startDemoSession,
  type Client,
  type Session,
} from './api';
import { StatsBar } from './components';
import { usePolling } from './hooks';
import { DeadLettersView } from './views/DeadLettersView';
import { EndpointsView } from './views/EndpointsView';
import { EventsView } from './views/EventsView';

type Tab = 'events' | 'endpoints' | 'dead';

/** A link like /dashboard/?demo opens the demo straight away (handy on a resume). */
const wantsDemoFromUrl = new URLSearchParams(window.location.search).has('demo');

function Login({ onLogin }: { onLogin: (session: Session) => void }) {
  const [key, setKey] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [startingDemo, setStartingDemo] = useState(false);

  const tryDemo = useCallback(async () => {
    setStartingDemo(true);
    setError(null);
    try {
      onLogin(await startDemoSession());
    } catch (err) {
      setError((err as Error).message);
      setStartingDemo(false);
    }
  }, [onLogin]);

  // ?demo in the URL: start the demo without waiting for a click (only once).
  const autoStarted = useRef(false);
  useEffect(() => {
    if (wantsDemoFromUrl && !autoStarted.current) {
      autoStarted.current = true;
      void tryDemo();
    }
  }, [tryDemo]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setChecking(true);
    setError(null);
    try {
      await createClient(key.trim()).stats();
      onLogin({ apiKey: key.trim(), demo: false });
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
        <p className="muted">Reliable webhook delivery: retries, signatures, a circuit breaker and replay.</p>

        <button type="button" className="button primary" disabled={startingDemo} onClick={tryDemo}>
          {startingDemo ? 'Starting the demo… (up to a minute if the server was asleep)' : 'Try the demo'}
        </button>
        <p className="muted small">No sign-up. You get your own demo key and 3 built-in test receivers.</p>

        <div className="divider">or use your own API key</div>

        <label>
          API key
          <input type="password" placeholder="rk_..." value={key} onChange={(e) => setKey(e.target.value)} />
        </label>
        <button className="button" disabled={!key.trim() || checking}>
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

function DemoBanner() {
  return (
    <div className="demo-banner">
      <strong>Demo mode.</strong> Send an event and watch it go to 3 test receivers built into Relay: one always
      works, one fails about half the time (watch the retries), and one is always down (watch the circuit breaker
      pause it). Demo data is shared with other visitors and deleted after 24 hours.
    </div>
  );
}

function Dashboard({ client, demo, onLogout }: { client: Client; demo: boolean; onLogout: () => void }) {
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
            {demo ? 'Leave demo' : 'Log out'}
          </button>
        </div>
      </header>

      {demo && <DemoBanner />}

      <main>
        <StatsBar stats={stats.data} />
        {tab === 'events' && <EventsView client={client} endpointsById={endpointsById} />}
        {tab === 'endpoints' && (
          <EndpointsView
            client={client}
            endpoints={endpoints.data}
            demo={demo}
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
  const [session, setSession] = useState<Session | null>(() => loadSession());
  const client = useMemo(() => (session ? createClient(session.apiKey) : null), [session]);
  const logout = useCallback(() => {
    saveSession(null);
    setSession(null);
  }, []);
  const login = useCallback((next: Session) => {
    saveSession(next);
    setSession(next);
  }, []);

  if (!client || !session) return <Login onLogin={login} />;

  return <Dashboard client={client} demo={session.demo} onLogout={logout} />;
}
