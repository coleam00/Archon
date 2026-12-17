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
 * web login, and the JWT and OAuth-provider tables when MCP OAuth is on (./mcp-oauth). The
 * CANONICAL Archon user stays `remote_agent_users`; a Better Auth session is
 * mapped to it elsewhere via `findOrCreateUserByPlatformIdentity('web', …)`.
 *
 * Module-singleton pattern mirrors `registeredGitHubAppAuthProvider`.
 */
import { mcp } from '@better-auth/mcp';
import { betterAuth } from 'better-auth';
import type { BetterAuthPlugin, User } from 'better-auth';
import type { memoryAdapter } from 'better-auth/adapters/memory';
import { APIError } from 'better-auth/api';
import { jwt } from 'better-auth/plugins/jwt';
import { Pool } from 'pg';
import { createLogger } from '@archon/paths';
import { publicUrl } from '@archon/paths/public-url';
import { isWebAuthEnabled, parseAllowedEmails, isEmailAllowed, getSignupMode } from './config';
import { MCP_OAUTH_SCOPES, resolveMcpOAuth, type McpOAuth, type McpOAuthOn } from './mcp-oauth';

const log = createLogger('web-auth');

/** The configured Better Auth instance type (inferred — no hand-written shape). */
export type AuthInstance = ReturnType<typeof buildAuth>;

// `undefined` = not yet resolved; `null` = resolved-as-disabled. This lets a
// disabled install short-circuit without re-checking env on every request.
let cached: AuthInstance | null | undefined;

// The dedicated pg.Pool owned by the Better Auth instance, retained so
// closeAuth() can release it on shutdown. Null when web auth is disabled.
let authPool: Pool | null = null;

// Test-only stand-in for the pg.Pool (set through resetAuthForTest), so a test can
// serve a real instance without PostgreSQL: Better Auth checks the schema of its
// database before answering any request.
let testDatabase: ReturnType<typeof memoryAdapter> | undefined;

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
 * Better Auth's OAuth provider for hosted MCP clients. `jwt()` sets the issuer to the
 * public base URL; without it the issuer would be `<origin>/api/auth`. Client creation
 * is closed until client registration (issue 7943): `clientPrivileges` denies every
 * client CRUD call and dynamic registration stays off, so no client reaches the
 * consent page yet.
 *
 * Typed as `BetterAuthPlugin[]` on purpose: the plugins' own endpoint types reference
 * better-auth's nested zod (4.6, the workspace pins 4.4), which the exported
 * `AuthInstance` type could not name. Archon calls none of those endpoints through `api`.
 */
function mcpOAuthPlugins(oauth: McpOAuthOn): BetterAuthPlugin[] {
  return [
    jwt({
      jwt: { issuer: oauth.issuer },
      // The session JWT (`/token`, `set-auth-jwt`) is not part of OAuth; see disabledPaths.
      disableSettingJwtHeader: true,
      schema: { jwks: { modelName: 'remote_agent_auth_jwks' } },
    }),
    mcp({
      resource: oauth.resource,
      loginPage: '/login',
      // The consent route arrives with sign-in tokens (issue 7942).
      consentPage: '/oauth/consent',
      scopes: [...MCP_OAUTH_SCOPES],
      // No refresh_token yet: Better Auth issues one only for a grant holding offline_access,
      // which these scopes do not offer. Refresh arrives with sign-in tokens (issue 7942).
      grantTypes: ['authorization_code'],
      advertisedMetadata: { token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] },
      clientPrivileges: () => false,
      schema: {
        oauthClient: { modelName: 'remote_agent_auth_oauth_client' },
        oauthResource: { modelName: 'remote_agent_auth_oauth_resource' },
        oauthClientResource: { modelName: 'remote_agent_auth_oauth_client_resource' },
        oauthRefreshToken: { modelName: 'remote_agent_auth_oauth_refresh_token' },
        oauthAccessToken: { modelName: 'remote_agent_auth_oauth_access_token' },
        oauthConsent: { modelName: 'remote_agent_auth_oauth_consent' },
        oauthClientAssertion: { modelName: 'remote_agent_auth_oauth_client_assertion' },
      },
    }),
  ];
}

// Better Auth makes Auth<Options> invariant, so an explicit broad return type
// loses this instance's concrete options and is not assignable to cached.
function buildAuth(env: NodeJS.ProcessEnv) {
  // isWebAuthEnabled guarantees both are present; locals avoid `!` assertions.
  const connectionString = env.DATABASE_URL ?? '';
  const secret = env.BETTER_AUTH_SECRET ?? '';
  // The public URL's origin is trusted, not made Better Auth's baseURL: a fixed baseURL
  // would refuse a browser on localhost or another origin. baseURL stays inferred from each
  // request, as for an install without a public URL. startServer has already refused a bad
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
  let database: Pool | ReturnType<typeof memoryAdapter> | undefined = testDatabase;
  if (!database) {
    authPool = new Pool({ connectionString, max: 5 });
    database = authPool;
  }

  const auth = betterAuth({
    database,
    secret,
    ...(trustedOrigins.length ? { trustedOrigins } : {}),
    ...(secureCookies ? { advanced: { useSecureCookies: true } } : {}),
    // requireEmailVerification defaults false → simple flow, no email sender.
    // disableSignUp closes self-serve registration when the posture is
    // `disabled` (no allowlist + no ARCHON_AUTH_OPEN_SIGNUP=true). The allowlist
    // hook below is the belt-and-suspenders for `allowlist` mode.
    emailAndPassword: { enabled: true, disableSignUp: signupDisabled },
    user: { modelName: 'remote_agent_auth_user' },
    session: { modelName: 'remote_agent_auth_session' },
    account: { modelName: 'remote_agent_auth_account' },
    verification: { modelName: 'remote_agent_auth_verification' },
    ...(oauth.kind === 'on' ? { plugins: mcpOAuthPlugins(oauth), disabledPaths: ['/token'] } : {}),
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

/**
 * Test-only: clear the cached instance so env changes take effect. `database` replaces
 * the pg.Pool for the next build.
 */
export function resetAuthForTest(database?: ReturnType<typeof memoryAdapter>): void {
  cached = undefined;
  authPool = null;
  testDatabase = database;
  mcpOAuth = { kind: 'off', reason: 'no_web_login' };
}
