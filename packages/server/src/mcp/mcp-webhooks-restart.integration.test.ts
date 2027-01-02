// @archon-test-isolated
/**
 * A webhook subscription across a real restart: the server is a process of its own, killed
 * without a chance to clean up, and this process makes the changes it misses. What only a
 * second process shows is that the stored subscription and the client's cursor are enough.
 */
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { McpEndpoint } from '../test-support/operation-surface';

const home = await mkdtemp(join(tmpdir(), 'archon-mcp-webhooks-restart-'));
process.env.ARCHON_HOME = home;
process.env.DATABASE_URL = '';
const { closeDatabase } = await import('@archon/core/db/connection');
const { createOperatorToken } = await import('@archon/core/db/operator-tokens');
const { createCodebase } = await import('@archon/core/db/codebases');
const { createWorkflowStore } = await import('@archon/core/workflows/store-adapter');
const { openStoreAsk } = await import('../test-support/store-attention');
const { newWebhookSecret, signedWith, subscribe, webhookReceiver } = await import(
  '../test-support/webhook-receiver'
);

const receiver = webhookReceiver();
const listener = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: async request => {
    const outcome = await receiver.sender({
      url: request.headers.get('x-callback') ?? '',
      headers: Object.fromEntries(request.headers),
      body: await request.text(),
      trusted: false,
      signal: request.signal,
    });
    if ('error' in outcome) throw new Error(outcome.error);
    return new Response(outcome.body, { status: outcome.status });
  },
});

type Server = McpEndpoint & { kill(): Promise<void> };
let running: Server | undefined;

async function start(): Promise<Server> {
  const { promise: listening, resolve } = Promise.withResolvers<number>();
  const child = Bun.spawn(
    [
      process.execPath,
      '--no-env-file',
      join(import.meta.dir, '../test-support/mcp-webhook-server.ts'),
    ],
    {
      env: {
        ...process.env,
        ARCHON_MCP_WEBHOOKS: 'true',
        ARCHON_PUBLIC_URL: 'https://archon.example.com',
        WEBHOOK_LISTENER: listener.url.href,
      },
      ipc: resolve,
      stdout: 'inherit',
      stderr: 'inherit',
    }
  );
  const port = await Promise.race([
    listening,
    child.exited.then(code => {
      throw new Error(`The server ended with ${String(code)} before it listened.`);
    }),
  ]);
  running = {
    request: (path, init) => fetch(`http://127.0.0.1:${String(port)}${path}`, init),
    kill: async () => {
      child.kill('SIGKILL');
      await child.exited;
    },
  };
  return running;
}

afterAll(async () => {
  await running?.kill();
  await listener.stop(true);
  await closeDatabase();
  await removeTempTree(home);
});

test('a client that refreshes with its cursor after a restart gets every change it missed, once each', async () => {
  const store = createWorkflowStore();
  const { id: project } = await createCodebase({ name: 'restarted', default_cwd: '/restarted' });
  const { token } = await createOperatorToken('restarted');
  const secret = newWebhookSecret();
  const items = () => receiver.events.map(({ body }) => body.data.item);

  const before = await start();
  const made = await subscribe(before, token, { secret });
  await openStoreAsk(store, project, 'before');
  const [first] = await receiver.received(1);
  expect(items()).toEqual(['before']);
  await before.kill();

  for (const item of ['missed-1', 'missed-2', 'missed-3']) await openStoreAsk(store, project, item);
  const after = await start();
  const refreshed = await subscribe(after, token, { secret, cursor: first?.body.cursor });
  // The stored subscription was still valid: refreshed, not made and verified again.
  expect(refreshed.id).toBe(made.id);
  expect(receiver.controls.filter(({ body }) => body.type === 'verification')).toHaveLength(1);
  const missed = (await receiver.received(4)).slice(1);
  expect(missed.map(({ body }) => body.data.item).sort()).toEqual([
    'missed-1',
    'missed-2',
    'missed-3',
  ]);
  for (const event of missed) expect(signedWith(event, secret)).toBe(true);

  await openStoreAsk(store, project, 'after');
  await receiver.received(5);
  expect(items().slice(4)).toEqual(['after']);
  expect(new Set(receiver.events.map(({ body }) => body.eventId)).size).toBe(5);
}, 30_000);
