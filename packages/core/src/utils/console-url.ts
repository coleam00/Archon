/**
 * The console URL of a run, for messages a chat thread shows (`ARCHON_PUBLIC_URL`).
 *
 * The install has no other owner of its public address: `BETTER_AUTH_URL` is an auth
 * override that is set only behind a fixed-origin proxy, and `ARCHON_BASE_PATH` is a path
 * prefix only. Guessing `http://localhost:<PORT>` would hand a remote Slack or GitHub reader
 * a link that does not open, so an unset variable means no link.
 */

/** `<ARCHON_PUBLIC_URL>/console/r/<runId>`, or `undefined` when no public URL is set. */
export function consoleRunUrl(runId: string): string | undefined {
  const base = publicUrl();
  return base === undefined ? undefined : `${base}/console/r/${encodeURIComponent(runId)}`;
}

function publicUrl(): string | undefined {
  const raw = process.env.ARCHON_PUBLIC_URL?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`ARCHON_PUBLIC_URL must be an http(s) URL, got "${raw}"`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    throw new Error(`ARCHON_PUBLIC_URL must be an http(s) URL, got "${raw}"`);
  return raw.replace(/\/+$/, '');
}
