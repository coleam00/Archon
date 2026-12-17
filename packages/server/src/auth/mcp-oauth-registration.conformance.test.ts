/**
 * How a hosted MCP client gets a client id Archon accepts: by Client ID Metadata Document (an
 * https client id whose document the server fetches and validates) or by dynamic client
 * registration, and how an unused DCR client expires. Served by a real Better Auth instance with
 * buildAuth's own options and a memory adapter in place of PostgreSQL, as in
 * mcp-oauth-tokens.conformance.test.ts. The CIMD transport is replaced by a fixture map, so no
 * request leaves the process; mcp-oauth-cimd-transport.test.ts covers the real transport.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { AuthInstance } from './instance';

// Taken before the mocks below replace the modules.
const realModule = await import('better-auth');
const realBetterAuth = realModule.betterAuth;
const { memoryAdapter } = await import('better-auth/adapters/memory');

const tables: Record<string, Record<string, unknown>[]> = {
  remote_agent_auth_user: [],
  remote_agent_auth_session: [],
  remote_agent_auth_account: [],
  remote_agent_auth_verification: [],
  remote_agent_auth_oauth_client: [],
  remote_agent_auth_oauth_resource: [],
  remote_agent_auth_oauth_client_resource: [],
  remote_agent_auth_oauth_refresh_token: [],
  remote_agent_auth_oauth_access_token: [],
  remote_agent_auth_oauth_consent: [],
  remote_agent_auth_oauth_client_assertion: [],
};

mock.module('better-auth', () => ({
  ...realModule,
  betterAuth: (options: Parameters<typeof realBetterAuth>[0]) =>
    realBetterAuth({ ...options, database: memoryAdapter(tables) }),
}));

/** What the fixture transport answers per URL, and every URL it was asked for. */
const documents = new Map<string, () => Response>();
const fetched: string[] = [];
mock.module('@better-auth/cimd/node', () => ({
  fetchClientMetadataResource: async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    fetched.push(url);
    const answer = documents.get(url);
    return answer ? answer() : new Response('not found', { status: 404 });
  },
}));

const PUBLIC = 'https://archon.example.com';
const ISSUER = `${PUBLIC}/api/auth`;
const RESOURCE = `${PUBLIC}/mcp`;
const ENV_KEYS = [
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'ARCHON_PUBLIC_URL',
  'ARCHON_AUTH_OPEN_SIGNUP',
] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

let app: OpenAPIHono;
let adapter: Awaited<AuthInstance['$context']>['adapter'];
let expiry: typeof import('./mcp-oauth-client-expiry');

beforeAll(async () => {
  process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:9/never';
  process.env.BETTER_AUTH_SECRET = 'a-secure-better-auth-secret-with-32-characters';
  process.env.ARCHON_PUBLIC_URL = PUBLIC;
  process.env.ARCHON_AUTH_OPEN_SIGNUP = 'true';
  expiry = await import('./mcp-oauth-client-expiry');
  const { mountWebAuth } = await import('../server-routes');
  const { getAuth, resetAuthForTest } = await import('./instance');
  resetAuthForTest();
  const auth = getAuth();
  if (!auth) throw new Error('auth was not built');
  app = new OpenAPIHono();
  mountWebAuth(app);
  adapter = (await auth.$context).adapter;
  // The provider seeds the resource row on first use; a client's resource link needs it.
  await fetch_(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`);
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function fetch_(url: string, init?: RequestInit): Promise<Response> {
  return Promise.resolve(app.request(url, init));
}

/** A valid MCP 2026-07-28 metadata document for `clientId`, served as JSON. */
function serveDocument(clientId: string, overrides: Record<string, unknown> = {}): void {
  const body = JSON.stringify({
    client_id: clientId,
    client_name: 'Hosted Client',
    redirect_uris: ['https://client.example/callback'],
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    ...overrides,
  });
  documents.set(
    clientId,
    () => new Response(body, { headers: { 'Content-Type': 'application/json' } })
  );
}

async function signIn(email: string): Promise<string> {
  const res = await fetch_(`${ISSUER}/sign-up/email`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'long-enough-password', name: email }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: Buffer.from(new Uint8Array(digest)).toString('base64url') };
}

/**
 * An authorization request for `clientId`: where the server sent the browser, or the error it
 * answered with directly (a client it could not validate has no redirect URI to trust).
 */
async function authorize(
  clientId: string,
  redirectUri: string,
  { cookie, challenge }: { cookie?: string; challenge?: string } = {}
): Promise<{ location: URL | null; error: string | null }> {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: 'operator:read operator:write offline_access',
    state: 'state-1',
    code_challenge: challenge ?? (await pkce()).challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
  });
  const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  const location = res.headers.get('location');
  if (location) {
    const url = new URL(location, PUBLIC);
    return { location: url, error: url.searchParams.get('error') };
  }
  return { location: null, error: ((await res.json()) as { error: string }).error };
}

/** The client id was refused, never sent on to sign-in. */
function expectRefused({ error }: { error: string | null }): void {
  expect(error).toBe('invalid_client');
}

function clientRow(clientId: string): Record<string, unknown> | undefined {
  return tables.remote_agent_auth_oauth_client.find(row => row.clientId === clientId);
}

describe('a client id that is an https URL is resolved by its metadata document', () => {
  test('a valid document admits the client to sign-in and stores it as a CIMD client', async () => {
    const clientId = 'https://client.example/oauth.json';
    serveDocument(clientId);
    const { location } = await authorize(clientId, 'https://client.example/callback');
    expect(location?.pathname).toBe('/login');
    expect(clientRow(clientId)).toMatchObject({ clientDiscoveryId: 'cimd', name: 'Hosted Client' });
  });

  test('a document that names another client id is refused and stores nothing', async () => {
    const clientId = 'https://client.example/mismatch.json';
    serveDocument(clientId, { client_id: 'https://client.example/other.json' });
    expectRefused(await authorize(clientId, 'https://client.example/callback'));
    expect(fetched).toContain(clientId);
    expect(clientRow(clientId)).toBeUndefined();
  });

  test('a fetch answered with a redirect is refused, and the redirect is not followed', async () => {
    const clientId = 'https://client.example/moved.json';
    serveDocument('https://client.example/elsewhere.json');
    documents.set(
      clientId,
      () =>
        new Response(null, {
          status: 302,
          headers: { Location: 'https://client.example/elsewhere.json' },
        })
    );
    expectRefused(await authorize(clientId, 'https://client.example/callback'));
    expect(fetched).toContain(clientId);
    expect(fetched).not.toContain('https://client.example/elsewhere.json');
    expect(clientRow(clientId)).toBeUndefined();
  });

  test('an oversized document is refused', async () => {
    const clientId = 'https://client.example/large.json';
    serveDocument(clientId, { client_uri: `https://client.example/${'a'.repeat(6 * 1024)}` });
    expectRefused(await authorize(clientId, 'https://client.example/callback'));
    expect(fetched).toContain(clientId);
    expect(clientRow(clientId)).toBeUndefined();
  });

  test('a client id on a private, link-local or unique-local address is refused without a fetch', async () => {
    for (const clientId of [
      'https://10.0.0.1/c.json',
      'https://169.254.169.254/c.json',
      'https://[fd00::1]/c.json',
    ]) {
      expectRefused(await authorize(clientId, 'https://client.example/callback'));
      expect(fetched).not.toContain(clientId);
    }
  });

  test('a redirect URI must match the document exactly', async () => {
    const clientId = 'https://client.example/exact.json';
    serveDocument(clientId);
    for (const redirectUri of [
      'https://client.example/callback/',
      'https://client.example/callback?x=1',
    ]) {
      const { location, error } = await authorize(clientId, redirectUri);
      expect(location?.pathname).not.toBe('/login');
      expect(error).toBe('invalid_redirect');
    }
  });

  test('an unknown client id that is not a URL is refused, never treated as anonymous', async () => {
    expectRefused(await authorize('no-such-client', 'https://client.example/callback'));
  });
});

describe('dynamic client registration', () => {
  async function register(body: Record<string, unknown>): Promise<Response> {
    return fetch_(`${ISSUER}/oauth2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  test('a public client registers, signs a person in and exchanges its code for tokens', async () => {
    const redirectUri = 'https://dcr.example/callback';
    const res = await register({
      client_name: 'DCR Client',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    });
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    const clientId = String(client.client_id);
    expect(() => new URL(clientId)).toThrow();
    expect(client).not.toHaveProperty('client_secret');
    expect(clientRow(clientId)?.clientDiscoveryId ?? null).toBeNull();

    const cookie = await signIn('dcr@example.test');
    const { verifier, challenge } = await pkce();
    const consent = (await authorize(clientId, redirectUri, { cookie, challenge })).location;
    if (consent?.pathname !== '/oauth/consent') throw new Error('not sent to consent');
    const accepted = await fetch_(`${ISSUER}/oauth2/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
    });
    const code = new URL(((await accepted.json()) as { url: string }).url).searchParams.get('code');
    const tokens = await fetch_(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: code ?? '',
        code_verifier: verifier,
        redirect_uri: redirectUri,
        resource: RESOURCE,
      }),
    });
    expect(tokens.status).toBe(200);
    const body = (await tokens.json()) as Record<string, unknown>;
    expect(String(body.access_token)).toStartWith('archon_at_');
  });

  test('a plain-http redirect on a non-loopback host is refused', async () => {
    const res = await register({
      redirect_uris: ['http://dcr.example/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(res.status).toBe(400);
  });
});

describe('an unused DCR client expires with its grants', () => {
  const DAY = 24 * 60 * 60 * 1000;

  async function seedClient(clientId: string, ageDays: number, discovery?: string) {
    const createdAt = new Date(Date.now() - ageDays * DAY);
    await adapter.create({
      model: 'oauthClient',
      data: {
        clientId,
        name: clientId,
        redirectUris: ['https://seed.example/callback'],
        tokenEndpointAuthMethod: 'none',
        grantTypes: ['authorization_code', 'refresh_token'],
        responseTypes: ['code'],
        requirePKCE: true,
        disabled: false,
        ...(discovery ? { clientDiscoveryId: discovery } : {}),
        createdAt,
        updatedAt: createdAt,
      },
    });
  }

  async function seedRefreshToken(clientId: string, expiresAt: Date, revoked?: Date) {
    await adapter.create({
      model: 'oauthRefreshToken',
      data: {
        token: `hash-${clientId}-${expiresAt.getTime()}`,
        clientId,
        userId: 'someone',
        scopes: ['operator:read'],
        createdAt: new Date(expiresAt.getTime() - 30 * DAY),
        expiresAt,
        ...(revoked ? { revoked } : {}),
      },
    });
  }

  test('the next OAuth request removes an expired client and every grant; live, fresh and CIMD clients stay', async () => {
    await seedClient('dcr-expired', 31);
    await seedRefreshToken('dcr-expired', new Date(Date.now() - DAY), new Date(Date.now() - DAY));
    await adapter.create({
      model: 'oauthConsent',
      data: {
        clientId: 'dcr-expired',
        userId: 'someone',
        scopes: ['operator:read'],
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    });
    await adapter.create({
      model: 'oauthClientResource',
      data: { clientId: 'dcr-expired', resourceId: RESOURCE, createdAt: new Date() },
    });
    await seedClient('dcr-live', 31);
    await seedRefreshToken('dcr-live', new Date(Date.now() + DAY));
    await seedClient('dcr-fresh', 1);
    await seedClient('https://old.example/cimd.json', 31, 'cimd');

    expectRefused(await authorize('dcr-expired', 'https://seed.example/callback'));

    expect(clientRow('dcr-expired')).toBeUndefined();
    for (const table of [
      'remote_agent_auth_oauth_refresh_token',
      'remote_agent_auth_oauth_consent',
      'remote_agent_auth_oauth_client_resource',
    ]) {
      expect({ table, rows: tables[table]?.filter(r => r.clientId === 'dcr-expired') }).toEqual({
        table,
        rows: [],
      });
    }
    for (const kept of ['dcr-live', 'dcr-fresh', 'https://old.example/cimd.json']) {
      expect({ kept, row: Boolean(clientRow(kept)) }).toEqual({ kept, row: true });
    }
  });

  test('removeExpiredDcrClients decides at the given instant', async () => {
    await seedClient('dcr-direct', 0);
    const justBefore = new Date(Date.now() + expiry.DCR_CLIENT_IDLE_MS - DAY);
    expect(await expiry.removeExpiredDcrClients(adapter, justBefore)).not.toContain('dcr-direct');
    const after = new Date(Date.now() + expiry.DCR_CLIENT_IDLE_MS + DAY);
    expect(await expiry.removeExpiredDcrClients(adapter, after)).toContain('dcr-direct');
    expect(clientRow('dcr-direct')).toBeUndefined();
  });
});
