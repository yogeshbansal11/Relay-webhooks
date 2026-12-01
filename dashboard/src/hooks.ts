import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Loads data and reloads it every `intervalMs`, which is what makes the dashboard "live".
 * Skips reloads while the browser tab is hidden, so a forgotten tab doesn't keep querying the API.
 */
export function usePolling<T>(load: () => Promise<T>, intervalMs: number, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [version, setVersion] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const run = async () => {
      if (document.visibilityState === 'visible') {
        try {
          const result = await loadRef.current();
          if (!cancelled) {
            setData(result);
            setError(null);
          }
        } catch (err) {
          if (!cancelled) setError(err as Error);
        }
      }
      if (!cancelled) timer = setTimeout(run, intervalMs);
    };

    void run();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intervalMs, version, ...deps]);

  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  return { data, error, refresh };
}
