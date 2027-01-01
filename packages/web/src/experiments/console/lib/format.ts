/** Formatting helpers for the console. Pure functions, no React. */

export function shortRunId(id: string): string {
  return id.replace(/-/g, '').slice(0, 8);
}

/** HH:MM:SS (or MM:SS under an hour). Tabular numerals recommended at call site. */
export function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/**
 * DB timestamps (SQLite `datetime('now')`, Postgres `TIMESTAMP`) reach the
 * console as naive strings ("2026-06-13 23:22:53") that are UTC wall-clock,
 * but `new Date()` parses suffix-less strings as browser-LOCAL time — shifting
 * every derived value by the viewer's UTC offset. Tag naive strings as UTC
 * (swapping the space separator for 'T' so stricter parsers accept them);
 * strings already carrying 'Z' or a numeric offset (live SSE values,
 * Date-serialized Postgres rows) pass through untouched — no double shift.
 */
export function ensureUtc(timestamp: string): string {
  return /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(timestamp)
    ? timestamp
    : `${timestamp.replace(' ', 'T')}Z`;
}

/** UTC epoch ms for a timestamp, tolerant of naive DB strings (see ensureUtc). */
export function toUtcMs(timestamp: string): number {
  return new Date(ensureUtc(timestamp)).getTime();
}

export function elapsedSince(startIso: string, endIso?: string): number {
  const start = toUtcMs(startIso);
  const end = endIso !== undefined ? toUtcMs(endIso) : Date.now();
  return (end - start) / 1000;
}

export function relativeTime(iso: string, now: number = Date.now()): string {
  const t = toUtcMs(iso);
  const d = Math.floor((now - t) / 1000);
  if (d < 5) return 'just now';
  if (d < 60) return `${d.toString()}s ago`;
  if (d < 3600) return `${Math.floor(d / 60).toString()}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600).toString()}h ago`;
  return `${Math.floor(d / 86400).toString()}d ago`;
}

/**
 * Offset from a run's start, e.g. `+04:12`. When watching a run this is far
 * more useful than a wall-clock timestamp — and it sidesteps timezone drift.
 * Falls back to wall-clock HH:MM:SS if the baseline is invalid.
 */
export function formatRelativeToBaseline(eventIso: string, baselineIso: string | null): string {
  if (baselineIso === null) return formatClock(eventIso);
  const base = toUtcMs(baselineIso);
  const t = toUtcMs(eventIso);
  if (Number.isNaN(base) || Number.isNaN(t)) return formatClock(eventIso);
  const delta = Math.max(0, Math.floor((t - base) / 1000));
  const h = Math.floor(delta / 3600);
  const m = Math.floor((delta % 3600) / 60);
  const s = delta % 60;
  const pad = (n: number): string => n.toString().padStart(2, '0');
  return h > 0 ? `+${pad(h)}:${pad(m)}:${pad(s)}` : `+${pad(m)}:${pad(s)}`;
}

export function formatDateTime(iso: string): string {
  return new Date(ensureUtc(iso)).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  });
}

export function formatClock(iso: string): string {
  const d = new Date(ensureUtc(iso));
  const hh = d.getHours().toString().padStart(2, '0');
  const mm = d.getMinutes().toString().padStart(2, '0');
  const ss = d.getSeconds().toString().padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Compact USD cost — under a dollar shows cents, over a dollar shows two
 * decimals. Sub-cent values still surface (rounded to 4 decimals) so cheap
 * runs don't look free.
 */
export function formatCost(usd: number): string {
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  if (usd >= 0.01) return `$${usd.toFixed(3)}`;
  return `$${usd.toFixed(4)}`;
}

/** A tool call's duration: `850 ms` under a second, `11.2 s` under ten, `75 s` beyond. */
export function formatCallDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms).toString()} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/**
 * Compact project subtitle. Prefer the local filesystem path because it's
 * what the user actually navigates to (and what worktrees / artifacts hang
 * off), and because after a rename the owner/repo derivation often reads as
 * a duplicate of the original name. `/Users/<name>/` and `/home/<name>/`
 * are shortened to `~/` for readability.
 */
export function formatProjectLocator(project: {
  repositoryUrl: string | null;
  path: string;
}): string {
  if (project.path.length > 0) {
    return project.path.replace(/^\/(?:Users|home)\/[^/]+\//, '~/');
  }
  if (project.repositoryUrl !== null && project.repositoryUrl.length > 0) {
    const m = /[/:]([^/:]+\/[^/:]+?)(?:\.git)?$/.exec(project.repositoryUrl);
    if (m !== null) return m[1];
    return project.repositoryUrl;
  }
  return '';
}

/**
 * Who acted, as an engine record names them: a declared name with how it was established (an
 * operator token, or declared and unchecked), or a user id; null when the record names nobody.
 * `by` is the API's answerer, `{ declared }`, `{ userId }` or null, which the generated type
 * loses to `unknown`.
 */
export function actorName(by: unknown, byProof: unknown): string | null {
  if (typeof by !== 'object' || by === null) return null;
  const name = 'declared' in by ? by.declared : 'userId' in by ? by.userId : null;
  if (typeof name !== 'string') return null;
  return typeof byProof === 'string' ? `${name} (${byProof})` : name;
}
