/**
 * Better Auth instance (lazy singleton).
 *
 * `getAuth()` returns a configured Better Auth instance when web auth is enabled
 * (see ./config `isWebAuthEnabled`), otherwise `null`. The instance owns its own
 * small pg.Pool — Better Auth needs a raw `pg.Pool`, whereas core's `pool`
 * export is a thin query shim, not a real pool. Keeping a dedicated pool also
 * keeps the auth module self-contained.
 *
 * Better Auth owns its tables, renamed to the `remote_agent_auth_*` prefix via
 * `modelName` so they sit alongside Archon's other `remote_agent_*` tables: four for
 * web login, and the OAuth-provider tables when MCP OAuth is on (./mcp-oauth). The
 * CANONICAL Archon user stays `remote_agent_users`; a Better Auth session is
 * mapped to it elsewhere via `findOrCreateUserByPlatformIdentity('web', …)`.
 *
 * Module-singleton pattern mirrors `registeredGitHubAppAuthProvider`.
 */
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp } from '@better-auth/mcp';
import { getOAuthProviderApi, type ActiveAccessTokenPayload } from '@better-auth/oauth-provider';
import { betterAuth } from 'better-auth';
import type { BetterAuthPlugin, User } from 'better-auth';
import { APIError, createAuthEndpoint, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { Pool } from 'pg';
import { z } from 'zod';
import { endRevokedOAuthGrants } from '@archon/core/db/oauth-grants';
import { onDroppedConnection } from '@archon/core/db/postgres-pool';
import { createLogger } from '@archon/paths';
import { publicUrl } from '@archon/paths/public-url';
import { isWebAuthEnabled, parseAllowedEmails, isEmailAllowed, getSignupMode } from './config';
import {
  MCP_OAUTH_SCOPES,
  MCP_OAUTH_TOKEN_AUTH_METHODS,
  MCP_OAUTH_TOKEN_PREFIX,
  mcpTokenHash,
  resolveMcpOAuth,
  type McpOAuth,
  type McpOAuthOn,
  type McpOAuthTokenAuthMethod,
} from './mcp-oauth';
import { mcpOAuthClientExpiry } from './mcp-oauth-client-expiry';
import { withLoggedFetchFailure } from './mcp-oauth-refusals';
import { CLIENT_ADDRESS_HEADER } from './client-address';

const log = createLogger('web-auth');

/** The configured Better Auth instance type (inferred — no hand-written shape). */
export type AuthInstance = ReturnType<typeof buildAuth>;

// `undefined` = not yet resolved; `null` = resolved-as-disabled. This lets a
// disabled install short-circuit without re-checking env on every request.
let cached: AuthInstance | null | undefined;

// The dedicated pg.Pool owned by the Better Auth instance, retained so
// closeAuth() can release it on shutdown. Null when web auth is disabled.
let authPool: Pool | null = null;

// The MCP OAuth resolution the built instance was configured with.
let mcpOAuth: McpOAuth = { kind: 'off', reason: 'no_web_login' };

/**
 * Resolve the singleton Better Auth instance, or `null` when web auth is
 * disabled. Safe to call on every request — construction happens at most once.
 *
 * A construction failure (e.g. a malformed DATABASE_URL) is logged and cached as
 * `null` so it surfaces as a clear log line and a disabled auth surface, rather
 * than throwing into the request path where the soft seam would swallow it as a
 * generic "session resolve failed".
 */
export function getAuth(env: NodeJS.ProcessEnv = process.env): AuthInstance | null {
  if (cached !== undefined) return cached;
  if (!isWebAuthEnabled(env)) {
    cached = null;
    return cached;
  }
  try {
    cached = buildAuth(env);
    log.info('web_auth.instance_built');
  } catch (err) {
    log.error(
      { err: err as Error },
      'web_auth.instance_build_failed — web auth will be unavailable'
    );
    cached = null;
  }
  return cached;
}

/**
 * Whether `/mcp` offers OAuth sign-in, as the built instance serves it. Off with
 * `no_web_login` when there is no instance, including one that failed to build, so
 * nothing is advertised that no handler serves.
 */
export function getMcpOAuth(): McpOAuth {
  return getAuth() ? mcpOAuth : { kind: 'off', reason: 'no_web_login' };
}

/**
 * Better Auth's OAuth provider for hosted MCP clients, with the two ways a client gets a client id,
 * and the endpoint that checks its access tokens for the bearer lookup. Tokens are opaque and
 * stored hashed (`disableJwtPlugin`), so the issuer is Better Auth's base, `<public URL>/api/auth`.
 *
 * - CIMD (preferred by MCP 2026-07-28): every https client id is resolved by fetching its
 *   metadata document through `@better-auth/cimd/node`'s transport, which resolves DNS once,
 *   refuses any address that is not public-routable, pins the connection to the vetted address
 *   and never follows a redirect; the plugin caps the document at 5 KB and the fetch at 5 s, and
 *   checks that the document names that client id.
 * - DCR: unauthenticated `/oauth2/register`, limited to 5 per minute per client address and to
 *   the advertised auth methods (`archonMcpOAuthPlugin`); such a client expires when unused, and
 *   never-used ones are capped (./mcp-oauth-client-expiry).
 *
 * A client id neither resolves is refused (`invalid_client`), never treated as anonymous.
 *
 * The provider is typed as `BetterAuthPlugin` on purpose: its endpoint types reference
 * better-auth's nested zod (4.6, the workspace pins 4.4), which the exported `AuthInstance` type
 * could not name. Archon calls none of them through `api`. The token check is typed precisely,
 * so `verifyMcpAccessToken` calls it through `api`.
 */
function mcpOAuthPlugins(
  oauth: McpOAuthOn
): [
  BetterAuthPlugin,
  BetterAuthPlugin,
  ReturnType<typeof mcpOAuthClientExpiry>,
  ReturnType<typeof archonMcpOAuthPlugin>,
] {
  const provider = mcp({
    resource: oauth.resource,
    loginPage: '/login',
    consentPage: '/oauth/consent',
    disableJwtPlugin: true,
    // Client secrets are encrypted with BETTER_AUTH_SECRET, the provider's default here: with
    // `disableJwtPlugin` it refuses to hash them.
    storeTokens: { hash: async token => mcpTokenHash(token) },
    prefix: MCP_OAUTH_TOKEN_PREFIX,
    // A refresh token is issued only to a grant holding offline_access.
    scopes: [...MCP_OAUTH_SCOPES, 'offline_access'],
    grantTypes: ['authorization_code', 'refresh_token'],
    // Every refresh rotates, and an old refresh token fails at once.
    refreshTokenReuseInterval: 0,
    advertisedMetadata: {
      token_endpoint_auth_methods_supported: [...MCP_OAUTH_TOKEN_AUTH_METHODS],
    },
    // No session-backed client CRUD: a client is created only by CIMD discovery (which stamps
    // `clientDiscoveryId`) or by unauthenticated DCR. The DCR expiry rule reads a client without
    // `clientDiscoveryId` as a DCR registration, so it depends on this.
    clientPrivileges: () => false,
    allowDynamicClientRegistration: true,
    allowUnauthenticatedClientRegistration: true,
    // Clients on a person's own machine often omit `application_type`; the provider's default,
    // `web`, refuses their http loopback redirect.
    clientRegistrationDefaultApplicationType: 'infer',
    schema: {
      oauthClient: { modelName: 'remote_agent_auth_oauth_client' },
      oauthResource: { modelName: 'remote_agent_auth_oauth_resource' },
      oauthClientResource: { modelName: 'remote_agent_auth_oauth_client_resource' },
      oauthRefreshToken: { modelName: 'remote_agent_auth_oauth_refresh_token' },
      oauthAccessToken: { modelName: 'remote_agent_auth_oauth_access_token' },
      oauthConsent: { modelName: 'remote_agent_auth_oauth_consent' },
      oauthClientAssertion: { modelName: 'remote_agent_auth_oauth_client_assertion' },
    },
  });
  const providerPlugin: BetterAuthPlugin = provider;
  const cimdPlugin: BetterAuthPlugin = cimd({
    fetchClientMetadataResource: withLoggedFetchFailure(fetchClientMetadataResource),
    metadataProfile: 'mcp-2026-07-28',
  });
  return [
    providerPlugin,
    cimdPlugin,
    mcpOAuthClientExpiry(),
    archonMcpOAuthPlugin(provider.options, oauth.issuer),
  ];
}

/**
 * What Archon adds to the provider.
 * - `verifyMcpAccessToken`: the server-only endpoint behind `verifyMcpAccessToken`, never
 *   reachable over HTTP. The provider's own validator decides whether a token is active (hash
 *   lookup, expiry, revocation, disabled client, ended session, audience), so that rule keeps
 *   one owner. It is given the stored hash in the token's place, and told not to hash it again,
 *   because a webhook subscription keeps only the hash of the token that made it.
 * - A before-hook on `/oauth2/register` that holds DCR to `MCP_OAUTH_TOKEN_AUTH_METHODS`. The
 *   provider's `advertisedMetadata` changes only the document: registration still defaults an
 *   omitted method to `client_secret_basic` and accepts every method the provider implements,
 *   and no option narrows either.
 * - A before-hook on any request whose body carries the signed `oauth_query`, the provider's own
 *   test for one that resumes a client's authorization, such as a sign-in or sign-up. The
 *   provider takes `iss` from the base URL, which is inferred from the forwarded request, so the
 *   hook sets it to the published issuer. `forMcpOAuth` cannot move such a request instead:
 *   Better Auth trusts the request's own origin, so a browser on localhost would be refused. By
 *   the time a hook runs, the trusted origins are settled.
 * - An after-hook on `/oauth2/revoke` (RFC 7009), for two gaps in the provider:
 *   - When a client revokes its refresh token, the provider revokes only that token and the
 *     access tokens issued from it, while RFC 7009 §2.1 ends the grant. The hook ends it through
 *     the grant store (`endRevokedOAuthGrants`), which owns what ending a grant means. The sweep
 *     is idempotent, so it runs whatever the provider answered.
 *   - RFC 7009 §2.2 answers 200 for a token the server does not hold (unknown, already revoked,
 *     or another client's). The provider means to: its revocation turns every 400 raised past the
 *     client check into 200, but compares `error.name` (always `APIError`) to `BAD_REQUEST`, so
 *     an unknown token reaches the client as 400 `invalid_request`. That code is raised past the
 *     client check only for a token it could not revoke, and before it only when the request
 *     carried no token, so the hook answers 200 when a token was sent.
 */
function archonMcpOAuthPlugin(providerOptions: ReturnType<typeof mcp>['options'], issuer: string) {
  return {
    id: 'archon-mcp-oauth',
    endpoints: {
      verifyMcpAccessToken: createAuthEndpoint(
        '/archon/mcp-access-token',
        {
          method: 'POST',
          body: z.object({ tokenHash: z.string() }),
          metadata: { SERVER_ONLY: true },
        },
        async ctx =>
          getOAuthProviderApi(ctx, {
            ...providerOptions,
            storeTokens: { hash: async hash => hash },
          }).requireActiveAccessToken(
            `${MCP_OAUTH_TOKEN_PREFIX.opaqueAccessToken}${ctx.body.tokenHash}`
          )
      ),
    },
    hooks: {
      before: [
        {
          matcher: ctx => ctx.path === '/oauth2/register',
          handler: createAuthMiddleware(async ctx => {
            const requested: unknown = ctx.body?.token_endpoint_auth_method;
            if (requested === undefined) {
              const method: McpOAuthTokenAuthMethod = 'none';
              // Better Auth merges this into the request body; the other fields stay as sent.
              return { context: { body: { token_endpoint_auth_method: method } } };
            }
            if (!MCP_OAUTH_TOKEN_AUTH_METHODS.some(method => method === requested)) {
              throw new APIError('BAD_REQUEST', {
                error: 'invalid_client_metadata',
                error_description: `token_endpoint_auth_method must be one of: ${MCP_OAUTH_TOKEN_AUTH_METHODS.join(', ')}`,
              });
            }
            return undefined;
          }),
        },
        {
          matcher: ctx => Boolean(ctx.body?.oauth_query),
          // Better Auth merges the outer `context` into the request; the inner one is the auth
          // context the provider reads `baseURL` from.
          handler: createAuthMiddleware(async () => ({
            context: { context: { baseURL: issuer } },
          })),
        },
      ],
      after: [
        {
          matcher: ctx => ctx.path === '/oauth2/revoke',
          handler: createAuthMiddleware(async ctx => {
            const ended = await endRevokedOAuthGrants();
            if (ended > 0) log.info({ ended }, 'mcp_oauth.grants_ended_by_revocation');
            const answered = ctx.context.returned;
            const sent: unknown = ctx.body?.token;
            if (
              isAPIError(answered) &&
              answered.body?.error === 'invalid_request' &&
              typeof sent === 'string' &&
              sent.length > 0
            )
              return new Response(null, { status: 200 });
            return undefined;
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
}

/**
 * The claims of the active MCP access token with this hash (`mcpTokenHash`), or null when it is
 * unknown, expired, revoked, its client is disabled or its session has ended. Throws when the
 * store could not answer. Null without OAuth. Neither the token nor its hash is ever logged.
 */
export async function verifyMcpAccessToken(
  tokenHash: string
): Promise<ActiveAccessTokenPayload | null> {
  const auth = getAuth();
  if (!auth || mcpOAuth.kind === 'off') return null;
  try {
    return await auth.api.verifyMcpAccessToken({ body: { tokenHash } });
  } catch (err) {
    // The provider's answer for every inactive or unknown token; anything else is a failure.
    if (isAPIError(err) && err.body?.error === 'invalid_token') return null;
    throw err;
  }
}

/**
 * The name and email a web person signed up with, by their Better Auth id: what the OAuth bearer
 * path names their canonical user with, since a person can sign up and consent inside a hosted
 * client's connect flow without any request that maps them as a session does. Null without web
 * login or for an unknown id. Neither value is logged.
 */
export async function webPersonOf(
  betterAuthUserId: string
): Promise<{ name: string; email: string } | null> {
  const auth = getAuth();
  if (!auth) return null;
  const person = await (await auth.$context).internalAdapter.findUserById(betterAuthUserId);
  return person && { name: person.name, email: person.email };
}

// Better Auth makes Auth<Options> invariant, so an explicit broad return type
// loses this instance's concrete options and is not assignable to cached.
function buildAuth(env: NodeJS.ProcessEnv) {
  // isWebAuthEnabled guarantees both are present; locals avoid `!` assertions.
  const connectionString = env.DATABASE_URL ?? '';
  const secret = env.BETTER_AUTH_SECRET ?? '';
  // The public URL's origin is trusted, not made Better Auth's baseURL: a fixed baseURL
  // would refuse a browser on localhost or another origin. baseURL stays inferred from each
  // request, as for an install without a public URL, except where a request resumes an MCP
  // client's authorization (archonMcpOAuthPlugin). startServer has already refused a bad
  // ARCHON_PUBLIC_URL.
  const publicOrigin = publicUrl(env)?.origin;
  // A public https URL makes session cookies Secure, as BETTER_AUTH_URL=https did: a
  // browser never sends them over plain http. Browsers accept Secure cookies on
  // http://localhost, so login on the machine itself keeps working; http login by LAN
  // address does not, by the 2026-12-17 ruling on #7936.
  const secureCookies = publicOrigin?.startsWith('https://') === true;
  const trustedOrigins = [
    ...(publicOrigin ? [publicOrigin] : []),
    ...(env.BETTER_AUTH_TRUSTED_ORIGINS ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
  ];

  // The allowlist is static for this install — parse it once at construction
  // rather than on every signup.
  const allowedEmails = parseAllowedEmails(env);
  // Safe default: with no allowlist and no explicit open-signup flag, signup is
  // OFF (login only) rather than silently open on a reachable URL.
  const signupDisabled = getSignupMode(env) === 'disabled';
  const oauth = resolveMcpOAuth(env);

  // Dedicated small pool; Better Auth requires a real pg.Pool. Retained at module
  // scope so closeAuth() can end it on shutdown.
  authPool = new Pool({ connectionString, max: 5 });
  onDroppedConnection(authPool, err => {
    log.error({ err }, 'web_auth.postgres_pool_connection_failed');
  });

  const auth = betterAuth({
    database: authPool,
    secret,
    ...(trustedOrigins.length ? { trustedOrigins } : {}),
    // Better Auth's limiter, on whatever NODE_ENV says (its default is production only, which no
    // shipped image sets), for anonymous client registration alone: 5 a minute per client
    // address. Every other path is left unlimited, so web sign-in and the other OAuth endpoints
    // behave as before. The first matching key wins, so the catch-all comes last. Counts are in
    // process memory; an install is one process.
    rateLimit: {
      enabled: true,
      customRules: { '/oauth2/register': { window: 60, max: 5 }, '/**': false },
    },
    advanced: {
      // The address Archon resolved from the socket (./client-address), never a client header.
      ipAddress: { ipAddressHeaders: [CLIENT_ADDRESS_HEADER] },
      ...(secureCookies ? { useSecureCookies: true } : {}),
    },
    // requireEmailVerification defaults false → simple flow, no email sender.
    // disableSignUp closes self-serve registration when the posture is
    // `disabled` (no allowlist + no ARCHON_AUTH_OPEN_SIGNUP=true). The allowlist
    // hook below is the belt-and-suspenders for `allowlist` mode.
    emailAndPassword: { enabled: true, disableSignUp: signupDisabled },
    user: { modelName: 'remote_agent_auth_user' },
    session: { modelName: 'remote_agent_auth_session' },
    account: { modelName: 'remote_agent_auth_account' },
    verification: { modelName: 'remote_agent_auth_verification' },
    plugins: oauth.kind === 'on' ? mcpOAuthPlugins(oauth) : [],
    databaseHooks: {
      user: {
        create: {
          before: async (
            user: User & Record<string, unknown>
          ): Promise<{ data: User & Record<string, unknown> }> => {
            // Defense in depth: `disableSignUp` (set above from getSignupMode)
            // already blocks registration in `disabled` mode before this hook
            // runs — re-check here so the hook stays correct on its own if that
            // upstream enforcement ever changes.
            if (signupDisabled) {
              throw new APIError('FORBIDDEN', { message: 'Signup is disabled.' });
            }
            // Invite gate (`allowlist` mode): reject signups whose email is not on
            // the allowlist. Throwing APIError surfaces a clean 403 instead of a
            // generic 500. An empty allowlist makes isEmailAllowed() return true,
            // so this hook is a no-op in `open` mode — `disableSignUp` and the
            // posture above are what actually govern whether signup is permitted.
            if (!user.email) {
              throw new APIError('BAD_REQUEST', { message: 'Email is required.' });
            }
            if (!isEmailAllowed(user.email, allowedEmails)) {
              throw new APIError('FORBIDDEN', {
                message: 'This email is not on the invite allowlist.',
              });
            }
            return { data: user };
          },
        },
      },
    },
  });
  mcpOAuth = oauth;
  return auth;
}

/**
 * Release the Better Auth pg.Pool on graceful shutdown. No-op when web auth is
 * disabled (no pool was ever created).
 */
export async function closeAuth(): Promise<void> {
  if (authPool) {
    await authPool.end();
    authPool = null;
  }
}

/** Test-only: clear the cached instance so env changes take effect. */
export function resetAuthForTest(): void {
  cached = undefined;
  authPool = null;
  mcpOAuth = { kind: 'off', reason: 'no_web_login' };
}
