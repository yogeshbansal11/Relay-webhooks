const relative = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

/** "12s ago", "in 3 min", "2 h ago"... */
export function timeAgo(iso: string | null, now = Date.now()): string {
  if (!iso) return '—';
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const abs = Math.abs(seconds);
  if (abs < 60) return relative.format(seconds, 'second');
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute');
  if (abs < 86_400) return relative.format(Math.round(seconds / 3600), 'hour');
  return relative.format(Math.round(seconds / 86_400), 'day');
}

export function fullTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : '';
}

export function shortId(id: string): string {
  return id.slice(0, 8);
}
