// Talks to the Relay API. Every call sends the API key the user typed in.

export type DeliveryStatus = 'pending' | 'in_progress' | 'succeeded' | 'failed' | 'dead';

export interface Endpoint {
  id: string;
  url: string;
  description: string | null;
  eventTypes: string[];
  isActive: boolean;
  consecutiveFailures: number;
  circuitState: 'closed' | 'open';
  circuitOpenUntil: string | null;
  createdAt: string;
}

export interface EventSummary {
  id: string;
  eventType: string;
  payload: Record<string, unknown>;
  createdAt: string;
  deliveryCounts: Partial<Record<DeliveryStatus, number>>;
}

export interface Delivery {
  id: string;
  eventId: string;
  endpointId: string;
  status: DeliveryStatus;
  attemptCount: number;
  nextAttemptAt: string;
  lastAttemptAt: string | null;
  lastStatusCode: number | null;
  lastError: string | null;
  updatedAt: string;
}

export interface EventDetail extends Omit<EventSummary, 'deliveryCounts'> {
  deliveries: Delivery[];
}

export interface Attempt {
  attemptNumber: number;
  succeeded: boolean;
  statusCode: number | null;
  durationMs: number;
  error: string | null;
  responseBody: string | null;
  createdAt: string;
}

export interface DeliveryDetail extends Delivery {
  attempts: Attempt[];
}

export interface Stats {
  deliveries: Record<DeliveryStatus, number>;
  eventsLast24h: number;
  endpoints: { total: number; active: number; circuitOpen: number };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const STORAGE_KEY = 'relay.apiKey';
const DEMO_STORAGE_KEY = 'relay.demo';

export interface Session {
  apiKey: string;
  /** Logged in with "Try the demo" (a public demo key). */
  demo: boolean;
}

export function loadSession(): Session | null {
  try {
    const apiKey = localStorage.getItem(STORAGE_KEY);
    return apiKey ? { apiKey, demo: localStorage.getItem(DEMO_STORAGE_KEY) === '1' } : null;
  } catch {
    return null;
  }
}

export function saveSession(session: Session | null): void {
  try {
    if (session) {
      localStorage.setItem(STORAGE_KEY, session.apiKey);
      localStorage.setItem(DEMO_STORAGE_KEY, session.demo ? '1' : '0');
    } else {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(DEMO_STORAGE_KEY);
    }
  } catch {
    // Private window etc.: the key just won't be remembered.
  }
}

/** "Try the demo": asks the server for a public demo key. No login needed. */
export async function startDemoSession(): Promise<Session> {
  const res = await fetch('/demo/session', { method: 'POST' });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? res.statusText);
  }
  const data = (await res.json()) as { apiKey: string };
  return { apiKey: data.apiKey, demo: true };
}

async function request<T>(apiKey: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? res.statusText);
  }
  return (await res.json()) as T;
}

/** All API calls, bound to one API key. */
export function createClient(apiKey: string) {
  return {
    stats: () => request<Stats>(apiKey, 'GET', '/v1/stats'),
    endpoints: () => request<{ data: Endpoint[] }>(apiKey, 'GET', '/v1/endpoints').then((r) => r.data),
    createEndpoint: (input: { url: string; description?: string; eventTypes: string[] }) =>
      request<Endpoint & { secret: string }>(apiKey, 'POST', '/v1/endpoints', input),
    setEndpointActive: (id: string, isActive: boolean) =>
      request<Endpoint>(apiKey, 'PATCH', `/v1/endpoints/${id}`, { isActive }),
    events: (limit = 50) =>
      request<{ data: EventSummary[] }>(apiKey, 'GET', `/v1/events?limit=${limit}`).then((r) => r.data),
    event: (id: string) => request<EventDetail>(apiKey, 'GET', `/v1/events/${id}`),
    sendEvent: (eventType: string, payload: Record<string, unknown>) =>
      request<EventSummary>(apiKey, 'POST', '/v1/events', { eventType, payload }),
    deliveries: (status?: DeliveryStatus) =>
      request<{ data: Delivery[] }>(apiKey, 'GET', `/v1/deliveries${status ? `?status=${status}` : ''}`).then(
        (r) => r.data,
      ),
    delivery: (id: string) => request<DeliveryDetail>(apiKey, 'GET', `/v1/deliveries/${id}`),
    replay: (id: string) => request<Delivery>(apiKey, 'POST', `/v1/deliveries/${id}/replay`),
  };
}

export type Client = ReturnType<typeof createClient>;
