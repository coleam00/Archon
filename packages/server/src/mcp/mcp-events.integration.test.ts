// @archon-test-isolated
/**
 * Attention changes pushed over `/mcp`, through the server's gate and the SDK's stream, as a
 * 2026-07-28 client reads them. All but one test fill the queue by hand (`attentionInstall`);
 * "another process" runs over the SQL store, with the write made through a second handle.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { OperatorDeps } from '@archon/core/operations/operator-operations';
import { removeTempTree } from '@archon/paths/test-utils';
import type { McpEventStream, McpStreamMessage } from '../test-support/operation-surface';

const home = await mkdtemp(join(tmpdir(), 'archon-mcp-events-'));
process.env.ARCHON_HOME = home;
process.env.DATABASE_URL = '';
const { closeDatabase, getSqliteDbPath } = await import('@archon/core/db/connection');
const { SqliteAdapter } = await import('@archon/core/db/adapters/sqlite');
const operatorTokens = await import('@archon/core/db/operator-tokens');
const { createCodebase } = await import('@archon/core/db/codebases');
const { attentionQueueSource } = await import('@archon/core/operations/attention-queue');
const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
const { createWorkflowHostStore } = await import('@archon/core/workflows/sql-host');
const { operatorDepsWith } = await import('@archon/core/test/operator-deps');
const { mcpAnswer, mcpEventStream, mcpRequest } = await import('../test-support/operation-surface');
const { registerApiGate } = await import('../routes/api-gate');
const { registerMcpRoute } = await import('./mcp-route');
const { attentionInstall, openAsk } = await import('../test-support/attention-install');

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(home);
});

const { token } = await operatorTokens.createOperatorToken('events');
const bearer = { authorization: `Bearer ${token}` };
const codebases = createWorkflowHostStore().codebases;

function appOver(queue: OperatorDeps['queue']): OpenAPIHono {
  const app = new OpenAPIHono();
  registerApiGate(app);
  registerMcpRoute(
    app,
    operatorDepsWith({ queue, runTargets: { store: createWorkflowStore(), codebases } })
  );
  return app;
}

/** An install filled by hand, and `/mcp` over it. */
function serve() {
  const install = attentionInstall();
  return { install, app: appOver(install.queue) };
}

async function tool(app: OpenAPIHono, name: string, args: Record<string, unknown>) {
  const answer = await mcpAnswer(
    await mcpRequest(app, 'tools/call', { name, arguments: args }, bearer)
  );
  return (answer.result as { structuredContent: Record<string, unknown> }).structuredContent as {
    cursor: string;
    outcome?: string;
    items: { ref: string }[];
    open: string[];
  };
}

interface Delivered {
  eventId: string;
  cursor: string;
  data: { change: string; ref: string };
}

/** The next message, which must be an event. */
async function nextEvent(stream: McpEventStream): Promise<Delivered> {
  const message = await stream.next();
  expect(message.method).toBe('notifications/events/event');
  return message.params as unknown as Delivered;
}

async function nextEvents(stream: McpEventStream, count: number): Promise<Delivered[]> {
  const events: Delivered[] = [];
  while (events.length < count) events.push(await nextEvent(stream));
  return events;
}

/** The message that opens a stream, before any event. */
async function active(stream: McpEventStream): Promise<{ cursor: string; truncated: boolean }> {
  const message = await stream.next();
  expect(message.method).toBe('notifications/events/active');
  return message.params as unknown as { cursor: string; truncated: boolean };
}

const named = ({ data }: Delivered) => `${data.ref} ${data.change}`;
const terminated = (message: McpStreamMessage) =>
  message.method === 'notifications/events/terminated';

/** Nothing arrives, for longer than the shortest gap between two deliveries. */
const quiet = (stream: McpEventStream) =>
  expect(stream.next(1300)).rejects.toThrow('No message came in time.');

describe.concurrent('attention.changed over events/stream', () => {
  test('a stream from a cursor delivers what attention_wait returns for it, closed items included, and nothing twice', async () => {
    const { install, app } = serve();
    install.items = [openAsk('a'), openAsk('b'), openAsk('c')];
    const { cursor } = await tool(app, 'attention_list', {});
    install.items = [openAsk('b', { labels: { lane: 'x' } }), openAsk('c'), openAsk('d')];

    const waited = await tool(app, 'attention_wait', { after: cursor, timeout: 0 });
    const stream = await mcpEventStream(app, token, { cursor });
    await active(stream);
    const events = await nextEvents(stream, 3);
    expect(events.map(named)).toEqual(['a closed', 'b changed', 'd opened']);
    expect(events.flatMap(e => (e.data.change === 'closed' ? [] : [e.data.ref]))).toEqual(
      waited.items.map(item => item.ref)
    );
    expect(waited.open).not.toContain('a');
    await quiet(stream);
    await stream.drop();

    // Either reader goes on from the stream's cursor, and both see nothing left.
    const after = events.at(-1)?.cursor ?? '';
    expect(await tool(app, 'attention_wait', { after, timeout: 0 })).toMatchObject({
      outcome: 'timeout',
    });
    const resumed = await mcpEventStream(app, token, { cursor: after });
    expect((await active(resumed)).truncated).toBe(false);
    await quiet(resumed);
    await resumed.drop();
  });

  test('an idle stream reads nothing after it opened, and a dropped one leaves no waiter', async () => {
    const { install, app } = serve();
    install.items = [openAsk('a')];
    const stream = await mcpEventStream(app, token);
    await active(stream);
    expect(install.reads).toBe(1);
    // Longer than the 5 s the SDK re-reads a stream at unless told otherwise.
    await expect(stream.next(5500)).rejects.toThrow('No message came in time.');
    expect(install.reads).toBe(1);

    install.items = [];
    install.move();
    expect(named(await nextEvent(stream))).toBe('a closed');
    expect(install.reads).toBe(2);
    expect(install.waiters()).toBe(1);
    await stream.drop();
    for (let tries = 0; install.waiters() > 0 && tries < 100; tries += 1) await Bun.sleep(10);
    expect(install.waiters()).toBe(0);
  });

  test('a change another process commits reaches an open stream', async () => {
    const store = createWorkflowStore();
    const { id: codebaseId } = await createCodebase({ name: 'events', default_cwd: '/events' });
    const run = await store.createWorkflowRun({
      workflow_name: 'build',
      user_message: '',
      codebase_id: codebaseId,
      item_key: 'issue-1',
    });
    await store.claimPendingWorkflowRun(run.id);
    await store.pauseWorkflowRunForWait(
      run.id,
      {
        owner: 'node',
        nodeId: 'decide',
        kind: 'attention',
        form: 'select',
        options: [{ id: 'apply' }, { id: 'discard' }],
        pauseId: 'decide-1',
        waitingSince: new Date().toISOString(),
        message: 'Apply the changes?',
      },
      { kind: 'started', stepName: 'decide' }
    );
    const app = appOver(
      attentionQueueSource(store, {
        findLatestByCodebaseAndWorkingPath: async () => null,
        listActive: async () => [],
      })
    );
    const listed = await tool(app, 'attention_list', { project: 'events' });
    const ref = listed.items[0]?.ref;
    const stream = await mcpEventStream(app, token, {
      cursor: listed.cursor,
      arguments: { project: 'events' },
    });
    await active(stream);
    const writer = new SqliteAdapter(getSqliteDbPath());
    try {
      await writer.query(
        "INSERT INTO remote_agent_attention_claims (ref, by_declared, lease_ends_at) VALUES ($1, 'other', '2099-01-01T00:00:00.000Z')",
        [ref]
      );
      const { data } = await nextEvent(stream);
      expect(data).toMatchObject({ change: 'changed', ref, kind: 'ask', item: 'issue-1' });
    } finally {
      await stream.drop();
      await writer.close();
    }
  });

  test('a stream dropped within a page goes on from its last cursor, losing nothing, a replayed event under its old id', async () => {
    const { install, app } = serve();
    const { cursor } = await tool(app, 'attention_list', {});
    install.items = [openAsk('a'), openAsk('b'), openAsk('c')];
    const stream = await mcpEventStream(app, token, { cursor });
    await active(stream);
    const seen = await nextEvent(stream);
    await stream.drop();
    install.items = [...install.items, openAsk('d')];

    const resumed = await mcpEventStream(app, token, { cursor: seen.cursor });
    await active(resumed);
    const events = await nextEvents(resumed, 4);
    expect(events.map(named)).toEqual(['a opened', 'b opened', 'c opened', 'd opened']);
    expect(events[0]?.eventId).toBe(seen.eventId);
    await resumed.drop();
  });

  test('a stream from now delivers nothing already open, and more changes than a page holds arrive once each', async () => {
    const { install, app } = serve();
    const asks = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        openAsk(`${prefix}${String(index).padStart(3, '0')}`)
      );
    install.items = asks('old', 150);
    const stream = await mcpEventStream(app, token);
    await active(stream);
    install.items = [...install.items, ...asks('new', 250)];
    install.move();
    const events = await nextEvents(stream, 250);
    expect(events.map(named)).toEqual(asks('new', 250).map(({ ref }) => `${ref} opened`));
    // Three pages, each its own cursor on its last event.
    expect(new Set(events.map(event => event.cursor)).size).toBe(4);
    await quiet(stream);
    await stream.drop();
  });

  test.each(['not-a-cursor', 'af1.W10.AAAAAAAAAAAAAAAAAAAAAA'])(
    'a cursor this install did not hand out leads to the open set, and the stream goes on: %s',
    async cursor => {
      const { install, app } = serve();
      install.items = [openAsk('a'), openAsk('b')];
      const stream = await mcpEventStream(app, token, { cursor });
      expect((await active(stream)).truncated).toBe(true);
      expect((await nextEvents(stream, 2)).map(named)).toEqual(['a opened', 'b opened']);
      install.items = [openAsk('b')];
      install.move();
      expect(named(await nextEvent(stream))).toBe('a closed');
      await stream.drop();
    }
  );

  test('a stream over a project and a label gets no event for an item outside them', async () => {
    const { install, app } = serve();
    const { id } = await createCodebase({ name: 'scoped', default_cwd: '/scoped' });
    const project = { key: 'local/scoped', codebaseId: id, name: 'scoped' };
    const stream = await mcpEventStream(app, token, {
      arguments: { project: 'scoped', label: { lane: 'x' } },
    });
    await active(stream);
    install.items = [
      openAsk('elsewhere', { labels: { lane: 'x' } }),
      openAsk('unlabeled', { project }),
      openAsk('mine', { project, labels: { lane: 'x' } }),
    ];
    install.move();
    expect(named(await nextEvent(stream))).toBe('mine opened');
    await quiet(stream);
    await stream.drop();

    const unknown = await mcpAnswer(
      await mcpRequest(
        app,
        'events/stream',
        { name: 'attention.changed', arguments: { project: 'no-such-project' } },
        bearer
      )
    );
    expect(unknown.error?.message).toContain('no-such-project');
  });

  test('a token revoked while its stream is open gets no event after that: the stream ends', async () => {
    const { install, app } = serve();
    const revoked = await operatorTokens.createOperatorToken('revoked-events');
    const stream = await mcpEventStream(app, revoked.token);
    await active(stream);
    // Revoked while the stream waits for a change, not before it starts to.
    await quiet(stream);
    await operatorTokens.revokeOperatorToken(revoked.id);
    install.items = [openAsk('a')];
    install.move();
    expect(terminated(await stream.next())).toBe(true);
    expect(install.waiters()).toBe(0);
  });

  test('an event carries the decided fields and none of the text of the item', async () => {
    const { install, app } = serve();
    const stream = await mcpEventStream(app, token);
    await active(stream);
    install.items = [
      openAsk('a', {
        project: { key: 'acme/app', codebaseId: null, name: 'app' },
        item: { id: 'item-1', projectKey: 'acme/app', key: 'issue-7', title: 'Secret title' },
        priority: true,
      }),
      openAsk('b'),
    ];
    install.move();
    expect((await nextEvents(stream, 2)).map(event => event.data as unknown)).toEqual([
      {
        change: 'opened',
        ref: 'a',
        kind: 'ask',
        project: 'acme/app',
        item: 'issue-7',
        priority: true,
      },
      { change: 'opened', ref: 'b', kind: 'ask', project: null, item: null, priority: false },
    ]);
    install.items = [openAsk('b')];
    install.move();
    expect((await nextEvent(stream)).data).toEqual({ change: 'closed', ref: 'a' });
    await stream.drop();
  });

  test('a stream whose cursor would grow too long to resume from is refused with the way out', async () => {
    const { install, app } = serve();
    install.items = Array.from({ length: 1500 }, () => openAsk(`ask:${crypto.randomUUID()}`));
    const refused = await mcpAnswer(
      await mcpRequest(app, 'events/stream', { name: 'attention.changed' }, bearer)
    );
    expect(refused.error?.message).toContain('attention_wait');
    expect(install.waiters()).toBe(0);
  });

  test('push is the only delivery offered: a poll and a webhook are refused', async () => {
    const { app } = serve();
    const ask = async (method: string, params: Record<string, unknown>) =>
      mcpAnswer(await mcpRequest(app, method, params, bearer));
    const listed = (await ask('events/list', {})).result as { events: unknown[] };
    expect(listed.events).toEqual([
      expect.objectContaining({ name: 'attention.changed', delivery: ['push'] }),
    ]);
    const name = 'attention.changed';
    expect((await ask('events/poll', { name })).error).toBeDefined();
    const delivery = { mode: 'webhook', url: 'https://example.com', secret: 'whsec_AAAA' };
    expect((await ask('events/subscribe', { name, delivery })).error).toBeDefined();
  });
});

// Alone: the lookup it breaks is every stream's.
test('a token lookup that fails delivers nothing, and the change arrives once it works again', async () => {
  const { install, app } = serve();
  const stream = await mcpEventStream(app, token);
  await active(stream);
  const lookup = spyOn(operatorTokens, 'operatorTokenName').mockRejectedValueOnce(
    new Error('the database is away')
  );
  try {
    install.items = [openAsk('a')];
    install.move();
    expect((await stream.next()).method).toBe('notifications/events/error');
    expect(named(await nextEvent(stream))).toBe('a opened');
    expect(lookup).toHaveBeenCalledTimes(2);
  } finally {
    lookup.mockRestore();
    await stream.drop();
  }
});
