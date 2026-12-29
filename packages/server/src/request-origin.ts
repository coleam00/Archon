/**
 * Which web pages may talk to this server: the one check, in front of every route.
 *
 * An install without web login does what any request asks, so any website open in the
 * operator's browser must be kept out. Two ways in are closed:
 *
 * - Another site calls the server. The browser says so in `Sec-Fetch-Site`, which no page can
 *   forge, and in `Origin`. `hono/csrf` is not enough: it passes a JSON body, a GET and every
 *   request to a wrong host.
 * - DNS rebinding: a site points its own name at this machine, so its `Origin` and `Host` agree.
 *   Only the name gives it away, so a page's request is taken only under a name a stranger
 *   cannot own (`isKnownHost`). A browser sends `Sec-Fetch-*` to `https` and loopback URLs
 *   only, and a rebound name is neither: it cannot present a certificate for a server that has
 *   none. So a request that carries the header came through a TLS proxy, under whatever name.
 *
 * A client that is no browser sends no `Origin`. Its POST passes; its GET looks like a rebound
 * page's, so it too needs a known name, or an operator token.
 */
import { hostname as machineName } from 'node:os';
import { isIP } from 'node:net';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { publicUrl } from '@archon/paths/public-url';
import { isOAuthProviderPath } from './auth/mcp-oauth';
import { bearerOf, isMcpPath } from './routes/api-request-auth';
import { apiError } from './routes/api-route-kit';
import { getLog } from './server-log';

/**
 * Names only the local network, the local machine or the operator's tailnet resolves: reserved
 * for that use (RFC 6761, 6762, 8375, ICANN's `.internal`), never delegated (`.lan`), or handed
 * out by Tailscale for its own addresses (`.ts.net`).
 */
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.lan', '.ts.net'];

/** The origins in `WEB_UI_ORIGIN`, comma-separated. A value that is no origin allows nothing. */
function webUiOrigins(env: NodeJS.ProcessEnv): string[] {
  return (env.WEB_UI_ORIGIN ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
    .flatMap(entry => {
      const url = URL.canParse(entry) ? new URL(entry) : undefined;
      if (url && /^https?:$/.test(url.protocol)) return [url.origin];
      getLog().warn(
        { value: entry, hint: 'Name each origin, such as https://ui.example.com; * is not taken.' },
        'web_ui_origin.ignored'
      );
      return [];
    });
}

/** A `Host` value as a browser spells it in a URL, or undefined when it is no host. */
function parseHost(host: string, protocol = 'http:'): URL | undefined {
  const url = `${protocol}//${host}`;
  return URL.canParse(url) ? new URL(url) : undefined;
}

/**
 * Whether a stranger cannot own the name `host`: an IP address, a name without a dot, a private
 * suffix, this machine's own name, or the name of a configured origin.
 */
function isKnownHost(host: string, configured: readonly string[]): boolean {
  const name = parseHost(host)?.hostname.replace(/\.$/, '');
  if (!name) return false;
  if (isIP(name.replace(/^\[|\]$/g, '')) !== 0 || !name.includes('.')) return true;
  return (
    PRIVATE_SUFFIXES.some(suffix => name.endsWith(suffix)) ||
    name === machineName().toLowerCase() ||
    configured.some(origin => new URL(origin).hostname === name)
  );
}

/** Whether the page at `origin` was itself served under `host`. */
function isSameHost(origin: string, host: string): boolean {
  if (!URL.canParse(origin)) return false; // `null`: a sandboxed frame or a local file.
  const page = new URL(origin);
  return page.host !== '' && page.host === parseHost(host, page.protocol)?.host;
}

type Refused = { by: 'host' | 'origin'; message: string };

const OTHER_SITE: Refused = {
  by: 'origin',
  message:
    'Refused: this request comes from another website. To allow that website, set WEB_UI_ORIGIN to its origin (such as https://ui.example.com) and restart Archon.',
};
const UNKNOWN_HOST: Refused = {
  by: 'host',
  message:
    'Refused: Archon does not know the host name in this address. Use localhost or the IP address, or set ARCHON_PUBLIC_URL to the public https URL, or WEB_UI_ORIGIN to this http origin, and restart Archon.',
};

/** Why the request may not reach a route, or undefined when it may. */
function refusalOf(c: Context, allowed: readonly string[]): Refused | undefined {
  const origin = c.req.header('origin');
  if (origin !== undefined && allowed.includes(origin)) return undefined;
  const read = c.req.method === 'GET' || c.req.method === 'HEAD';
  const site = c.req.header('sec-fetch-site');
  if (site !== undefined) {
    // Following a link to the console: the browser shows the answer to the person, not the site.
    const link = read && c.req.header('sec-fetch-mode') === 'navigate';
    return link || site === 'same-origin' || site === 'none' ? undefined : OTHER_SITE;
  }
  // A POST without an `Origin` is from no browser.
  if (origin === undefined && !read) return undefined;
  const host = c.req.header('host') ?? new URL(c.req.url).host;
  if (!isKnownHost(host, allowed)) return UNKNOWN_HOST;
  return origin === undefined || isSameHost(origin, host) ? undefined : OTHER_SITE;
}

/**
 * Paths any site may call. `/mcp`, OAuth and webhooks check a token or a signature on every
 * request, and a hosted MCP client may run in a browser; health is public for monitors, which
 * use whatever name they were given.
 */
function isOpenPath(path: string): boolean {
  return (
    isMcpPath(path) ||
    isOAuthProviderPath(path) ||
    path.startsWith('/.well-known/oauth-') ||
    path.startsWith('/webhooks/') ||
    path === '/api/health'
  );
}

/** Put the check, and CORS for the origins it allows, in front of every route added after it. */
export function guardRequestOrigin(app: OpenAPIHono, env: NodeJS.ProcessEnv = process.env): void {
  const publicOrigin = publicUrl(env)?.origin;
  const allowed = [...(publicOrigin ? [publicOrigin] : []), ...webUiOrigins(env)];
  app.use('*', async (c, next) => {
    if (isOpenPath(c.req.path)) return next();
    const refused = refusalOf(c, allowed);
    // A page that attacks holds no token, and a token that is not live is refused by the gate.
    if (refused === undefined || (await bearerOf(c)).kind === 'operator') return next();
    getLog().warn(
      {
        by: refused.by,
        method: c.req.method,
        path: c.req.path,
        host: c.req.header('host')?.slice(0, 200),
        origin: c.req.header('origin')?.slice(0, 200),
      },
      'request_origin.refused'
    );
    return apiError(c, 403, refused.message);
  });
  app.use('/api/*', cors({ origin: allowed }));
}
