export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0s';
  if (ms < 1000) return `${ms}ms`;
  const secs = Math.round(ms / 100) / 10;
  if (secs < 60) return `${secs}s`;
  const totalSeconds = Math.round(ms / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const remSecs = totalSeconds % 60;
  return `${mins}m${remSecs}s`;
}

/** How long ago `at` was, as {@link formatCoarseDuration} prints it. */
export function formatAge(at: Date | string): string {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return 'unknown';
  return formatCoarseDuration(Date.now() - date.getTime());
}

/** A length of time in at most two units, coarse enough to read at a glance: `42s`, `3h 20m`, `2d 4h`. */
export function formatCoarseDuration(ms: number): string {
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}
