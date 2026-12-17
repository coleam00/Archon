/**
 * The install's public base URL (`ARCHON_PUBLIC_URL`): the only owner of the address a
 * remote client uses to reach this install. `/mcp` is `<base>/mcp`, web login's origin is
 * its origin, and console links, OAuth issuers and resources, and Events callbacks derive
 * from it. `ARCHON_BASE_PATH` is a path prefix only and owns no host.
 *
 * Unset means the install has no public address. Nothing guesses one: a
 * `http://localhost:<PORT>` handed to a hosted AI client, a Slack reader or an OAuth grant
 * would not open from where it is read.
 */
import { isLoopbackHost } from './loopback';

export interface PublicUrl {
  /** The URL without a trailing slash, including any `ARCHON_BASE_PATH` prefix. */
  readonly base: string;
  /** Scheme, host and port only. */
  readonly origin: string;
}

/**
 * Reads `ARCHON_PUBLIC_URL`. Throws, naming the variable and its value, when it is not an
 * `https` URL (`http` is accepted on a loopback host only) or carries a username, password,
 * query or fragment: an OAuth issuer and resource may carry none, and `<base>/console/...`
 * breaks with a query.
 */
export function publicUrl(env: NodeJS.ProcessEnv = process.env): PublicUrl | undefined {
  const raw = env.ARCHON_PUBLIC_URL?.trim();
  if (!raw) return undefined;
  const refuse = (rule: string): Error => new Error(`ARCHON_PUBLIC_URL ${rule}, got "${raw}"`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw refuse('must be an https URL');
  }
  const loopbackHttp = url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp)
    throw refuse('must be an https URL (http is accepted only on a loopback host)');
  if (url.username || url.password || url.search || url.hash)
    throw refuse('must not carry a username, password, query or fragment');
  return { base: url.href.replace(/\/+$/, ''), origin: url.origin };
}
