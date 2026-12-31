// @archon-test-postgres
/**
 * OAuth grants end to end on PostgreSQL, the one store that holds them: a hosted client signs a
 * person in through a real Better Auth on a scratch database, an admin lists and revokes the
 * grant through the operator table on `/mcp`, and the client revokes its own refresh token at
 * the RFC 7009 endpoint, which also ends its webhook subscription. Core and Better Auth share
 * the scratch database, as on an install. Skipped without `ARCHON_TEST_PG_URL`; CI's
 * postgres-parity job runs it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { Pool } from 'pg';
import { removeTempTree } from '@archon/paths/test-utils';
import { attentionInstall, openAsk } from '../test-support/attention-install';
import { newWebhookSecret, signedWith, webhookReceiver } from '../test-support/webhook-receiver';

const postgresUrl = process.env.ARCHON_TEST_PG_URL;
const ENV_KEYS = [
  'ARCHON_HOME',
  'DATABASE_URL',
  'BETTER_AUTH_SECRET',
  'ARCHON_PUBLIC_URL',
  'ARCHON_AUTH_OPEN_SIGNUP',
  'ARCHON_MCP_WEBHOOKS',
] as const;
const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));

let home = '';
let admin: Pool | undefined;
let scratch: string | undefined;
let flow: ReturnType<typeof import('../test-support/mcp-oauth-flow').mcpOAuthFlow>;
let clientId = '';
let endpoint: OpenAPIHono;
const install = attentionInstall();
const receiver = webhookReceiver();
/** An operator token: the admin who lists and revokes grants, and proof operator tokens stay. */
let operator = '';

interface Grant {
  userId: string;
  userName: string;
  clientId: string;
  clientName: string | null;
  scopes: string[];
  createdAt: string;
  lastIssuedAt: string | null;
}

describe.skipIf(!postgresUrl)('OAuth grants on PostgreSQL', () => {
  beforeAll(async () => {
    if (!postgresUrl) throw new Error('ARCHON_TEST_PG_URL is required');
    home = await mkdtemp(join(tmpdir(), 'archon-mcp-oauth-grants-'));
    admin = new Pool({ connectionString: postgresUrl });
    scratch = `archon_oauth_grants_${crypto.randomUUID().replaceAll('-', '')}`;
    await admin.query(`CREATE DATABASE "${scratch}"`);
    const url = new URL(postgresUrl);
    url.pathname = `/${scratch}`;
    process.env.ARCHON_HOME = home;
    process.env.DATABASE_URL = url.toString();
    process.env.BETTER_AUTH_SECRET = 'a-secure-better-auth-secret-with-32-characters';
    process.env.ARCHON_PUBLIC_URL = 'https://archon.example.com';
    process.env.ARCHON_AUTH_OPEN_SIGNUP = 'true';
    process.env.ARCHON_MCP_WEBHOOKS = 'true';

    // Core opens the scratch database first and creates the schema, Better Auth's tables too.
    const { getDatabase } = await import('@archon/core/db/connection');
    await getDatabase().query('SELECT 1');
    const users = await import('@archon/core/db/users');
    const operatorTokens = await import('@archon/core/db/operator-tokens');
    const oauthGrants = await import('@archon/core/db/oauth-grants');
    const oauth = await import('../test-support/mcp-oauth-flow');
    const { operatorDepsWith } = await import('@archon/core/test/operator-deps');
    const { registerApiGate } = await import('../routes/api-gate');
    const { registerMcpRoute } = await import('../mcp/mcp-route');
    const { registerOperationRoutes } = await import('../routes/api.operator-operations');
    const { operatorOperations } = await import('@archon/core/operations/operator-operations');
    const { mountWebAuth } = await import('../server-routes');
    const { getAuth, resetAuthForTest } = await import('./instance');
    resetAuthForTest();
    const auth = getAuth();
    if (!auth) throw new Error('auth was not built');

    const deps = operatorDepsWith({
      queue: install.queue,
      userOf: users.getUserById,
      operatorTokens,
      oauthGrants,
    });
    const app = new OpenAPIHono();
    mountWebAuth(app);
    registerApiGate(app);
    registerOperationRoutes(app, operatorOperations, deps);
    registerMcpRoute(app, deps, receiver.sender);
    endpoint = app;
    flow = oauth.mcpOAuthFlow(app);
    clientId = oauth.CLIENT_ID;
    await flow.registerClient(auth, 'Hosted Client');
    operator = (await operatorTokens.createOperatorToken('grant-admin')).token;
  });

  afterAll(async () => {
    const { closeAuth } = await import('./instance');
    await closeAuth();
    const { closeDatabase } = await import('@archon/core/db/connection');
    await closeDatabase();
    if (admin && scratch) {
      try {
        await admin.query(`DROP DATABASE "${scratch}" WITH (FORCE)`);
      } finally {
        await admin.end();
      }
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    await removeTempTree(home);
  });

  /** The admin's call of an operator operation on `/mcp`, as an MCP client makes it: its reply. */
  async function operate(
    tool: 'operate_read' | 'operate_write',
    name: string,
    input: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const { status, content } = await flow.callTool(operator, tool, { name, input });
    expect(status).toBe(200);
    if (!content) throw new Error(`${name} answered no content`);
    return content;
  }

  async function listed(): Promise<{ answer: Record<string, unknown>; grants: Grant[] }> {
    const answer = await operate('operate_read', 'oauthGrantList', {});
    expect(answer).toMatchObject({ ok: true });
    return { answer, grants: answer.grants as Grant[] };
  }

  async function grantOf(userName: string): Promise<Grant | undefined> {
    return (await listed()).grants.find(grant => grant.userName === userName);
  }

  test('list shows a new grant by who, client, scopes and times, without any token', async () => {
    const scope = 'operator:read operator:write offline_access';
    const { code, verifier } = await flow.authorize(await flow.signIn('listed@example.test'), {
      scope,
    });
    const { body } = await flow.exchange(code, verifier);
    const [access, refresh] = [String(body.access_token), String(body.refresh_token)];
    const { answer } = await listed();
    const grant = await grantOf('listed@example.test');
    expect(grant).toEqual({
      userId: expect.any(String),
      userName: 'listed@example.test',
      clientId,
      clientName: 'Hosted Client',
      scopes: ['offline_access', 'operator:read', 'operator:write'],
      createdAt: expect.any(String),
      lastIssuedAt: expect.any(String),
    });
    const { getDatabase } = await import('@archon/core/db/connection');
    const stored = await getDatabase().query<{ token: string }>(
      `SELECT token FROM remote_agent_auth_oauth_access_token
       UNION ALL SELECT token FROM remote_agent_auth_oauth_refresh_token`
    );
    const secrets = [access, refresh, ...stored.rows.map(row => row.token)];
    expect(secrets.length).toBeGreaterThan(2);
    const shown = JSON.stringify(answer);
    for (const secret of secrets) expect(shown).not.toContain(secret);
  });

  test('revoking a grant refuses its access and refresh tokens next, and leaves operator tokens', async () => {
    const { access, refresh } = await flow.tokensFor('revoked@example.test');
    expect((await flow.callTool(access, 'whoami')).status).toBe(200);
    const grant = await grantOf('revoked@example.test');
    if (!grant) throw new Error('the grant was not listed');
    const key = { clientId: grant.clientId, userId: grant.userId };

    expect(await operate('operate_write', 'oauthGrantRevoke', key)).toEqual({ ok: true, ...key });
    expect((await flow.callTool(access, 'whoami')).status).toBe(401);
    const refreshed = await flow.token({ grant_type: 'refresh_token', refresh_token: refresh });
    expect(refreshed.status).toBe(400);
    expect((await flow.callTool(operator, 'whoami')).status).toBe(200);
    expect(await grantOf('revoked@example.test')).toBeUndefined();
    expect(await operate('operate_write', 'oauthGrantRevoke', key)).toMatchObject({
      ok: false,
      refusal: { code: 'unknown_grant' },
    });
  });

  test("a client's RFC 7009 revocation of its refresh token ends the whole grant", async () => {
    const first = await flow.tokensFor('self-revoked@example.test');
    const rotated = await flow.token({ grant_type: 'refresh_token', refresh_token: first.refresh });
    expect(rotated.status).toBe(200);
    const second = {
      access: String(rotated.body.access_token),
      refresh: String(rotated.body.refresh_token),
    };
    // The access token from before the refresh still acts: the provider keeps it.
    expect((await flow.callTool(first.access, 'whoami')).status).toBe(200);

    expect(await flow.revoke(second.refresh)).toBe(200);
    expect((await flow.callTool(first.access, 'whoami')).status).toBe(401);
    expect((await flow.callTool(second.access, 'whoami')).status).toBe(401);
    expect(await grantOf('self-revoked@example.test')).toBeUndefined();
  });

  test('a webhook subscription is stored, refreshed under a new secret, and ends with its grant', async () => {
    const { getDatabase } = await import('@archon/core/db/connection');
    const { subscribe } = await import('../test-support/webhook-receiver');
    const rows = async () =>
      (await getDatabase().query('SELECT * FROM remote_agent_mcp_event_subscriptions')).rows;
    const { access, refresh } = await flow.tokensFor('webhook@example.test');
    const [secret, next] = [newWebhookSecret(), newWebhookSecret()];
    const { id } = await subscribe(endpoint, access, { secret });
    expect((await subscribe(endpoint, access, { secret: next })).id).toBe(id);
    install.items = [openAsk('a')];
    install.move();
    const [event] = await receiver.received(1);
    if (event === undefined) throw new Error('no event');
    expect([signedWith(event, next), signedWith(event, secret)]).toEqual([true, true]);
    const stored = JSON.stringify(await rows());
    expect(stored).toContain(id);
    for (const hidden of [secret, next, access]) expect(stored).not.toContain(hidden);

    expect(await flow.revoke(refresh)).toBe(200);
    install.items = [];
    install.move();
    for (let tries = 0; (await rows()).length > 0 && tries < 200; tries += 1) await Bun.sleep(20);
    expect(await rows()).toEqual([]);
    expect(receiver.events).toHaveLength(1);
  });
});
