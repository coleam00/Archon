/**
 * A hosted MCP client's sign-in as it reaches `/mcp`: a person signs in, consents, the client
 * exchanges the code with PKCE, and its access token calls `/mcp` as that person. Served by a
 * real Better Auth instance with buildAuth's own options, a memory adapter in place of
 * PostgreSQL (as in instance.login.test.ts), behind the server's own gate and routes; the
 * canonical users live in a scratch SQLite home. The test inserts the client through the
 * adapter; how a client registers is mcp-oauth-registration.conformance.test.ts.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/client';
import { removeTempTree } from '@archon/paths/test-utils';

// Taken before the mock below replaces the module.
const realModule = await import('better-auth');
const realBetterAuth = realModule.betterAuth;
const { memoryAdapter } = await import('better-auth/adapters/memory');

/** Better Auth's tables, kept here so the test can read what was stored. */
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

const PUBLIC = 'https://archon.example.com';
const ISSUER = `${PUBLIC}/api/auth`;
const RESOURCE = `${PUBLIC}/mcp`;
const CLIENT_ID = 'hosted-client';
const REDIRECT_URI = 'https://client.example/callback';
const ENV_KEYS = [
  'ARCHON_HOME',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'ARCHON_PUBLIC_URL',
  'ARCHON_AUTH_OPEN_SIGNUP',
] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

let home = '';
let app: OpenAPIHono;
let mcp: typeof import('../test-support/operation-surface');
let users: typeof import('@archon/core/db/users');
let operatorTokens: typeof import('@archon/core/db/operator-tokens');
let operatorOperations: typeof import('@archon/core/operations/operator-operations').operatorOperations;
let modelOperationNames: typeof import('@archon/core/orchestrator/operation-tools').modelOperationNames;
let mcpToolsOf: typeof import('@archon/core/operations/attention-skill').mcpToolsOf;

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'archon-mcp-oauth-tokens-'));
  process.env.ARCHON_HOME = home;
  process.env.DATABASE_URL = '';
  // The canonical users are in the scratch home's SQLite, opened before DATABASE_URL turns
  // web login on: the core connection keeps the database it opened first.
  const { getDatabase } = await import('@archon/core/db/connection');
  getDatabase();
  process.env.DATABASE_URL = 'postgresql://nobody@127.0.0.1:9/never';
  process.env.BETTER_AUTH_SECRET = 'a-secure-better-auth-secret-with-32-characters';
  process.env.ARCHON_PUBLIC_URL = PUBLIC;
  process.env.ARCHON_AUTH_OPEN_SIGNUP = 'true';

  users = await import('@archon/core/db/users');
  operatorTokens = await import('@archon/core/db/operator-tokens');
  mcp = await import('../test-support/operation-surface');
  const { operatorDepsWith } = await import('@archon/core/test/operator-deps');
  const { registerApiGate } = await import('../routes/api-gate');
  const { registerMcpRoute } = await import('../mcp/mcp-route');
  const { registerOperationRoutes } = await import('../routes/api.operator-operations');
  ({ operatorOperations } = await import('@archon/core/operations/operator-operations'));
  ({ modelOperationNames } = await import('@archon/core/orchestrator/operation-tools'));
  ({ mcpToolsOf } = await import('@archon/core/operations/attention-skill'));
  const { mountWebAuth } = await import('../server-routes');
  const { getAuth, resetAuthForTest } = await import('./instance');
  resetAuthForTest();
  const auth = getAuth();
  if (!auth) throw new Error('auth was not built');

  // What whoami and the admin-only operatorTokenList read; anything else throws.
  const deps = operatorDepsWith({
    roleOf: async userId => (await users.getUserById(userId))?.role,
    operatorTokens,
  });
  app = new OpenAPIHono();
  mountWebAuth(app);
  registerApiGate(app);
  registerOperationRoutes(app, operatorOperations, deps);
  registerMcpRoute(app, deps);

  const context = await auth.$context;
  const now = new Date();
  await context.adapter.create({
    model: 'oauthClient',
    data: {
      clientId: CLIENT_ID,
      name: 'Hosted Client',
      redirectUris: [REDIRECT_URI],
      tokenEndpointAuthMethod: 'none',
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      requirePKCE: true,
      disabled: false,
      createdAt: now,
      updatedAt: now,
    },
  });
  // The provider seeds the resource row on first use; the link needs it present.
  await fetch_(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`);
  await context.adapter.create({
    model: 'oauthClientResource',
    data: { clientId: CLIENT_ID, resourceId: RESOURCE, createdAt: now },
  });
});

afterAll(async () => {
  const { closeDatabase } = await import('@archon/core/db/connection');
  await closeDatabase();
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await removeTempTree(home);
});

/** `peer` is the socket address the Bun server would report; without one Better Auth sees none. */
function fetch_(url: string, init?: RequestInit, peer?: string): Promise<Response> {
  const env = peer ? { requestIP: () => ({ address: peer, family: 'IPv4', port: 1 }) } : undefined;
  return Promise.resolve(app.request(url, init, env));
}

// Each sign-up comes from its own address: Better Auth allows 3 per 10 s from one.
let signUps = 0;

/** A person signed up and in; answers their session cookie. */
async function signIn(email: string): Promise<string> {
  const res = await fetch_(
    `${ISSUER}/sign-up/email`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: 'long-enough-password', name: email }),
    },
    `198.51.100.${++signUps}`
  );
  expect(res.status).toBe(200);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('no session cookie');
  return cookie;
}

function base64Url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString(
    'base64url'
  );
}

/** A PKCE pair: the verifier and its S256 challenge. */
async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(digest) };
}

/**
 * The scope a client that follows the MCP spec asks for: the one /mcp's 401 challenge names,
 * read with the official SDK client, plus `offline_access` for a refresh token, as it adds it.
 */
async function challengedScope(): Promise<string> {
  const challenge = await fetch_(RESOURCE, { method: 'POST' });
  const { scope } = extractWWWAuthenticateParams(challenge);
  if (!scope) throw new Error('the /mcp challenge named no scope');
  return `${scope} offline_access`;
}

/**
 * Authorize as `cookie`'s person, consenting when asked, and answer the code and its verifier.
 * A person who already consented to these scopes goes straight back to the client.
 */
async function authorize(
  cookie: string,
  { scope, resource = RESOURCE }: { scope?: string; resource?: string } = {}
): Promise<{ code: string; verifier: string; redirect: URL }> {
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: scope ?? (await challengedScope()),
    state: 'state-1',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
  });
  const res = await fetch_(`${ISSUER}/oauth2/authorize?${query}`, { headers: { Cookie: cookie } });
  const consent = new URL(res.headers.get('location') ?? '', PUBLIC);
  if (consent.pathname !== '/oauth/consent')
    return { code: consent.searchParams.get('code') ?? '', verifier, redirect: consent };
  const accepted = await fetch_(`${ISSUER}/oauth2/consent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ accept: true, oauth_query: consent.search.slice(1) }),
  });
  const { url } = (await accepted.json()) as { url: string };
  const redirect = new URL(url);
  return { code: redirect.searchParams.get('code') ?? '', verifier, redirect };
}

type TokenAnswer = { status: number; body: Record<string, unknown> };

async function token(form: Record<string, string>): Promise<TokenAnswer> {
  const res = await fetch_(`${ISSUER}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, resource: RESOURCE, ...form }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

function exchange(code: string, verifier?: string): Promise<TokenAnswer> {
  return token({
    grant_type: 'authorization_code',
    code,
    redirect_uri: REDIRECT_URI,
    ...(verifier === undefined ? {} : { code_verifier: verifier }),
  });
}

/** A signed-in person's access and refresh tokens for `/mcp`. */
async function tokensFor(email: string): Promise<{ access: string; refresh: string }> {
  const { code, verifier } = await authorize(await signIn(email));
  const { status, body } = await exchange(code, verifier);
  expect(status).toBe(200);
  return { access: String(body.access_token), refresh: String(body.refresh_token) };
}

/** A signed-in person's access token granted exactly `scope`. */
async function accessFor(email: string, scope: string): Promise<string> {
  const { code, verifier } = await authorize(await signIn(email), { scope });
  const { status, body } = await exchange(code, verifier);
  expect(status).toBe(200);
  expect(body.scope).toBe(scope);
  return String(body.access_token);
}

/** Make the person `access` acts as an admin. */
async function makeAdmin(access: string): Promise<void> {
  const whoami = await callTool(access, 'whoami');
  await users.setUserRole((whoami.content as { by: { userId: string } }).by.userId, 'admin');
}

/** One tool call on `/mcp` with `access`: the HTTP status and the tool's structured content. */
async function callTool(
  access: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ status: number; content?: Record<string, unknown> }> {
  const res = await mcp.mcpRequest(
    app,
    'tools/call',
    { name, arguments: args },
    { authorization: `Bearer ${access}` }
  );
  if (res.status !== 200) return { status: res.status };
  const answer = await mcp.mcpAnswer(res);
  return {
    status: 200,
    content: (answer.result as { structuredContent: Record<string, unknown> }).structuredContent,
  };
}

describe('an OAuth access token on /mcp', () => {
  test('authorization code with PKCE ends in /mcp acting as the person who consented, with their role', async () => {
    const admin = await signIn('admin@example.test');
    const { code, verifier, redirect } = await authorize(admin);
    expect(redirect.origin + redirect.pathname).toBe(REDIRECT_URI);
    expect(redirect.searchParams.get('iss')).toBe(ISSUER);
    expect(redirect.searchParams.get('state')).toBe('state-1');
    const { status, body } = await exchange(code, verifier);
    expect(status).toBe(200);
    expect(String(body.access_token)).toStartWith('archon_at_');
    expect(String(body.refresh_token)).toStartWith('archon_rt_');

    const whoami = await callTool(String(body.access_token), 'whoami');
    const { userId } = (whoami.content as { by: { userId: unknown } }).by;
    if (typeof userId !== 'string') throw new Error('whoami named no user');
    // The person who consented: their canonical user, mapped from their Better Auth id.
    const [person] = tables.remote_agent_auth_user;
    const canonical = await users.findOrCreateUserByPlatformIdentity('web', String(person?.id));
    expect(userId).toBe(canonical.id);
    await users.setUserRole(userId, 'admin');
    expect((await callTool(String(body.access_token), 'whoami')).content).toMatchObject({
      role: 'admin',
    });
    const listed = await callTool(String(body.access_token), 'operate_read', {
      name: 'operatorTokenList',
      input: {},
    });
    expect(listed.content).toMatchObject({ ok: true });

    // A member signs in the same way and is refused the admin-only operation.
    const member = await tokensFor('member@example.test');
    const memberWho = await callTool(member.access, 'whoami');
    expect((memberWho.content as { by: { userId: string } }).by.userId).not.toBe(userId);
    expect(memberWho.content).toMatchObject({ role: 'member' });
    const refused = await callTool(member.access, 'operate_read', {
      name: 'operatorTokenList',
      input: {},
    });
    expect(refused.content).toMatchObject({ ok: false, refusal: { code: 'not_permitted' } });
  });

  test('a missing or wrong PKCE verifier is refused', async () => {
    const cookie = await signIn('pkce@example.test');
    const missing = await authorize(cookie);
    expect(await exchange(missing.code)).toMatchObject({
      status: 400,
      body: { error: 'invalid_request' },
    });
    const wrong = await authorize(cookie);
    expect(await exchange(wrong.code, (await pkce()).verifier)).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
  });

  test('access and refresh tokens are stored only as hashes', async () => {
    const { access, refresh } = await tokensFor('hash@example.test');
    const bare = [access.slice('archon_at_'.length), refresh.slice('archon_rt_'.length)];
    const access_ = tables.remote_agent_auth_oauth_access_token.at(-1);
    const refresh_ = tables.remote_agent_auth_oauth_refresh_token.at(-1);
    // The rows the exchange wrote hold a token, and no column of any row holds either value.
    expect(typeof access_?.token).toBe('string');
    expect(typeof refresh_?.token).toBe('string');
    const stored = JSON.stringify([
      ...tables.remote_agent_auth_oauth_access_token,
      ...tables.remote_agent_auth_oauth_refresh_token,
    ]);
    for (const value of [access, refresh, ...bare]) expect(stored).not.toContain(value);
    // And the stored form still finds the token: /mcp honours it.
    expect((await callTool(access, 'whoami')).status).toBe(200);
  });

  test('a refresh rotates the refresh token, and the old one then fails', async () => {
    const { refresh } = await tokensFor('refresh@example.test');
    const first = await token({ grant_type: 'refresh_token', refresh_token: refresh });
    expect(first.status).toBe(200);
    expect(String(first.body.refresh_token)).toStartWith('archon_rt_');
    expect(first.body.refresh_token).not.toBe(refresh);
    expect((await callTool(String(first.body.access_token), 'whoami')).status).toBe(200);
    expect(await token({ grant_type: 'refresh_token', refresh_token: refresh })).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
  });

  test('a token for another resource is refused', async () => {
    const cookie = await signIn('resource@example.test');
    const { code, verifier } = await authorize(cookie);
    expect(
      await token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT_URI,
        resource: 'https://other.example/mcp',
      })
    ).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
    // A stored token whose resource is another one: /mcp refuses it.
    const { access } = await tokensFor('resource-row@example.test');
    const row = tables.remote_agent_auth_oauth_access_token.at(-1);
    if (!row) throw new Error('the access token row was not found');
    expect(row.resources).toEqual([RESOURCE]);
    row.resources = ['https://other.example/mcp'];
    const res = await mcp.mcpRequest(app, 'tools/list', {}, { authorization: `Bearer ${access}` });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  test('a token without an operator scope is refused on /mcp', async () => {
    const access = await accessFor('no-operator-scope@example.test', 'offline_access');
    const res = await mcp.mcpRequest(app, 'tools/list', {}, { authorization: `Bearer ${access}` });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
  });

  test('every operation the table classifies as a read runs with operator:read', async () => {
    const access = await accessFor('reader@example.test', 'operator:read offline_access');
    expect(
      (await mcp.mcpRequest(app, 'tools/list', {}, { authorization: `Bearer ${access}` })).status
    ).toBe(200);
    const reads = modelOperationNames(operatorOperations).filter(
      name => operatorOperations[name].readOnly
    );
    // Each read's tools, from the table; a dep this test leaves unset still shows the scope
    // let the call through, since only the step-up answers before the operation runs.
    const tools = reads.flatMap(name => mcpToolsOf(name).map(tool => ({ tool, name })));
    expect(tools.length).toBeGreaterThan(0);
    for (const { tool, name } of tools) {
      const args = tool.startsWith('operate_')
        ? { name, input: {} }
        : tool === 'attention_wait'
          ? { timeout: 0 }
          : {};
      const res = await mcp.mcpRequest(
        app,
        'tools/call',
        { name: tool, arguments: args },
        { authorization: `Bearer ${access}` }
      );
      expect({ tool, name, status: res.status }).toEqual({ tool, name, status: 200 });
      expect(res.headers.get('www-authenticate')).toBeNull();
      const answer = await mcp.mcpAnswer(res);
      expect(answer.result?._meta).not.toHaveProperty(['mcp/www_authenticate']);
    }
    expect((await callTool(access, 'whoami')).content).toMatchObject({ ok: true });
  });

  test('a write with operator:read gets step-up on both channels, and nothing is written', async () => {
    const access = await accessFor('read-admin@example.test', 'operator:read offline_access');
    await makeAdmin(access);
    const { id } = await operatorTokens.createOperatorToken('kept-after-step-up');
    const before = await operatorTokens.listOperatorTokens();
    const metadata = extractWWWAuthenticateParams(await fetch_(RESOURCE, { method: 'POST' }))
      .resourceMetadataUrl?.href;
    expect(metadata).toBe(`${PUBLIC}/.well-known/oauth-protected-resource/mcp`);
    const bearer = { authorization: `Bearer ${access}` };
    // A legacy client (pre-2026-07-28, no per-request envelope) goes through the SDK's
    // stateless fallback, which checks scopes on its own path.
    const legacy = (name: string, args: Record<string, unknown>) =>
      fetch_(RESOURCE, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...bearer,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });
    const calls: [string, () => Promise<Response>][] = [
      [
        'operate_write',
        () =>
          mcp.mcpRequest(
            app,
            'tools/call',
            { name: 'operate_write', arguments: { name: 'operatorTokenRevoke', input: { id } } },
            bearer
          ),
      ],
      [
        'attention_claim',
        () =>
          mcp.mcpRequest(
            app,
            'tools/call',
            { name: 'attention_claim', arguments: { ref: 'nothing' } },
            bearer
          ),
      ],
      [
        'legacy operate_write',
        () => legacy('operate_write', { name: 'operatorTokenRevoke', input: { id } }),
      ],
    ];
    for (const [call, send] of calls) {
      const res = await send();
      expect({ call, status: res.status }).toEqual({ call, status: 403 });
      const header = res.headers.get('www-authenticate');
      const params = extractWWWAuthenticateParams(res);
      expect(params.error).toBe('insufficient_scope');
      expect(params.scope).toBe('operator:write');
      expect(params.resourceMetadataUrl?.href).toBe(metadata);
      expect(await res.json()).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: { isError: true, _meta: { 'mcp/www_authenticate': [header] } },
      });
    }
    expect(await operatorTokens.listOperatorTokens()).toEqual(before);
  });

  test('a write runs with operator:write, which also covers reads', async () => {
    const access = await accessFor(
      'writer@example.test',
      'operator:read operator:write offline_access'
    );
    await makeAdmin(access);
    const { id } = await operatorTokens.createOperatorToken('revoked-by-oauth');
    const revoked = await callTool(access, 'operate_write', {
      name: 'operatorTokenRevoke',
      input: { id },
    });
    expect(revoked.content).toMatchObject({ ok: true });
    expect((await operatorTokens.listOperatorTokens()).map(t => t.id)).not.toContain(id);
    const writeOnly = await accessFor('write-only@example.test', 'operator:write offline_access');
    expect((await callTool(writeOnly, 'whoami')).content).toMatchObject({ ok: true });
  });

  test('an OAuth access token is no identity on /api: the request is its session, or nobody', async () => {
    const { access } = await tokensFor('api-token@example.test');
    const bearer = { authorization: `Bearer ${access}` };
    expect((await fetch_('/api/operator-token/list', { headers: bearer })).status).toBe(401);
    // Beside another person's session, the session decides who acts.
    const cookie = await signIn('api-session@example.test');
    const res = await fetch_('/api/operator/whoami', { headers: { ...bearer, Cookie: cookie } });
    expect(res.status).toBe(200);
    const { by } = (await res.json()) as { by: { userId: string } };
    const session = tables.remote_agent_auth_user.find(u => u.email === 'api-session@example.test');
    const canonical = await users.findOrCreateUserByPlatformIdentity('web', String(session?.id));
    expect(by.userId).toBe(canonical.id);
  });

  test('an operator token still acts as its named operator', async () => {
    const { token: opToken } = await operatorTokens.createOperatorToken('factory-agent');
    const whoami = await callTool(opToken, 'whoami');
    expect(whoami.content).toMatchObject({ ok: true, by: { declared: 'factory-agent' } });
    // It holds every scope: a write is never stepped up.
    const { id } = await operatorTokens.createOperatorToken('revoked-by-operator');
    const revoked = await callTool(opToken, 'operate_write', {
      name: 'operatorTokenRevoke',
      input: { id },
    });
    expect(revoked).toMatchObject({ status: 200, content: { ok: true } });
  });
});
