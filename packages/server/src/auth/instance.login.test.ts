/**
 * Web login against a real Better Auth instance, built from buildAuth's own options with a
 * memory adapter in place of PostgreSQL (its unused pg.Pool never connects). instance.test.ts
 * checks the options handed to a mocked betterAuth; this file checks what they do to the
 * origin check and the session cookie. That a browser keeps a Secure cookie on
 * http://localhost and drops it on an http LAN address is a browser fact this file cannot
 * show; the pull request records a Chrome probe of it.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { CLIENT_ADDRESS_HEADER } from './client-address';

// Taken before the mock below replaces the module.
const realModule = await import('better-auth');
const realBetterAuth = realModule.betterAuth;
const { memoryAdapter } = await import('better-auth/adapters/memory');

type AuthOptions = Parameters<typeof realBetterAuth>[0];

mock.module('better-auth', () => ({
  ...realModule,
  betterAuth: (options: AuthOptions) =>
    realBetterAuth({
      ...options,
      // Better Auth skips its origin check under NODE_ENV=test; this file is about that check.
      advanced: { ...options.advanced, disableOriginCheck: false },
      database: memoryAdapter({
        remote_agent_auth_user: [],
        remote_agent_auth_session: [],
        remote_agent_auth_account: [],
        remote_agent_auth_verification: [],
        remote_agent_auth_oauth_resource: [],
      }),
    }),
}));
const { closeAuth, getAuth, resetAuthForTest } = await import('./instance');

const PUBLIC_ORIGIN = 'https://archon.example.test';

function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgresql://scratch.invalid/archon',
    BETTER_AUTH_SECRET: 'a-secure-better-auth-secret-with-32-characters',
    ARCHON_AUTH_OPEN_SIGNUP: 'true',
    ARCHON_PUBLIC_URL: `${PUBLIC_ORIGIN}/tools/archon`,
    ...overrides,
  };
}

// Each sign-up comes from its own address: Better Auth allows 3 per 10 s from one.
let signUps = 0;

/** Signs up through the handler as a browser on `origin` would, reaching the server at `url`. */
async function signUp(
  auth: NonNullable<ReturnType<typeof getAuth>>,
  origin: string,
  url: string
): Promise<Response> {
  return auth.handler(
    new Request(`${url}/api/auth/sign-up/email`, {
      method: 'POST',
      // A browser that already holds a cookie for the host, which makes Better Auth check Origin.
      headers: {
        'Content-Type': 'application/json',
        Origin: origin,
        Cookie: 'seen=1',
        [CLIENT_ADDRESS_HEADER]: `198.51.100.${++signUps}`,
      },
      body: JSON.stringify({
        email: 'person@example.test',
        password: 'long-enough-password',
        name: 'P',
      }),
    })
  );
}

beforeEach(() => resetAuthForTest());
afterEach(async () => {
  await closeAuth();
  resetAuthForTest();
});

function sessionCookie(res: Response): string {
  return res.headers.get('set-cookie') ?? '';
}

describe('web login with ARCHON_PUBLIC_URL set', () => {
  test('an https public URL makes the session cookie Secure, also for a browser on localhost', async () => {
    const auth = getAuth(env());
    if (!auth) throw new Error('auth was not built');
    const res = await signUp(auth, 'http://localhost:3090', 'http://localhost:3090');
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toContain('__Secure-better-auth.session_token=');
    expect(sessionCookie(res)).toContain('Secure');
  });

  test('a browser on the public URL signs in through a tunnel that forwards plain http', async () => {
    const auth = getAuth(env());
    if (!auth) throw new Error('auth was not built');
    const res = await signUp(auth, PUBLIC_ORIGIN, 'http://archon.example.test');
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toContain('__Secure-better-auth.session_token=');
  });

  test('an http loopback public URL keeps the cookie plain', async () => {
    const auth = getAuth(env({ ARCHON_PUBLIC_URL: 'http://localhost:3090' }));
    if (!auth) throw new Error('auth was not built');
    const res = await signUp(auth, 'http://localhost:3090', 'http://localhost:3090');
    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toContain('better-auth.session_token=');
    expect(sessionCookie(res)).not.toContain('__Secure-');
    expect(sessionCookie(res)).not.toContain('Secure');
  });

  test('another origin is still refused', async () => {
    const auth = getAuth(env());
    if (!auth) throw new Error('auth was not built');
    const res = await signUp(auth, 'https://elsewhere.example.test', 'http://192.168.1.10:3090');
    expect(res.status).toBe(403);
  });
});
