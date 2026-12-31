/**
 * How a hosted MCP client gets a client id Archon accepts: by Client ID Metadata Document (an
 * https client id whose document the server fetches and validates) or by dynamic client
 * registration, which auth methods registration accepts, how it is rate limited per client
 * address, and how DCR clients are removed: when unused for the idle period, and the oldest
 * never-used ones above the cap. Served by a real Better Auth instance with buildAuth's own
 * options and a memory adapter in place of PostgreSQL, as in
 * mcp-oauth-tokens.conformance.test.ts. Also what the server log says when a client is refused
 * (./mcp-oauth-refusals), and the issuer a sign-in that resumes a client's authorization names,
 * whatever address the proxy forwarded. The CIMD transport is replaced by a fixture map, so no
 * request leaves the process; mcp-oauth-cimd-transport.test.ts covers the real transport.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { captureOutput } from '@archon/paths/test-utils';
import { OpenAPIHono } from '@hono/zod-openapi';
import { createPrivateKeyJwtAuth } from '@modelcontextprotocol/client';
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
    realBetterAuth({
      ...options,
      database: memoryAdapter(tables),
      // Better Auth skips its origin check under the test runner unless this is set.
      advanced: { ...options.advanced, disableOriginCheck: false },
    }),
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
/** The signed-in half of a hosted client's flow, for the client `HOSTED`. */
let flow: ReturnType<typeof import('../test-support/mcp-oauth-flow').mcpOAuthFlow>;
const HOSTED = 'hosted-client';
const HOSTED_CALLBACK = 'https://client.example/callback';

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
  const { mcpOAuthFlow } = await import('../test-support/mcp-oauth-flow');
  flow = mcpOAuthFlow(app, { clientId: HOSTED });
  await flow.registerClient(auth, 'Hosted Client');
});

afterAll(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** `peer` is the socket address the Bun server would report; without one Better Auth sees none. */
function fetch_(url: string, init?: RequestInit, peer?: string): Promise<Response> {
  const env = peer ? { requestIP: () => ({ address: peer, family: 'IPv4', port: 1 }) } : undefined;
  return Promise.resolve(app.request(url, init, env));
}

// Better Auth's limiter keeps its counts per address for the whole test process, so every
// registration that is not about the limit comes from an address of its own.
let peers = 0;
function freshPeer(): string {
  return `198.51.100.${++peers}`;
}

const DCR_BODY = {
  client_name: 'DCR Client',
  redirect_uris: ['https://dcr.example/callback'],
  token_endpoint_auth_method: 'none',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
};

async function register(
  body: Record<string, unknown> = DCR_BODY,
  peer: string = freshPeer(),
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch_(
    `${ISSUER}/oauth2/register`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    peer
  );
}

/** A `private_key_jwt` client's key: the private JWK it signs with and the JWKS it registers. */
async function signingKey() {
  const { privateKey } = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await crypto.subtle.exportKey('jwk', privateKey);
  const { kty, crv, x, y } = privateJwk;
  return {
    privateJwk,
    jwks: { keys: [{ kty, crv, x, y, kid: 'key-1', alg: 'ES256', use: 'sig' }] },
  };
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

const SCOPE = 'operator:read offline_access';
const PASSWORD = 'long-enough-password';

/** The signed query an authorization of `HOSTED` hands to the page `path`. */
async function signedQuery(
  path: '/login' | '/oauth/consent',
  cookie?: string,
  state = 'state-1'
): Promise<string> {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: HOSTED,
    redirect_uri: HOSTED_CALLBACK,
    scope: SCOPE,
    state,
    code_challenge: (await pkce()).challenge,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    ...(cookie ? { prompt: 'consent' } : {}),
  });
  const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`, {
    headers: cookie ? { Cookie: cookie } : {},
  });
  const page = new URL(res.headers.get('location') ?? '', PUBLIC);
  expect(page.pathname).toBe(path);
  return page.search.slice(1);
}

/** POST `body` as the web page at `Origin` does, to the auth routes at `base`. */
function postJson(
  path: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
  base = ISSUER
): Promise<Response> {
  return fetch_(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: PUBLIC, ...headers },
    body: JSON.stringify(body),
  });
}

/** Runs `act` while the provider holds `HOSTED` as disabled. */
async function whileDisabled<T>(act: () => Promise<T>): Promise<T> {
  const row = clientRow(HOSTED);
  if (!row) throw new Error('the hosted client is not registered');
  row.disabled = true;
  try {
    return await act();
  } finally {
    row.disabled = false;
  }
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
  test.each(['none', 'client_secret_basic', 'client_secret_post'])(
    'a %s client registers, signs a person in and exchanges its code for tokens',
    async method => {
      const redirectUri = 'https://dcr.example/callback';
      const res = await register({ ...DCR_BODY, token_endpoint_auth_method: method });
      expect(res.status).toBe(201);
      const client = (await res.json()) as Record<string, unknown>;
      const clientId = String(client.client_id);
      expect(() => new URL(clientId)).toThrow();
      expect(client.token_endpoint_auth_method).toBe(method);
      expect('client_secret' in client).toBe(method !== 'none');
      const secret = String(client.client_secret);
      const row = clientRow(clientId);
      expect(row?.clientDiscoveryId ?? null).toBeNull();
      // The secret is shown once, in this answer; the store never holds it readable.
      expect(JSON.stringify(row)).not.toContain(secret);

      const cookie = await signIn(`dcr-${method}@example.test`);
      const { verifier, challenge } = await pkce();
      const consent = (await authorize(clientId, redirectUri, { cookie, challenge })).location;
      if (consent?.pathname !== '/oauth/consent') throw new Error('not sent to consent');
      const accepted = await fetch_(`${ISSUER}/oauth2/consent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: PUBLIC, Cookie: cookie },
        body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
      });
      const code = new URL(((await accepted.json()) as { url: string }).url).searchParams.get(
        'code'
      );
      const tokens = await fetch_(`${ISSUER}/oauth2/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          ...(method === 'client_secret_basic'
            ? { Authorization: `Basic ${btoa(`${clientId}:${secret}`)}` }
            : {}),
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: clientId,
          ...(method === 'client_secret_post' ? { client_secret: secret } : {}),
          code: code ?? '',
          code_verifier: verifier,
          redirect_uri: redirectUri,
          resource: RESOURCE,
        }),
      });
      expect(tokens.status).toBe(200);
      const body = (await tokens.json()) as Record<string, unknown>;
      expect(String(body.access_token)).toStartWith('archon_at_');
    }
  );

  test('a plain-http redirect on a non-loopback host is refused', async () => {
    const res = await register({
      redirect_uris: ['http://dcr.example/callback'],
      token_endpoint_auth_method: 'none',
    });
    expect(res.status).toBe(400);
  });

  test.each(['http://127.0.0.1:5000/cb', 'http://localhost:5000/cb', 'http://[::1]:5000/cb'])(
    'a client that names no application type can register %s and start a login',
    async redirectUri => {
      const res = await register({ ...DCR_BODY, redirect_uris: [redirectUri] });
      expect(res.status).toBe(201);
      const client = (await res.json()) as Record<string, unknown>;
      expect(client.application_type).toBe('native');
      const { location } = await authorize(String(client.client_id), redirectUri);
      expect(location?.pathname).toBe('/login');
    }
  );

  test('a client that names no application type and has only https redirects registers as web', async () => {
    const res = await register();
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ application_type: 'web' });
  });

  test.each([
    [
      'a loopback redirect of a client that says it is web',
      { application_type: 'web', redirect_uris: ['http://127.0.0.1:5000/cb'] },
    ],
    [
      'a remote plain-http redirect beside a loopback one',
      { redirect_uris: ['http://127.0.0.1:5000/cb', 'http://dcr.example/cb'] },
    ],
  ])('%s is refused', async (_, fields) => {
    const res = await register({ ...DCR_BODY, ...fields });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_redirect_uri' });
  });

  test('a registration that names no auth method gets an advertised one, without a secret', async () => {
    const { token_endpoint_auth_method: _, ...unnamed } = DCR_BODY;
    const res = await register(unnamed);
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    const served = await fetch_(`${PUBLIC}/.well-known/oauth-authorization-server/api/auth`);
    const metadata = (await served.json()) as { token_endpoint_auth_methods_supported: unknown[] };
    expect(metadata.token_endpoint_auth_methods_supported).toContain(
      client.token_endpoint_auth_method
    );
    expect(client).not.toHaveProperty('client_secret');
    // The rest of the request reaches the provider as sent.
    expect(client).toMatchObject({
      redirect_uris: unnamed.redirect_uris,
      grant_types: unnamed.grant_types,
    });
  });

  test('a registration that asks for a method outside the list is refused and stores nothing', async () => {
    const before = await dcrCount();
    const res = await register({ ...DCR_BODY, token_endpoint_auth_method: 'client_secret_jwt' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'invalid_client_metadata' });
    expect(await dcrCount()).toBe(before);
  });

  test('a private_key_jwt client registers with its public key and gets no secret', async () => {
    const { jwks } = await signingKey();
    const res = await register({
      ...DCR_BODY,
      token_endpoint_auth_method: 'private_key_jwt',
      jwks,
    });
    expect(res.status).toBe(201);
    const client = (await res.json()) as Record<string, unknown>;
    expect(client.token_endpoint_auth_method).toBe('private_key_jwt');
    expect(client).not.toHaveProperty('client_secret');
  });
});

describe('registration is limited per client address', () => {
  async function expectLimited(res: Response): Promise<void> {
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.error).toBe('temporarily_unavailable');
    expect(String(body.error_description)).toContain(
      `Try again in ${res.headers.get('Retry-After')} seconds`
    );
  }

  test('a sixth registration in a minute from one address is refused with a retry hint', async () => {
    const peer = '203.0.113.7';
    for (let i = 0; i < 5; i++) expect((await register(DCR_BODY, peer)).status).toBe(201);
    await expectLimited(await register(DCR_BODY, peer));
    // A client of a directly exposed install cannot name another address for itself.
    await expectLimited(
      await register(DCR_BODY, peer, {
        'X-Forwarded-For': '192.0.2.44',
        'X-Archon-Client-Address': '192.0.2.45',
      })
    );
    expect((await register(DCR_BODY, '203.0.113.8')).status).toBe(201);
  });

  test('behind a proxy on a private address, each forwarded client address is counted on its own', async () => {
    const proxy = '172.18.0.2';
    const from = (client: string) => ({ 'X-Forwarded-For': client });
    for (let i = 0; i < 5; i++) {
      expect((await register(DCR_BODY, proxy, from('198.51.100.209'))).status).toBe(201);
    }
    await expectLimited(await register(DCR_BODY, proxy, from('198.51.100.209')));
    expect((await register(DCR_BODY, proxy, from('198.51.100.210'))).status).toBe(201);
  });
});

describe('a refused client leaves one log line', () => {
  /** Runs `act` and returns what it logged: the raw text, and the entries of the two events. */
  async function logged(act: () => Promise<unknown>) {
    const captured = captureOutput();
    try {
      await act();
    } finally {
      captured.restore();
    }
    const entries = captured
      .text(['log'])
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>);
    const named = (msg: string) => entries.filter(entry => entry.msg === msg);
    return {
      text: captured.text(),
      refused: named('mcp_oauth.client_refused'),
      fetchFailed: named('mcp_oauth.client_metadata_fetch_failed'),
    };
  }

  const CALLBACK = 'https://client.example/callback';

  test('a refused metadata document: the client id, the OAuth error and its description', async () => {
    const clientId = 'https://client.example/logged-mismatch.json';
    serveDocument(clientId, { client_id: 'https://client.example/other.json' });
    const { refused, fetchFailed } = await logged(() => authorize(clientId, CALLBACK));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      level: 40,
      endpoint: 'authorize',
      clientId,
      status: 400,
      error: 'invalid_client',
      description: expect.stringContaining('client_id'),
    });
    expect(fetchFailed).toEqual([]);
  });

  test('a failed document fetch also logs the cause, which the client is not told', async () => {
    const clientId = 'https://private.example/c.json';
    const cause = 'metadata hostname must resolve only to public-routable addresses';
    documents.set(clientId, () => {
      throw new TypeError(cause);
    });
    const { refused, fetchFailed } = await logged(async () =>
      expectRefused(await authorize(clientId, CALLBACK))
    );
    expect(fetchFailed).toHaveLength(1);
    expect(fetchFailed[0]).toMatchObject({ url: clientId, reason: cause });
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      clientId,
      error: 'invalid_client',
      description: 'Failed to fetch metadata document (network error or redirect blocked)',
    });
  });

  test.each([
    [
      'Archon',
      { token_endpoint_auth_method: 'client_secret_jwt' },
      'invalid_client_metadata',
      'token_endpoint_auth_method must be one of',
    ],
    [
      'the provider',
      { redirect_uris: ['http://dcr.example/callback'] },
      'invalid_redirect_uri',
      'redirect',
    ],
  ])('a registration %s refuses: the name and address', async (_, fields, error, description) => {
    const clientAddress = freshPeer();
    const { refused } = await logged(() => register({ ...DCR_BODY, ...fields }, clientAddress));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      endpoint: 'register',
      clientName: DCR_BODY.client_name,
      clientAddress,
      status: 400,
      error,
      description: expect.stringContaining(description),
    });
  });

  test('a rate-limited registration is logged as the client is answered, without its body', async () => {
    const clientAddress = freshPeer();
    for (let i = 0; i < 5; i++) await register(DCR_BODY, clientAddress);
    const { refused } = await logged(() => register(DCR_BODY, clientAddress));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      clientAddress,
      status: 429,
      error: 'temporarily_unavailable',
      description: expect.stringContaining('Try again in'),
    });
    expect(refused[0]).not.toHaveProperty('clientName');
  });

  const REQUEST = { response_type: 'code', client_id: 'gone', redirect_uri: CALLBACK };
  test.each<[string, string, RequestInit, number]>([
    ['a redirect', `?${new URLSearchParams(REQUEST)}`, {}, 302],
    [
      'a JSON redirect',
      `?${new URLSearchParams(REQUEST)}`,
      { headers: { Accept: 'application/json' } },
      200,
    ],
    ['a redirect of a form POST', '', { method: 'POST', body: new URLSearchParams(REQUEST) }, 302],
  ])('an unknown client refused with %s', async (_, query, init, status) => {
    const { refused } = await logged(() => fetch_(`${ISSUER}/oauth2/authorize${query}`, init));
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({
      endpoint: 'authorize',
      clientId: 'gone',
      status,
      error: 'invalid_client',
      description: 'client not found',
    });
  });

  test('a refusal sent to the client in the URL fragment', async () => {
    const { client_id } = (await (await register()).json()) as { client_id: string };
    const query = new URLSearchParams({
      response_type: 'code',
      response_mode: 'fragment',
      client_id,
      redirect_uri: 'https://dcr.example/callback',
      prompt: 'no-such-prompt',
    });
    const { refused } = await logged(async () => {
      const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`);
      expect(res.headers.get('location')).toStartWith('https://dcr.example/callback#');
    });
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ clientId: client_id, error: 'invalid_request' });
  });

  test('a caller cannot forge one by adding an error to a request that is let through', async () => {
    const clientId = 'https://client.example/forged.json';
    serveDocument(clientId);
    const query = new URLSearchParams({
      ...REQUEST,
      client_id: clientId,
      scope: 'operator:read',
      code_challenge: (await pkce()).challenge,
      code_challenge_method: 'S256',
      error: 'fake',
      error_description: 'x',
    });
    const { refused } = await logged(async () => {
      const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`);
      expect(res.headers.get('location')).toMatch(/^\/login\?.*error=fake/);
    });
    expect(refused).toEqual([]);
  });

  test('an ordinary failed sign-in logs neither event', async () => {
    const { refused, fetchFailed } = await logged(async () => {
      const res = await fetch_(`${ISSUER}/sign-in/email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.test', password: 'long-enough-password' }),
      });
      expect(res.status).toBe(401);
    });
    expect([...refused, ...fetchFailed]).toEqual([]);
  });

  test('no secret, state, challenge or credential header is logged', async () => {
    let issued = '';
    let registered = '';
    const accepted = await logged(async () => {
      const res = await register({ ...DCR_BODY, token_endpoint_auth_method: 'client_secret_post' });
      const client = (await res.json()) as { client_id: string; client_secret: string };
      issued = client.client_secret;
      registered = client.client_id;
    });
    expect(issued.length).toBeGreaterThan(8);
    expect(accepted.text).not.toContain(issued);
    expect(accepted.refused).toEqual([]);

    const sent = 'distinctive-credential';
    const headers = { Authorization: `Bearer ${sent}-header`, Cookie: `session=${sent}-cookie` };
    const query = new URLSearchParams({
      ...REQUEST,
      state: `${sent}-state`,
      code_challenge: `${sent}-challenge`,
      code_challenge_method: 'S256',
      client_secret: `${sent}-secret`,
    });
    const mismatched = 'https://client.example/secret-mismatch.json';
    serveDocument(mismatched, { client_id: 'https://client.example/other.json' });
    const { text, refused } = await logged(async () => {
      await register(
        { ...DCR_BODY, client_secret: `${sent}-secret`, redirect_uris: ['http://dcr.example/cb'] },
        freshPeer(),
        headers
      );
      await fetch_(`${ISSUER}/oauth2/authorize?${query}`, { headers });
      query.set('client_id', mismatched);
      await fetch_(`${ISSUER}/oauth2/authorize?${query}`, { headers });
      // This refusal's redirect repeats `state` in its fragment, which the logger does not mask.
      query.set('client_id', registered);
      query.set('redirect_uri', 'https://dcr.example/callback');
      query.set('response_mode', 'fragment');
      query.set('prompt', 'no-such-prompt');
      const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`, { headers });
      expect(res.headers.get('location')).toContain(`${sent}-state`);
    });
    expect(refused).toHaveLength(4);
    expect(text).not.toContain(sent);
  });

  /** The one refusal `act` logged. */
  async function onlyRefusal(act: () => Promise<unknown>): Promise<Record<string, unknown>> {
    const { refused } = await logged(act);
    expect(refused).toHaveLength(1);
    return refused[0] ?? {};
  }

  function altered(signed: string): string {
    const query = new URLSearchParams(signed);
    query.set('scope', 'operator:write');
    return query.toString();
  }

  function postToken(
    form: Record<string, string>,
    headers: Record<string, string> = {}
  ): Promise<Response> {
    return fetch_(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers,
      body: new URLSearchParams(form),
    });
  }

  test('a code exchange with the wrong verifier', async () => {
    const { code } = await flow.authorize(await flow.signIn('verifier@example.test'), {
      scope: SCOPE,
    });
    const { verifier } = await pkce();
    expect(await onlyRefusal(() => flow.exchange(code, verifier))).toMatchObject({
      level: 40,
      endpoint: 'token',
      clientId: HOSTED,
      status: 400,
      error: 'invalid_grant',
      description: 'code verification failed',
    });
  });

  test('a rotated refresh token used again, but not the exchange and refresh before it', async () => {
    const cookie = await flow.signIn('rotated@example.test');
    let refresh = '';
    const again = () => flow.token({ grant_type: 'refresh_token', refresh_token: refresh });
    const accepted = await logged(async () => {
      const { code, verifier } = await flow.authorize(cookie, { scope: SCOPE });
      refresh = String((await flow.exchange(code, verifier)).body.refresh_token);
      expect((await again()).status).toBe(200);
    });
    expect(accepted.refused).toEqual([]);
    expect(await onlyRefusal(again)).toMatchObject({
      endpoint: 'token',
      clientId: HOSTED,
      status: 400,
      error: 'invalid_grant',
      description: 'invalid refresh token',
    });
  });

  test('a token request names its client in a Basic header, unless that is malformed', async () => {
    const form = { grant_type: 'authorization_code', code: 'unknown' };
    const basic = (credentials: string) => ({ Authorization: `Basic ${btoa(credentials)}` });
    const entry = await onlyRefusal(() => postToken(form, basic('basic-client:basic-secret')));
    expect(entry).toMatchObject({ endpoint: 'token', clientId: 'basic-client' });
    expect(JSON.stringify(entry)).not.toContain('basic-secret');

    const malformed = await onlyRefusal(() => postToken(form, basic('no-separator')));
    expect(malformed).toMatchObject({ endpoint: 'token', error: 'invalid_client' });
    expect(malformed).not.toHaveProperty('clientId');
  });

  test('a token request names its client only in a signed assertion, as the MCP SDK sends it', async () => {
    const { mcpOAuthFlow } = await import('../test-support/mcp-oauth-flow');
    const { privateJwk, jwks } = await signingKey();
    const registered = await register({
      ...DCR_BODY,
      redirect_uris: [HOSTED_CALLBACK],
      token_endpoint_auth_method: 'private_key_jwt',
      jwks,
    });
    const { client_id: clientId } = (await registered.json()) as { client_id: string };
    const { code } = await mcpOAuthFlow(app, { clientId }).authorize(
      await flow.signIn('assertion@example.test'),
      { scope: SCOPE }
    );
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      code_verifier: (await pkce()).verifier,
      redirect_uri: HOSTED_CALLBACK,
      resource: RESOURCE,
    });
    const sign = createPrivateKeyJwtAuth({
      issuer: clientId,
      subject: clientId,
      privateKey: { ...privateJwk },
      alg: 'ES256',
      audience: ISSUER,
    });
    await sign(new Headers(), form, `${ISSUER}/oauth2/token`);
    expect(form.has('client_id')).toBe(false);

    const { text, refused } = await logged(() => postToken(Object.fromEntries(form)));
    expect(refused).toHaveLength(1);
    // The provider verified the assertion before it refused the verifier.
    expect(refused[0]).toMatchObject({
      endpoint: 'token',
      clientId,
      status: 400,
      error: 'invalid_grant',
      description: 'code verification failed',
    });
    const parts = form.get('client_assertion')?.split('.') ?? [];
    expect(parts).toHaveLength(3);
    expect(parts.filter(part => text.includes(part))).toEqual([]);

    form.set('client_assertion', 'not-a-jwt');
    const malformed = await onlyRefusal(() => postToken(Object.fromEntries(form)));
    expect(malformed).toMatchObject({ endpoint: 'token', error: 'invalid_client' });
    expect(malformed).not.toHaveProperty('clientId');
  });

  test('a token request refused for its media type is answered before its body arrives', async () => {
    const entry = await onlyRefusal(async () => {
      // A body that never ends: reading it to log the refusal would hold the answer back.
      const body = new ReadableStream({ start: c => c.enqueue(new TextEncoder().encode('{')) });
      const res = await fetch_(`${ISSUER}/oauth2/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
      });
      expect(res.status).toBe(415);
    });
    expect(entry).toMatchObject({ endpoint: 'token', status: 415 });
  });

  test('a consent with an altered query, and one without a session', async () => {
    const cookie = await flow.signIn('altered@example.test');
    const oauth_query = await signedQuery('/oauth/consent', cookie);
    const consent = (query: string, headers: Record<string, string>) => () =>
      postJson('/oauth2/consent', { accept: true, oauth_query: query }, headers);
    expect(await onlyRefusal(consent(altered(oauth_query), { Cookie: cookie }))).toMatchObject({
      endpoint: 'consent',
      clientId: HOSTED,
      status: 400,
      error: 'invalid_signature',
    });
    expect(await onlyRefusal(consent(oauth_query, {}))).toMatchObject({
      endpoint: 'consent',
      status: 401,
      error: 'UNAUTHORIZED',
    });
  });

  test('a pressed Deny is not a refusal; accepting for a disabled client is', async () => {
    const cookie = await flow.signIn('deny@example.test');
    const oauth_query = await signedQuery('/oauth/consent', cookie);
    const answer = async (accept: boolean): Promise<URL> => {
      const res = await postJson('/oauth2/consent', { accept, oauth_query }, { Cookie: cookie });
      expect(res.status).toBe(200);
      return new URL(((await res.json()) as { url: string }).url);
    };
    const denied = await logged(async () => {
      expect((await answer(false)).searchParams.get('error')).toBe('access_denied');
    });
    expect(denied.refused).toEqual([]);
    expect(await onlyRefusal(() => whileDisabled(() => answer(true)))).toMatchObject({
      endpoint: 'consent',
      clientId: HOSTED,
      status: 200,
      error: 'client_disabled',
    });
  });

  test('a client refused when a sign-in or sign-up resumes its authorization', async () => {
    const email = 'resumed@example.test';
    await flow.signIn(email);
    const oauth_query = await signedQuery('/login');
    const login = { email, password: PASSWORD, oauth_query };
    const signUp = { ...login, email: 'resumed-new@example.test', name: 'New' };
    for (const act of [
      () => postJson('/sign-in/email', login),
      () => postJson('/sign-up/email', signUp),
    ]) {
      expect(await onlyRefusal(() => whileDisabled(act))).toMatchObject({
        endpoint: 'login',
        clientId: HOSTED,
        error: 'client_disabled',
      });
    }
    expect(
      await onlyRefusal(() =>
        postJson('/sign-in/email', { ...login, oauth_query: altered(oauth_query) })
      )
    ).toMatchObject({ endpoint: 'login', status: 400, error: 'invalid_signature' });
  });

  test('a sign-in that refuses no client logs none, whatever its callbackURL says', async () => {
    const email = 'callback@example.test';
    await flow.signIn(email);
    const oauth_query = await signedQuery('/login');
    const callbackURL = `${PUBLIC}/?error=forged`;
    const login = { email, password: PASSWORD };
    const { refused } = await logged(async () => {
      for (const [body, status] of [
        [{ ...login, password: 'the-wrong-password', oauth_query }, 401],
        [{ ...login, oauth_query }, 200],
        [{ ...login, callbackURL }, 200],
        [{ ...login, callbackURL, oauth_query }, 200],
      ] as const) {
        expect((await postJson('/sign-in/email', body)).status).toBe(status);
      }
    });
    expect(refused).toEqual([]);
  });

  test('no code, verifier, token, secret, password, cookie or signed query is logged', async () => {
    const sent = 'distinctive-credential';
    const email = 'credentials@example.test';
    const secrets = [sent];
    const { text, refused } = await logged(async () => {
      const cookie = await flow.signIn(email);
      const { code, verifier } = await flow.authorize(cookie, { scope: SCOPE });
      const issued = (await flow.exchange(code, verifier)).body;
      const refresh = String(issued.refresh_token);
      const rotate = () => flow.token({ grant_type: 'refresh_token', refresh_token: refresh });
      const rotated = (await rotate()).body;
      const signed = await signedQuery('/oauth/consent', cookie, `${sent}-state`);
      const sig = new URLSearchParams(signed).get('sig') ?? '';
      secrets.push(cookie.slice(cookie.indexOf('=') + 1), code, verifier, sig);
      for (const { access_token, refresh_token } of [issued, rotated]) {
        secrets.push(String(access_token), String(refresh_token));
      }

      // Each of these is refused.
      await flow.exchange(code, verifier);
      await rotate();
      const exchange = {
        grant_type: 'authorization_code',
        client_id: HOSTED,
        code: `${sent}-code`,
        code_verifier: `${sent}-verifier`,
        redirect_uri: HOSTED_CALLBACK,
      };
      const headers = { Cookie: `session=${sent}-cookie` };
      await postToken({ ...exchange, client_secret: `${sent}-secret` }, headers);
      await postToken(exchange, { Authorization: `Basic ${btoa(`${HOSTED}:${sent}-basic`)}` });
      await postToken({
        ...exchange,
        client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
        client_assertion: `${sent}-assertion`,
      });
      await postToken({
        grant_type: 'refresh_token',
        client_id: HOSTED,
        refresh_token: `archon_rt_${sent}`,
      });
      await postJson(
        '/oauth2/consent',
        { accept: true, oauth_query: altered(signed) },
        { Cookie: cookie }
      );
      await postJson('/sign-in/email', {
        email,
        password: `${sent}-password`,
        oauth_query: altered(signed),
      });
    });
    expect(refused).toHaveLength(8);
    expect(secrets.filter(secret => secret.length < 16)).toEqual([]);
    expect(secrets.filter(secret => text.includes(secret))).toEqual([]);
  });
});

describe('a sign-in that resumes a client authorization names the published issuer', () => {
  const email = 'returning@example.test';
  const login = { email, password: PASSWORD };
  let cookie: string;
  let issuer: string;

  beforeAll(async () => {
    cookie = await flow.signIn(email);
    await flow.authorize(cookie, { scope: SCOPE });
    const served = await fetch_(`${PUBLIC}/.well-known/oauth-authorization-server/api/auth`);
    issuer = ((await served.json()) as { issuer: string }).issuer;
  });

  /** The answer signed the person in and sends the browser back to the client. */
  async function expectResumed(res: Response): Promise<void> {
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('session_token=');
    const redirect = new URL(((await res.json()) as { url: string }).url);
    expect(redirect.origin + redirect.pathname).toBe(HOSTED_CALLBACK);
    expect(redirect.searchParams.get('code')).toBeTruthy();
    expect(redirect.searchParams.get('iss')).toBe(issuer);
  }

  test.each<[string, Record<string, string>]>([
    [PUBLIC, {}],
    ['http://archon.example.com', {}],
    [
      'http://archon.example.com',
      { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'archon.example.com' },
    ],
    ['http://app:3000', {}],
  ])('when it reaches Archon as %s with headers %o', async (origin, headers) => {
    const oauth_query = await signedQuery('/login');
    await expectResumed(
      await postJson('/sign-in/email', { ...login, oauth_query }, headers, `${origin}/api/auth`)
    );
  });

  test('a sign-up for a disabled client is sent to the error page under the issuer', async () => {
    const oauth_query = await signedQuery('/login');
    const signUp = { ...login, email: 'issuer-new@example.test', name: 'New', oauth_query };
    const res = await whileDisabled(() =>
      postJson('/sign-up/email', signUp, {}, 'http://app:3000/api/auth')
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { url: string }).url).toStartWith(
      `${issuer}/error?error=client_disabled`
    );
  });

  const LOCAL = 'http://localhost:3090';
  test.each([
    { session: false, resumes: false },
    { session: false, resumes: true },
    { session: true, resumes: false },
    { session: true, resumes: true },
  ])('a browser on localhost still signs in: %o', async ({ session, resumes }) => {
    const res = await postJson(
      '/sign-in/email',
      { ...login, ...(resumes ? { oauth_query: await signedQuery('/login') } : {}) },
      { Origin: LOCAL, ...(session ? { Cookie: cookie } : {}) },
      `${LOCAL}/api/auth`
    );
    if (resumes) return expectResumed(res);
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toContain('session_token=');
  });

  // Shows the origin check is on in this file, so the localhost cases above prove something.
  test('a sign-in from a foreign origin is refused', async () => {
    const res = await postJson('/sign-in/email', login, {
      Origin: 'https://evil.example',
      Cookie: cookie,
    });
    expect(res.status).toBe(403);
  });
});

const DAY = 24 * 60 * 60 * 1000;

async function seedClient(clientId: string, createdAt: Date, discovery?: string) {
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

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * DAY);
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

async function removeSeeded(prefix: string): Promise<void> {
  await adapter.deleteMany({
    model: 'oauthClient',
    where: [{ field: 'clientId', operator: 'starts_with', value: prefix }],
  });
}

function dcrCount(): Promise<number> {
  return adapter.count({
    model: 'oauthClient',
    where: [{ field: 'clientDiscoveryId', value: null }],
  });
}

describe('never-used DCR clients are capped, oldest removed first', () => {
  test('a registration removes the oldest never-used client once the table is over the cap', async () => {
    const seeded = expiry.DCR_UNUSED_CLIENT_CAP - (await dcrCount());
    // A day old: newer clients than these exist only from this file's registrations.
    for (let i = 0; i < seeded; i++) {
      await seedClient(`bulk-${i}`, new Date(daysAgo(1).getTime() + i));
    }
    const res = await register();
    expect(res.status).toBe(201);
    const { client_id } = (await res.json()) as { client_id: string };
    expect(clientRow('bulk-0')).toBeUndefined();
    expect(clientRow('bulk-1')).toBeDefined();
    expect(clientRow(client_id)).toBeDefined();
    await removeSeeded('bulk-');
  });

  test('removeUnusedDcrClientsOverCap keeps used DCR and CIMD clients', async () => {
    const base = new Date('2000-01-01T00:00:00Z').getTime();
    await seedClient('cap-used', new Date(base));
    await seedRefreshToken('cap-used', new Date(base + DAY), new Date(base + DAY));
    for (let i = 1; i <= 5; i++) await seedClient(`cap-unused-${i}`, new Date(base + i * DAY));
    await seedClient('https://old.example/cap.json', new Date(base), 'cimd');

    // Three positions over the cap: the used client and the two oldest never-used ones.
    const removed = await expiry.removeUnusedDcrClientsOverCap(adapter, (await dcrCount()) - 3);

    expect(removed).toEqual(['cap-unused-1', 'cap-unused-2']);
    for (const kept of ['cap-used', 'cap-unused-3', 'https://old.example/cap.json']) {
      expect({ kept, row: Boolean(clientRow(kept)) }).toEqual({ kept, row: true });
    }
    await removeSeeded('cap-');
  });
});

describe('an unused DCR client expires with its grants', () => {
  test('authorize removes the expired client it names, a registration removes the rest, other requests do not', async () => {
    await seedClient('dcr-expired', daysAgo(31));
    await seedRefreshToken('dcr-expired', daysAgo(1), daysAgo(1));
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
    await seedClient('dcr-other-expired', daysAgo(31));
    await seedClient('dcr-live', daysAgo(31));
    await seedRefreshToken('dcr-live', new Date(Date.now() + DAY));
    await seedClient('dcr-fresh', daysAgo(1));
    await seedClient('https://old.example/cimd.json', daysAgo(31), 'cimd');

    // Any other OAuth request leaves an expired client in place: there is no per-request sweep.
    await fetch_(`${ISSUER}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'dcr-live',
        refresh_token: 'archon_rt_unknown',
      }),
    });
    expect(clientRow('dcr-expired')).toBeDefined();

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
    expect(clientRow('dcr-other-expired')).toBeDefined();

    expect((await register()).status).toBe(201);
    expect(clientRow('dcr-other-expired')).toBeUndefined();
    for (const kept of ['dcr-live', 'dcr-fresh', 'https://old.example/cimd.json']) {
      expect({ kept, row: Boolean(clientRow(kept)) }).toEqual({ kept, row: true });
    }
  });

  test('removeExpiredDcrClients decides at the given instant', async () => {
    await seedClient('dcr-direct', new Date());
    const justBefore = new Date(Date.now() + expiry.DCR_CLIENT_IDLE_MS - DAY);
    expect(await expiry.removeExpiredDcrClients(adapter, justBefore)).not.toContain('dcr-direct');
    const after = new Date(Date.now() + expiry.DCR_CLIENT_IDLE_MS + DAY);
    expect(await expiry.removeExpiredDcrClients(adapter, after)).toContain('dcr-direct');
    expect(clientRow('dcr-direct')).toBeUndefined();
  });

  test('removeExpiredDcrClients removes every expired client, not only the first page', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `page-${String(i).padStart(3, '0')}`);
    for (const [i, id] of ids.entries()) {
      await seedClient(id, new Date(daysAgo(60).getTime() + i));
      // Every tenth one is still in use, so the walk must step over kept rows.
      if (i % 10 === 0) await seedRefreshToken(id, new Date(Date.now() + DAY));
    }
    const removed = await expiry.removeExpiredDcrClients(adapter, new Date());
    const live = ids.filter((_, i) => i % 10 === 0);
    expect(removed.filter(id => id.startsWith('page-')).sort()).toEqual(
      ids.filter(id => !live.includes(id))
    );
    expect(live.every(id => clientRow(id))).toBe(true);
    await removeSeeded('page-');
  });
});
