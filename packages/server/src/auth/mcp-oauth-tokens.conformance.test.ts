/**
 * A hosted MCP client's sign-in as it reaches `/mcp`: a person signs in, consents, the client
 * exchanges the code with PKCE, and its access token calls `/mcp` as that person. Served by a
 * real Better Auth instance with buildAuth's own options, a memory adapter in place of
 * PostgreSQL (as in instance.login.test.ts), behind the server's own gate and routes; the
 * canonical users live in a scratch SQLite home. The test inserts the client through the
 * adapter; how a client registers is mcp-oauth-registration.conformance.test.ts.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { extractWWWAuthenticateParams } from '@modelcontextprotocol/client';
import { removeTempTree } from '@archon/paths/test-utils';
import { attentionInstall, openAsk } from '../test-support/attention-install';
import {
  newWebhookSecret,
  subscribe,
  subscribeRequest,
  webhookReceiver,
} from '../test-support/webhook-receiver';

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

const ENV_KEYS = [
  'ARCHON_HOME',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'ARCHON_PUBLIC_URL',
  'ARCHON_MCP_WEBHOOKS',
  'ARCHON_AUTH_OPEN_SIGNUP',
] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

let home = '';
const install = attentionInstall();
const receiver = webhookReceiver();
let app: OpenAPIHono;
let mcp: typeof import('../test-support/operation-surface');
let oauth: typeof import('../test-support/mcp-oauth-flow');
let flow: ReturnType<typeof oauth.mcpOAuthFlow>;
/** A second hosted client, to show one client cannot revoke another's token. */
let otherFlow: ReturnType<typeof oauth.mcpOAuthFlow>;
let users: typeof import('@archon/core/db/users');
let store: ReturnType<typeof import('@archon/core/workflows/store-adapter').createWorkflowStore>;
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
  process.env.ARCHON_PUBLIC_URL = 'https://archon.example.com';
  process.env.ARCHON_AUTH_OPEN_SIGNUP = 'true';
  process.env.ARCHON_MCP_WEBHOOKS = 'true';

  users = await import('@archon/core/db/users');
  operatorTokens = await import('@archon/core/db/operator-tokens');
  mcp = await import('../test-support/operation-surface');
  oauth = await import('../test-support/mcp-oauth-flow');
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

  const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
  const { runFilesReader } = await import('@archon/core/workflows/run-files-read');
  const codebases = await import('@archon/core/db/codebases');
  store = createWorkflowStore();

  // What whoami, the admin-only operatorTokenList, the reads of a run's files and an event
  // stream read; anything else throws.
  const deps = operatorDepsWith({
    queue: install.queue,
    userOf: users.getUserById,
    operatorTokens,
    runFiles: runFilesReader({ store, codebases }),
  });
  app = new OpenAPIHono();
  mountWebAuth(app);
  registerApiGate(app);
  registerOperationRoutes(app, operatorOperations, deps);
  registerMcpRoute(app, deps, receiver.sender);

  flow = oauth.mcpOAuthFlow(app);
  await flow.registerClient(auth, 'Hosted Client');
  otherFlow = oauth.mcpOAuthFlow(app, { clientId: 'other-client' });
  await otherFlow.registerClient(auth, 'Other Client');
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

/** A signed-in person's access token granted exactly `scope`. */
async function accessFor(email: string, scope: string): Promise<string> {
  const { code, verifier } = await flow.authorize(await flow.signIn(email), { scope });
  const { status, body } = await flow.exchange(code, verifier);
  expect(status).toBe(200);
  expect(body.scope).toBe(scope);
  return String(body.access_token);
}

/** Make the person `access` acts as an admin. */
async function makeAdmin(access: string): Promise<void> {
  const whoami = await flow.callTool(access, 'whoami');
  await users.setUserRole((whoami.content as { by: { userId: string } }).by.userId, 'admin');
}

describe('an OAuth access token on /mcp', () => {
  test('authorization code with PKCE ends in /mcp acting as the person who consented, with their role', async () => {
    const admin = await flow.signIn('admin@example.test');
    const { code, verifier, redirect } = await flow.authorize(admin);
    expect(redirect.origin + redirect.pathname).toBe(oauth.REDIRECT_URI);
    expect(redirect.searchParams.get('iss')).toBe(oauth.ISSUER);
    expect(redirect.searchParams.get('state')).toBe('state-1');
    const { status, body } = await flow.exchange(code, verifier);
    expect(status).toBe(200);
    expect(String(body.access_token)).toStartWith('archon_at_');
    expect(String(body.refresh_token)).toStartWith('archon_rt_');

    const whoami = await flow.callTool(String(body.access_token), 'whoami');
    const { userId } = (whoami.content as { by: { userId: unknown } }).by;
    if (typeof userId !== 'string') throw new Error('whoami named no user');
    // The person who consented: their canonical user, mapped from their Better Auth id.
    const [person] = tables.remote_agent_auth_user;
    const canonical = await users.findOrCreateUserByPlatformIdentity('web', String(person?.id));
    expect(userId).toBe(canonical.id);
    await users.setUserRole(userId, 'admin');
    expect((await flow.callTool(String(body.access_token), 'whoami')).content).toMatchObject({
      role: 'admin',
    });
    const listed = await flow.callTool(String(body.access_token), 'operate_read', {
      name: 'operatorTokenList',
      input: {},
    });
    expect(listed.content).toMatchObject({ ok: true });

    // A member signs in the same way and is refused the admin-only operation.
    const member = await flow.tokensFor('member@example.test');
    const memberWho = await flow.callTool(member.access, 'whoami');
    expect((memberWho.content as { by: { userId: string } }).by.userId).not.toBe(userId);
    expect(memberWho.content).toMatchObject({ role: 'member' });
    const refused = await flow.callTool(member.access, 'operate_read', {
      name: 'operatorTokenList',
      input: {},
    });
    expect(refused.content).toMatchObject({ ok: false, refusal: { code: 'not_permitted' } });
  });

  test('a missing or wrong PKCE verifier is refused', async () => {
    const cookie = await flow.signIn('pkce@example.test');
    const missing = await flow.authorize(cookie);
    expect(await flow.exchange(missing.code)).toMatchObject({
      status: 400,
      body: { error: 'invalid_request' },
    });
    const wrong = await flow.authorize(cookie);
    expect(await flow.exchange(wrong.code, (await oauth.pkce()).verifier)).toMatchObject({
      status: 400,
      body: { error: 'invalid_grant' },
    });
  });

  test('access and refresh tokens are stored only as hashes', async () => {
    const { access, refresh } = await flow.tokensFor('hash@example.test');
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
    // And the stored form still finds the token: /mcp honours it, but not the hash itself.
    expect((await flow.callTool(access, 'whoami')).status).toBe(200);
    const hash = String(access_?.token);
    expect((await flow.callTool(`archon_at_${hash}`, 'whoami')).status).toBe(401);
  });

  test('a refresh rotates the refresh token, and the old one then fails', async () => {
    const { refresh } = await flow.tokensFor('refresh@example.test');
    const first = await flow.token({ grant_type: 'refresh_token', refresh_token: refresh });
    expect(first.status).toBe(200);
    expect(String(first.body.refresh_token)).toStartWith('archon_rt_');
    expect(first.body.refresh_token).not.toBe(refresh);
    expect((await flow.callTool(String(first.body.access_token), 'whoami')).status).toBe(200);
    expect(await flow.token({ grant_type: 'refresh_token', refresh_token: refresh })).toMatchObject(
      {
        status: 400,
        body: { error: 'invalid_grant' },
      }
    );
  });

  test('a token for another resource is refused', async () => {
    const cookie = await flow.signIn('resource@example.test');
    const { code, verifier } = await flow.authorize(cookie);
    expect(
      await flow.token({
        grant_type: 'authorization_code',
        code,
        code_verifier: verifier,
        redirect_uri: oauth.REDIRECT_URI,
        resource: 'https://other.example/mcp',
      })
    ).toMatchObject({ status: 400, body: { error: 'invalid_target' } });
    // A stored token whose resource is another one: /mcp refuses it.
    const { access } = await flow.tokensFor('resource-row@example.test');
    const row = tables.remote_agent_auth_oauth_access_token.at(-1);
    if (!row) throw new Error('the access token row was not found');
    expect(row.resources).toEqual([oauth.RESOURCE]);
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
    expect((await flow.callTool(access, 'whoami')).content).toMatchObject({ ok: true });
  });

  test('a write with operator:read gets step-up on both channels, and nothing is written', async () => {
    const access = await accessFor('read-admin@example.test', 'operator:read offline_access');
    await makeAdmin(access);
    const { id } = await operatorTokens.createOperatorToken('kept-after-step-up');
    const before = await operatorTokens.listOperatorTokens();
    const metadata = extractWWWAuthenticateParams(
      await flow.fetch(oauth.RESOURCE, { method: 'POST' })
    ).resourceMetadataUrl?.href;
    expect(metadata).toBe(`${oauth.PUBLIC}/.well-known/oauth-protected-resource/mcp`);
    const bearer = { authorization: `Bearer ${access}` };
    // A legacy client (pre-2026-07-28, no per-request envelope) goes through the SDK's
    // stateless fallback, which checks scopes on its own path.
    const legacy = (name: string, args: Record<string, unknown>) =>
      flow.fetch(oauth.RESOURCE, {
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
    const revoked = await flow.callTool(access, 'operate_write', {
      name: 'operatorTokenRevoke',
      input: { id },
    });
    expect(revoked.content).toMatchObject({ ok: true });
    expect((await operatorTokens.listOperatorTokens()).map(t => t.id)).not.toContain(id);
    const writeOnly = await accessFor('write-only@example.test', 'operator:write offline_access');
    expect((await flow.callTool(writeOnly, 'whoami')).content).toMatchObject({ ok: true });
  });

  test('an OAuth access token is no identity on /api: the request is its session, or nobody', async () => {
    const { access } = await flow.tokensFor('api-token@example.test');
    const bearer = { authorization: `Bearer ${access}` };
    expect((await flow.fetch('/api/operator-token/list', { headers: bearer })).status).toBe(401);
    // Beside another person's session, the session decides who acts.
    const cookie = await flow.signIn('api-session@example.test');
    const res = await flow.fetch('/api/operator/whoami', {
      headers: { ...bearer, Cookie: cookie },
    });
    expect(res.status).toBe(200);
    const { by } = (await res.json()) as { by: { userId: string } };
    const session = tables.remote_agent_auth_user.find(u => u.email === 'api-session@example.test');
    const canonical = await users.findOrCreateUserByPlatformIdentity('web', String(session?.id));
    expect(by.userId).toBe(canonical.id);
  });

  test('whoami names the person a token acts as by their name and email, beside their user id', async () => {
    // Signed up and consenting inside the client's flow, as a hosted client's user does: no
    // request maps them through a web session first.
    const { access } = await flow.tokensFor('ana@example.test', 'Ana');
    const whoami = await flow.callTool(access, 'whoami');
    const person = tables.remote_agent_auth_user.find(u => u.email === 'ana@example.test');
    const canonical = await users.findOrCreateUserByPlatformIdentity('web', String(person?.id));
    expect(whoami.content).toEqual({
      ok: true,
      by: { userId: canonical.id },
      byProof: null,
      role: 'member',
      mayAdmin: false,
      person: { name: 'Ana', email: 'ana@example.test' },
    });
  });

  test('an operator token still acts as its named operator', async () => {
    const { token: opToken } = await operatorTokens.createOperatorToken('factory-agent');
    const whoami = await flow.callTool(opToken, 'whoami');
    // Exactly: an operator's answer names no person.
    expect(whoami.content).toEqual({
      ok: true,
      by: { declared: 'factory-agent' },
      byProof: 'token',
      role: 'operator',
      mayAdmin: true,
    });
    // It holds every scope: a write is never stepped up.
    const { id } = await operatorTokens.createOperatorToken('revoked-by-operator');
    const revoked = await flow.callTool(opToken, 'operate_write', {
      name: 'operatorTokenRevoke',
      input: { id },
    });
    expect(revoked).toMatchObject({ status: 200, content: { ok: true } });
  });
});

describe("a run's files with web login on", () => {
  /** A run someone else started, its report and its log, as both reads name them. */
  async function runOfSomeoneElse() {
    const starter = await users.findOrCreateUserByPlatformIdentity('web', 'starter');
    const { id } = await store.createWorkflowRun({
      workflow_name: 'build',
      user_message: 'Write a report',
      origin: { userId: starter.id },
    });
    const root = join(home, 'workspaces', 'acme', 'web');
    await store.updateWorkflowRun(id, { output_root: root });
    await mkdir(join(root, 'artifacts', 'runs', id), { recursive: true });
    await mkdir(join(root, 'logs'), { recursive: true });
    await writeFile(join(root, 'artifacts', 'runs', id, 'report.md'), '# Report');
    await writeFile(join(root, 'logs', `${id}.jsonl`), '{"type":"assistant"}\n');
    return [
      ['runArtifacts', '/api/run/artifacts', { run: id }, { files: [{ path: 'report.md' }] }],
      [
        'runArtifacts',
        '/api/run/artifacts',
        { run: id, path: 'report.md' },
        { content: '# Report' },
      ],
      ['runLog', '/api/run/log', { run: id }, { content: '{"type":"assistant"}\n' }],
    ] as const;
  }
  const post = (path: string, input: object, token?: string): Promise<Response> =>
    flow.fetch(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(input),
    });

  test('an operator token reads them over HTTP and /mcp until it is revoked', async () => {
    const reads = await runOfSomeoneElse();
    const { id, token } = await operatorTokens.createOperatorToken('elsewhere');
    for (const [name, path, input, result] of reads) {
      const response = await post(path, input, token);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject(result);
      expect(await flow.callTool(token, 'operate_read', { name, input })).toMatchObject({
        status: 200,
        content: { ok: true, ...result },
      });
    }
    await operatorTokens.revokeOperatorToken(id);
    for (const [name, path, input] of reads) {
      expect((await post(path, input)).status).toBe(401);
      expect((await post(path, input, token)).status).toBe(401);
      expect((await flow.callTool(token, 'operate_read', { name, input })).status).toBe(401);
      const unnamed = await mcp.mcpRequest(
        app,
        'tools/call',
        { name: 'operate_read', arguments: { name, input } },
        {}
      );
      expect(unnamed.status).toBe(401);
    }
  });

  // The maintainer's ruling of 2027-01-01 (issue 9188): reading is open to whoever gets in.
  test("a member's client with only operator:read reads them over /mcp", async () => {
    const reads = await runOfSomeoneElse();
    const access = await accessFor('file-reader@example.test', 'operator:read offline_access');
    for (const [name, , input, result] of reads)
      expect((await flow.callTool(access, 'operate_read', { name, input })).content).toMatchObject({
        ok: true,
        ...result,
      });
  });
});

describe('a webhook subscription made with an OAuth access token', () => {
  test('ends no later than the token, and goes on under a renewed one as the same subscription', async () => {
    const first = await flow.tokensFor('webhook@example.test');
    const row = tables.remote_agent_auth_oauth_access_token.at(-1);
    if (!row) throw new Error('the access token row was not found');
    row.expiresAt = new Date(Date.now() + 4 * 60_000);
    const secret = newWebhookSecret();
    const made = await subscribe(app, first.access, { secret });
    const lasts = Date.parse(made.refreshBefore) - Date.now();
    expect(lasts).toBeGreaterThan(3 * 60_000);
    expect(lasts).toBeLessThanOrEqual(4 * 60_000);
    // Less than that when the client asks for less.
    const short = await subscribe(app, first.access, { secret, ttlMs: 2 * 60_000 });
    expect(Date.parse(short.refreshBefore) - Date.now()).toBeLessThanOrEqual(2 * 60_000);

    const { body } = await flow.token({
      grant_type: 'refresh_token',
      refresh_token: first.refresh,
    });
    const renewed = String(body.access_token);
    const refreshed = await subscribe(app, renewed, { secret });
    expect(refreshed.id).toBe(made.id);
    expect(Date.parse(refreshed.refreshBefore) - Date.now()).toBeGreaterThan(9 * 60_000);

    // The first token's end no longer matters; the renewed one's does.
    row.expiresAt = new Date(Date.now() - 1000);
    expect((await subscribeRequest(app, first.access, { secret })).status).toBe(401);
    install.items = [openAsk('while-renewed')];
    install.move();
    expect((await receiver.received(1)).map(({ body }) => body.data.ref)).toEqual([
      'while-renewed',
    ]);
    const renewedRow = tables.remote_agent_auth_oauth_access_token.at(-1);
    if (!renewedRow) throw new Error('the renewed access token row was not found');
    renewedRow.expiresAt = new Date(Date.now() - 1000);
    install.items = [];
    install.move();
    await Bun.sleep(2500);
    expect(receiver.events).toHaveLength(1);
    expect((await subscribeRequest(app, renewed, { secret })).status).toBe(401);
  });
});

describe('RFC 7009 revocation at /oauth2/revoke', () => {
  test('a client revokes its access token: 200, and /mcp refuses the token next', async () => {
    const { access } = await flow.tokensFor('revoke-access@example.test');
    expect((await flow.callTool(access, 'whoami')).status).toBe(200);
    expect(await flow.revoke(access)).toBe(200);
    expect((await flow.callTool(access, 'whoami')).status).toBe(401);
  });

  test('a token that expires while its event stream is open gets no event: the stream ends', async () => {
    const { access } = await flow.tokensFor('expire-stream@example.test');
    const stream = await mcp.mcpEventStream(app, access);
    expect((await stream.next()).method).toBe('notifications/events/active');
    const row = tables.remote_agent_auth_oauth_access_token.at(-1);
    if (!row) throw new Error('the access token row was not found');
    row.expiresAt = new Date(Date.now() - 1000);
    install.items = [openAsk('after-expiry')];
    install.move();
    expect((await stream.next()).method).toBe('notifications/events/terminated');
  });

  test('an unknown token answers 200', async () => {
    expect(await flow.revoke('archon_at_nope')).toBe(200);
  });

  test("one client cannot revoke another's token: 200, and the token still acts", async () => {
    const { access } = await flow.tokensFor('revoke-other@example.test');
    expect(await otherFlow.revoke(access)).toBe(200);
    expect((await flow.callTool(access, 'whoami')).status).toBe(200);
  });
});
