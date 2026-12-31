import { existsSync } from 'fs';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, IGitHubAppAuthProvider } from '@archon/core';
import { getSourceWebDistDir } from '@archon/paths';
import { parseBasePath } from './base-path';
import { guardRequestOrigin } from './request-origin';
import { serveWebUi } from './static-cache';
import type { WebAdapter } from './adapters/web';
import { type ApiRoutes, registerApiRoutes } from './routes/api';
import { appErrorHandler } from './routes/openapi-defaults';
import type { AppCommit } from './routes/schemas/system.schemas';
import type { AttentionRouter } from './services/attention-router';
import type { ItemTracker } from '@archon/adapters/item-tracker/item-tracker';
import type { WebPushDestination } from './services/web-push';
import { registerGithubWebhookRoute, registerWebhookSourceRoutes } from './routes/webhooks';
import type { WebhookSourcePluginHost } from '@archon/core/workflows/source-plugins';
import type { QueuedStartDrain } from '@archon/core/operations/queued-start-drain';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { getAuth, getMcpOAuth, getSignupMode, isArchonOwnedAuthPath } from './auth';
import { getConnInfo } from '@hono/bun';
import type { Context } from 'hono';
import { withClientAddress } from './auth/client-address';
import {
  asOAuthRateLimit,
  forMcpOAuth,
  isOAuthProviderPath,
  MCP_OAUTH_OFF_HINTS,
  type McpOAuth,
  oauthClientEndpoint,
  withoutWithheldMetadata,
} from './auth/mcp-oauth';
import { withLoggedRefusal } from './auth/mcp-oauth-refusals';
import { apiError } from './routes/api-route-kit';
import type { PlatformAdapters } from './platform-adapters';
import { operatorRoutes } from './services/operator-routes';
import { getLog } from './server-log';

export interface ServerRouteDeps {
  webAdapter: WebAdapter;
  lockManager: ConversationLockManager;
  activePlatforms: readonly string[];
  attention: {
    webPush: WebPushDestination;
    router: AttentionRouter;
    tracker: ItemTracker | undefined;
  };
  adapters: PlatformAdapters;
  /** Present whenever GitHub App credentials are configured, webhooks or not. */
  githubAppAuthProvider: IGitHubAppAuthProvider | null;
  webhookSources: Pick<WebhookSourcePluginHost, 'hasSource' | 'receive'>;
  /** Drain this server's resource-start host: a webhook receipt requests one without waiting. */
  drainQueuedStarts: () => Promise<QueuedStartDrain>;
  /** What the operator operations read on this server (`serverOperatorDeps`). */
  operatorDeps: OperatorDeps;
  webDistPath: string | undefined;
  commit: AppCommit | undefined;
}

/** Registers every HTTP route in precedence order; the SPA fallback comes last. */
export function registerServerRoutes(app: OpenAPIHono, deps: ServerRouteDeps): ApiRoutes {
  const { adapters } = deps;

  app.onError(appErrorHandler);

  // Before every route: a middleware does not cover a route registered ahead of it.
  guardRequestOrigin(app);
  mountWebAuth(app);

  // Register Web UI API routes
  const api = registerApiRoutes(
    app,
    deps.webAdapter,
    deps.lockManager,
    deps.activePlatforms,
    deps.attention,
    { githubAppAuth: deps.githubAppAuthProvider ?? undefined },
    deps.commit,
    { operator: operatorRoutes(deps.operatorDeps) }
  );

  // GitHub webhook endpoint
  if (adapters.github) {
    registerGithubWebhookRoute(app, adapters.github);
    getLog().info('github_webhook_registered');
  }
  // Always served: a source added while the server runs takes deliveries at once.
  registerWebhookSourceRoutes(app, deps.webhookSources, () => void deps.drainQueuedStarts());

  // Serve web UI static files in production
  if (process.env.NODE_ENV === 'production' || !process.env.WEB_UI_DEV) {
    // Without an explicit path this is a source checkout or the Docker image,
    // where the web UI is whatever `bun run build:web` produced. The resolved
    // path is absolute because CWD varies with `bun --filter`.
    const webDistPath = deps.webDistPath ?? getSourceWebDistDir();

    if (!existsSync(webDistPath)) {
      getLog().warn({ webDistPath }, 'web_dist_not_found');
    }

    serveWebUi(app, webDistPath, parseBasePath(process.env.ARCHON_BASE_PATH));
  }
  return api;
}

/**
 * Opt-in web auth (Better Auth). Mount the handler at /api/auth/* AFTER
 * app.onError and BEFORE registerApiRoutes (so it wins over the '*' SPA
 * fallback). getAuth() returns null when web auth is disabled — solo/SQLite
 * installs mount nothing and behave exactly as before.
 *
 * Better Auth's basePath is /api/auth, so its handler is a catch-all under
 * that prefix. Archon ALSO owns a few /api/auth/* routes (status + the GitHub
 * device flow) registered later in registerApiRoutes. To avoid shadowing
 * them, explicitly fall through (next()) for those Archon-owned paths so the
 * later route handlers run; everything else under /api/auth/* is Better Auth.
 * DELETE isn't registered here, so DELETE /api/auth/github is never
 * intercepted either. (Raw app.on, not registerOpenApiRoute: Better Auth is
 * an external handler serving its own non-OpenAPI surface, like the webhooks.)
 */
export function mountWebAuth(app: OpenAPIHono): void {
  mountMcpOAuthDiscovery(app);
  const webAuth = getAuth();
  if (!webAuth) return;
  // isArchonOwnedAuthPath (in ./auth/config) is the single source of truth for
  // which /api/auth/* paths fall through to Archon's own handlers vs. Better
  // Auth. A guard test asserts every Archon-registered /api/auth/* route is in
  // it, so adding a route without exempting it fails CI rather than 404ing live.
  const oauth = getMcpOAuth();
  app.on(['POST', 'GET'], '/api/auth/*', async (c, next) => {
    if (isArchonOwnedAuthPath(c.req.path)) return next();
    const request = forBetterAuth(c, oauth);
    if (oauth.kind === 'off') return webAuth.handler(request);
    const answer = async (asked: Request): Promise<Response> => {
      const response = await webAuth.handler(asked);
      // A refused registration, the only limited provider path, answers in OAuth's error shape.
      return isOAuthProviderPath(c.req.path) ? asOAuthRateLimit(response) : response;
    };
    const endpoint = oauthClientEndpoint(c.req.path);
    return endpoint ? withLoggedRefusal(endpoint, request, answer) : answer(request);
  });
  getLog().info('web_auth.handler_registered');
  // Safe-default signal: web auth is on but no allowlist + no open-signup flag
  // → self-serve registration is OFF. Surface it so an operator who meant to
  // invite teammates isn't silently locked out of signups.
  if (getSignupMode() === 'disabled') {
    getLog().warn(
      {
        hint: 'Set ARCHON_AUTH_ALLOWED_EMAILS to invite users, or ARCHON_AUTH_OPEN_SIGNUP=true for open signup.',
      },
      'web_auth.signup_disabled_no_allowlist'
    );
  }
}

/**
 * The OAuth discovery documents a hosted MCP client reads after `/mcp`'s 401: RFC 9728
 * protected-resource metadata for `/mcp` and RFC 8414 authorization-server metadata. Better
 * Auth's `mcp()` plugin serves both from its handler, less the fields Archon withholds
 * (`MCP_OAUTH_WITHHELD_METADATA`). The issuer is `<public>/api/auth`, so its document is at
 * the RFC 8414 path-inserted `/.well-known/oauth-authorization-server/api/auth`; the provider
 * also answers `/api/auth/.well-known/oauth-authorization-server`, mounted here too so both
 * get the same public issuer and withholding before the `/api/auth/*` catch-all. They are
 * public, and before the SPA fallback. Without OAuth they are not mounted, the log line says
 * why, and a client registration attempt is refused with that reason.
 */
function mountMcpOAuthDiscovery(app: OpenAPIHono): void {
  const webAuth = getAuth();
  const oauth = getMcpOAuth();
  if (!webAuth || oauth.kind === 'off') {
    const reason = oauth.kind === 'off' ? oauth.reason : 'no_web_login';
    getLog().info({ reason, hint: MCP_OAUTH_OFF_HINTS[reason] }, 'mcp_oauth.unavailable');
    // A client trying DCR learns why there is none, instead of a bare 404 from whatever
    // answers the path. Registered before the `/api/auth/*` catch-all.
    app.post('/api/auth/oauth2/register', c =>
      apiError(c, 404, `Client registration is unavailable. ${MCP_OAUTH_OFF_HINTS[reason]}`)
    );
    return;
  }
  // Hono answers HEAD through the GET route; the plugin sees the raw method.
  app.on(
    'GET',
    [
      '/.well-known/oauth-protected-resource/mcp',
      '/.well-known/oauth-authorization-server/api/auth',
      '/api/auth/.well-known/oauth-authorization-server',
    ],
    async c => withoutWithheldMetadata(await webAuth.handler(forBetterAuth(c, oauth)))
  );
  getLog().info({ issuer: oauth.issuer, resource: oauth.resource }, 'mcp_oauth.enabled');
}

/** The request as Better Auth must see it: on the public origin for OAuth, with its client address. */
function forBetterAuth(c: Context, oauth: McpOAuth): Request {
  return withClientAddress(forMcpOAuth(c.req.raw, oauth, c.req.path), peerAddress(c));
}

/**
 * The socket peer, from the Bun server `Bun.serve({ fetch: app.fetch })` passes as `c.env`. An
 * in-process `app.request` without that env (tests) has none.
 */
function peerAddress(c: Context): string | undefined {
  const env: unknown = c.env;
  if (typeof env !== 'object' || env === null || !('requestIP' in env)) return undefined;
  return getConnInfo(c).remote.address;
}
