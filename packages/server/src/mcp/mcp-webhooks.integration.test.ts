// @archon-test-isolated
/**
 * Attention changes POSTed to a client's callback, through the server's gate, `/mcp` and the
 * SDK's webhook engine, with the subscriptions in a scratch SQLite home. `webhookReceiver` is
 * the client's end; the network rules are `services/outgoing-webhook.test.ts`.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { removeTempTree } from '@archon/paths/test-utils';
import type { WebhookPost } from '../test-support/webhook-receiver';

const home = await mkdtemp(join(tmpdir(), 'archon-mcp-webhooks-'));
process.env.ARCHON_HOME = home;
process.env.DATABASE_URL = '';
const ON = { ARCHON_MCP_WEBHOOKS: 'true', ARCHON_PUBLIC_URL: 'https://archon.example.com' };
const { closeDatabase, getDatabase, getSqliteDbPath } = await import('@archon/core/db/connection');
const { SqliteAdapter } = await import('@archon/core/db/adapters/sqlite');
const operatorTokens = await import('@archon/core/db/operator-tokens');
const { createCodebase } = await import('@archon/core/db/codebases');
const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
const { createWorkflowHostStore } = await import('@archon/core/workflows/sql-host');
const { operatorDepsWith } = await import('@archon/core/test/operator-deps');
const { mcpAnswer, mcpEventStream, mcpRequest } = await import('../test-support/operation-surface');
const { registerApiGate } = await import('../routes/api-gate');
const { registerMcpRoute } = await import('./mcp-route');
const { MCP_WEBHOOKS_OFF_HINTS } = await import('./mcp-webhooks');
const { attentionInstall, openAsk } = await import('../test-support/attention-install');
const { openStoreAsk, storeQueue } = await import('../test-support/store-attention');
const { CALLBACK, newWebhookSecret, signedWith, subscribe, subscribeRequest, webhookReceiver } =
  await import('../test-support/webhook-receiver');

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(home);
});

const codebases = createWorkflowHostStore().codebases;

/** `/mcp` over `queue` with this environment, which the route reads once, when registered. */
function appOver(queue: OperatorDeps['queue'], env: Record<string, string> = ON) {
  const receiver = webhookReceiver();
  const app = new OpenAPIHono();
  registerApiGate(app);
  Object.assign(process.env, env);
  try {
    registerMcpRoute(
      app,
      operatorDepsWith({ queue, runTargets: { store: createWorkflowStore(), codebases } }),
      receiver.sender
    );
  } finally {
    for (const name of Object.keys(ON)) delete process.env[name];
  }
  return { app, receiver };
}

/** An install filled by hand, `/mcp` over it, and a client with a token and secret of its own. */
async function serve(env?: Record<string, string>) {
  const install = attentionInstall();
  const { id: tokenId, token } = await operatorTokens.createOperatorToken('webhooks');
  return {
    install,
    ...appOver(install.queue, env),
    token,
    revoke: () => operatorTokens.revokeOperatorToken(tokenId),
    secret: newWebhookSecret(),
  };
}

const named = ({ body: { data } }: WebhookPost) => `${data.ref} ${data.change}`;
/** Longer than the SDK takes to come back to a subscription, so a change would have been sent. */
const settle = () => Bun.sleep(2500);

async function row(id: string): Promise<Record<string, unknown> | undefined> {
  const { rows } = await getDatabase().query<Record<string, unknown>>(
    'SELECT * FROM remote_agent_mcp_event_subscriptions WHERE id = $1',
    [id]
  );
  return rows[0];
}
async function rowsFor(url: string): Promise<number> {
  const { rows } = await getDatabase().query(
    'SELECT id FROM remote_agent_mcp_event_subscriptions WHERE callback_url = $1',
    [url]
  );
  return rows.length;
}
async function untilGone(id: string): Promise<void> {
  for (let tries = 0; (await row(id)) !== undefined && tries < 200; tries += 1) await Bun.sleep(20);
  expect(await row(id)).toBeUndefined();
}

describe.concurrent('attention.changed by webhook', () => {
  test('is offered beside push, in the standard capability and in the draft one ChatGPT reads', async () => {
    const { app, token } = await serve();
    const bearer = { authorization: `Bearer ${token}` };
    const listed = await mcpAnswer(await mcpRequest(app, 'events/list', {}, bearer));
    expect(listed.result?.events).toEqual([
      expect.objectContaining({ name: 'attention.changed', delivery: ['push', 'webhook'] }),
    ]);
    const discovered = await mcpAnswer(await mcpRequest(app, 'server/discover', {}, bearer));
    expect(discovered.result?.capabilities).toMatchObject({
      events: {},
      extensions: { 'io.modelcontextprotocol/events': {} },
    });
  });

  test('a callback that fails its verification gets no event, and nothing is stored', async () => {
    const { app, install, receiver, token, secret } = await serve();
    receiver.echo = () => 'something else';
    const url = 'https://unverified.example/events';
    const answer = await mcpAnswer(await subscribeRequest(app, token, { secret, url }));
    expect(answer.error?.message).toContain('verification failed');
    expect(receiver.controls.map(({ body }) => body.type)).toEqual(['verification']);
    expect(await rowsFor(url)).toBe(0);
    install.items = [openAsk('a')];
    install.move();
    await settle();
    expect(receiver.events).toEqual([]);
  });

  test('a callback that is not https is refused, and nothing is sent', async () => {
    const { app, receiver, token, secret } = await serve();
    const url = 'http://client.example/events';
    const answer = await mcpAnswer(await subscribeRequest(app, token, { secret, url }));
    expect(answer.error?.message).toContain('https');
    expect(receiver.controls).toEqual([]);
  });

  test('a change another process commits is POSTed, signed with the secret the client gave, which is stored encrypted', async () => {
    const store = createWorkflowStore();
    const { id: codebaseId } = await createCodebase({ name: 'signed', default_cwd: '/signed' });
    await openStoreAsk(store, codebaseId, 'issue-1');
    const { app, receiver } = appOver(storeQueue(store));
    const { token } = await operatorTokens.createOperatorToken('signed');
    const secret = newWebhookSecret();
    const before = Date.now();
    const subscription = await subscribe(app, token, { secret, arguments: { project: 'signed' } });
    const lasts = Date.parse(subscription.refreshBefore) - before;
    expect(lasts).toBeGreaterThan(9 * 60_000);
    expect(lasts).toBeLessThan(11 * 60_000);

    const stored = JSON.stringify(await row(subscription.id));
    expect(stored).toContain('"callback_url"');
    for (const hidden of [secret, secret.slice('whsec_'.length), token])
      expect(stored).not.toContain(hidden);

    const listed = await mcpAnswer(
      await mcpRequest(
        app,
        'tools/call',
        { name: 'attention_list', arguments: { project: 'signed' } },
        { authorization: `Bearer ${token}` }
      )
    );
    const { items } = listed.result?.structuredContent as { items: { ref: string }[] };
    const writer = new SqliteAdapter(getSqliteDbPath());
    try {
      await writer.query(
        "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ($1, 'other', '2099-01-01T00:00:00.000Z')",
        [items[0]?.ref]
      );
      const [event] = await receiver.received(1);
      if (event === undefined) throw new Error('no event');
      expect(event.body).toMatchObject({
        name: 'attention.changed',
        data: { change: 'changed', ref: items[0]?.ref, kind: 'ask', item: 'issue-1' },
      });
      expect(signedWith(event, secret)).toBe(true);
      expect(signedWith(event, newWebhookSecret())).toBe(false);
    } finally {
      await writer.close();
    }
  });

  test('a secret rotated while the subscription waits signs the next event, beside the previous one', async () => {
    const { app, install, receiver, token, secret } = await serve();
    const { id } = await subscribe(app, token, { secret });
    await settle();
    const next = newWebhookSecret();
    expect((await subscribe(app, token, { secret: next })).id).toBe(id);
    const stored = JSON.stringify(await row(id));
    for (const hidden of [secret, next]) expect(stored).not.toContain(hidden);
    install.items = [openAsk('a')];
    install.move();
    const [event] = await receiver.received(1);
    if (event === undefined) throw new Error('no event');
    expect([signedWith(event, next), signedWith(event, secret)]).toEqual([true, true]);
  });

  test('an idle subscription reads the feed once, when it is made, and again only when attention moves', async () => {
    const { app, install, receiver, token, secret } = await serve();
    install.items = [openAsk('open before')];
    await subscribe(app, token, { secret });
    // Several times the second the SDK leaves between two checks.
    await Bun.sleep(4500);
    expect(install.reads).toBe(1);
    expect(receiver.events).toEqual([]);
    install.items = [];
    install.move();
    expect((await receiver.received(1)).map(named)).toEqual(['open before closed']);
    expect(install.reads).toBe(2);
  });

  test('a subscription past its lifetime gets no event, and its row is gone', async () => {
    const { app, install, receiver, token, secret } = await serve();
    const { id } = await subscribe(app, token, { secret });
    await settle();
    // The SDK grants no less than a minute, so the stored end is moved instead of waited for.
    await getDatabase().query(
      'UPDATE remote_agent_mcp_event_subscriptions SET expires_at = $1 WHERE id = $2',
      [new Date(Date.now() - 1000).toISOString(), id]
    );
    install.items = [openAsk('a')];
    install.move();
    await untilGone(id);
    await settle();
    expect(receiver.events).toEqual([]);
    expect(install.waiters()).toBe(0);
  });

  test('a token revoked while its subscription waits gets no event after that and cannot refresh it', async () => {
    const { app, install, receiver, token, revoke, secret } = await serve();
    const { id } = await subscribe(app, token, { secret });
    await settle();
    await revoke();
    install.items = [openAsk('a')];
    install.move();
    await untilGone(id);
    expect((await subscribeRequest(app, token, { secret })).status).toBe(401);
    await settle();
    expect(receiver.events).toEqual([]);
    expect(install.waiters()).toBe(0);
  });

  test('a token revoked while a failed delivery waits for its retry ends the retry', async () => {
    const { app, install, receiver, token, revoke, secret } = await serve();
    const { id } = await subscribe(app, token, { secret });
    receiver.status = 500;
    install.items = [openAsk('a')];
    install.move();
    await receiver.received(1);
    await revoke();
    receiver.status = 200;
    // The SDK's first retry comes 5 seconds after the failure.
    await Bun.sleep(5800);
    expect(receiver.events).toHaveLength(1);
    await untilGone(id);
  });

  test('a cursor this install did not hand out leads to the open set once, and the next refresh is normal', async () => {
    const { app, install, receiver, token, secret } = await serve();
    install.items = [openAsk('a'), openAsk('b')];
    const made = await subscribe(app, token, { secret, cursor: 'not-a-cursor' });
    expect(made.truncated).toBe(true);
    const events = await receiver.received(2);
    expect(events.map(named).sort()).toEqual(['a opened', 'b opened']);
    await settle();
    const cursor = events.at(-1)?.body.cursor;
    expect((await subscribe(app, token, { secret, cursor })).truncated).toBe(false);
    await settle();
    expect(receiver.events).toHaveLength(2);
    install.items = [openAsk('a')];
    install.move();
    expect((await receiver.received(3)).slice(2).map(named)).toEqual(['b closed']);
  });

  test('a subscription over one project gets no event for another, and an unknown project is refused', async () => {
    const { app, install, receiver, token, secret } = await serve();
    const { id } = await createCodebase({ name: 'mine', default_cwd: '/mine' });
    const project = { key: 'local/mine', codebaseId: id, name: 'mine' };
    await subscribe(app, token, { secret, arguments: { project: 'mine' } });
    install.items = [openAsk('elsewhere'), openAsk('here', { project })];
    install.move();
    await receiver.received(1);
    await settle();
    expect(receiver.events.map(named)).toEqual(['here opened']);
    const refused = await mcpAnswer(
      await subscribeRequest(app, token, { secret, arguments: { project: 'no-such-project' } })
    );
    expect(refused.error?.message).toContain('no-such-project');
  });

  test('push works beside a webhook of the same client: one change reaches both', async () => {
    const { app, install, receiver, token, revoke, secret } = await serve();
    const stream = await mcpEventStream(app, token);
    expect((await stream.next()).method).toBe('notifications/events/active');
    await subscribe(app, token, { secret });
    install.items = [openAsk('a')];
    install.move();
    expect((await receiver.received(1)).map(named)).toEqual(['a opened']);
    expect((await stream.next()).params).toMatchObject({ data: { change: 'opened', ref: 'a' } });
    await revoke();
    install.items = [];
    install.move();
    expect((await stream.next()).method).toBe('notifications/events/terminated');
  });

  test('a token lookup that fails sends nothing, and the change is sent once it works again', async () => {
    const { app, install, receiver, token, secret } = await serve();
    await subscribe(app, token, { secret });
    await settle();
    // Only this test's token: the other tests look theirs up meanwhile.
    const mine = operatorTokens.operatorTokenHash(token);
    const working = operatorTokens.operatorTokenName;
    let lookups = 0;
    const lookup = spyOn(operatorTokens, 'operatorTokenName').mockImplementation(async hash => {
      if (hash === mine && (lookups += 1) === 1) throw new Error('the database is away');
      return working(hash);
    });
    try {
      install.items = [openAsk('a')];
      install.move();
      expect((await receiver.received(1)).map(named)).toEqual(['a opened']);
      expect(lookups).toBeGreaterThan(1);
    } finally {
      lookup.mockRestore();
    }
  });

  test.each([
    ['not_turned_on', { ARCHON_PUBLIC_URL: ON.ARCHON_PUBLIC_URL }],
    ['bad_value', { ...ON, ARCHON_MCP_WEBHOOKS: 'ture' }],
    ['no_public_url', { ARCHON_MCP_WEBHOOKS: 'true' }],
    ['public_url_not_https', { ...ON, ARCHON_PUBLIC_URL: 'http://localhost:3090' }],
  ] as const)(
    'off (%s): not offered, refused with how to turn it on, nothing stored or sent',
    async (reason, env) => {
      const { app, receiver, token, secret } = await serve(env);
      const bearer = { authorization: `Bearer ${token}` };
      const listed = await mcpAnswer(await mcpRequest(app, 'events/list', {}, bearer));
      expect(listed.result?.events).toEqual([expect.objectContaining({ delivery: ['push'] })]);
      const discovered = await mcpAnswer(await mcpRequest(app, 'server/discover', {}, bearer));
      expect(discovered.result?.capabilities).not.toHaveProperty('events');
      const url = `https://off.example/${reason}`;
      const refused = await mcpAnswer(await subscribeRequest(app, token, { secret, url }));
      expect(refused.error?.message).toContain(MCP_WEBHOOKS_OFF_HINTS[reason]);
      expect(await rowsFor(url)).toBe(0);
      expect(receiver.controls).toEqual([]);
    }
  );
});

// Alone: the key it changes is the install's, so every other subscription would be unreadable.
test('after the credential key changes, a client can subscribe the same callback again', async () => {
  const { app, install, token, secret } = await serve();
  const { id } = await subscribe(app, token, { secret });
  const savedKey = process.env.TOKEN_ENCRYPTION_KEY;
  process.env.TOKEN_ENCRYPTION_KEY = 'b'.repeat(64);
  try {
    const restarted = appOver(install.queue);
    const ended = await mcpAnswer(
      await mcpRequest(
        restarted.app,
        'events/unsubscribe',
        { name: 'attention.changed', delivery: { mode: 'webhook', url: CALLBACK } },
        { authorization: `Bearer ${token}` }
      )
    );
    expect(ended.error?.message).toBe('Subscription not found');
    expect((await subscribe(restarted.app, token, { secret })).id).toBe(id);
    install.items = [openAsk('a')];
    install.move();
    const [event] = await restarted.receiver.received(1);
    if (event === undefined) throw new Error('no event');
    expect(named(event)).toBe('a opened');
    expect(signedWith(event, secret)).toBe(true);
  } finally {
    if (savedKey === undefined) delete process.env.TOKEN_ENCRYPTION_KEY;
    else process.env.TOKEN_ENCRYPTION_KEY = savedKey;
  }
});
