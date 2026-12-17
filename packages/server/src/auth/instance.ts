/**
 * Better Auth instance (lazy singleton).
 *
 * `getAuth()` returns a configured Better Auth instance when web auth is enabled
 * (see ./config `isWebAuthEnabled`), otherwise `null`. The instance owns its own
 * small pg.Pool — Better Auth needs a raw `pg.Pool`, whereas core's `pool`
 * export is a thin query shim, not a real pool. Keeping a dedicated pool also
 * keeps the auth module self-contained.
 *
 * Better Auth owns four tables, renamed to the `remote_agent_auth_*` prefix via
 * `modelName` so they sit alongside Archon's other `remote_agent_*` tables. The
 * CANONICAL Archon user stays `remote_agent_users`; a Better Auth session is
 * mapped to it elsewhere via `findOrCreateUserByPlatformIdentity('web', …)`.
 *
 * Module-singleton pattern mirrors `registeredGitHubAppAuthProvider`.
 */
import { betterAuth } from 'better-auth';
import type { User } from 'better-auth';
import { APIError } from 'better-auth/api';
import { Pool } from 'pg';
import { createLogger } from '@archon/paths';
import { publicUrl } from '@archon/paths/public-url';
import { isWebAuthEnabled, parseAllowedEmails, isEmailAllowed, getSignupMode } from './config';

const log = createLogger('web-auth');

/** The configured Better Auth instance type (inferred — no hand-written shape). */
export type AuthInstance = ReturnType<typeof buildAuth>;

// `undefined` = not yet resolved; `null` = resolved-as-disabled. This lets a
// disabled install short-circuit without re-checking env on every request.
let cached: AuthInstance | null | undefined;

// The dedicated pg.Pool owned by the Better Auth instance, retained so
// closeAuth() can release it on shutdown. Null when web auth is disabled.
let authPool: Pool | null = null;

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

// Better Auth 1.6 makes Auth<Options> invariant, so an explicit broad return
// type loses this instance's concrete options and is not assignable to cached.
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

  // Dedicated small pool; Better Auth requires a real pg.Pool. Retained at module
  // scope so closeAuth() can end it on shutdown.
  authPool = new Pool({ connectionString, max: 5 });

  return betterAuth({
    database: authPool,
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
}
