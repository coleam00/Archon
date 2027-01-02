// @archon-test-isolated
/**
 * A chat message or web request starts work only when its user is known or absent, never
 * when the user could not be looked up. Real core and real SQLite, so the failure is the
 * store's and what was written is what the store holds.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { RunTriggers } from './chat-host/run-triggers';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenAPIHono } from '@hono/zod-openapi';
import { removeTempTree } from '@archon/paths/test-utils';
import type { ConnectedChat } from '@archon/chat-contract';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase, getDatabase, resetDatabase } from '@archon/core/db/connection';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import { findOrCreateUserByPlatformIdentity } from '@archon/core/db/users';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { parseAllowlist } from '@archon/core/utils/allowlist';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { clearRegistry } from '@archon/providers/registry';
import { WebAdapter } from './adapters/web';
import { MessagePersistence } from './adapters/web/persistence';
import { SSETransport } from './adapters/web/transport';
import { WorkflowEventBridge } from './adapters/web/workflow-bridge';
import { registerApiRoutes } from './routes/api';
import { descriptor } from './chat-host/fixtures/descriptor';
import { registerChatInbound } from './chat-host/inbound';
import { ChatPluginPlatform } from './chat-host/platform';
import { drainingOperatorDeps, scriptStart } from './test/chat-start-harness';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';

const saved = {
  home: process.env.ARCHON_HOME,
  database: process.env.DATABASE_URL,
  authHeader: process.env.ARCHON_WEB_AUTH_HEADER,
};
let root: string;
let inbound: Parameters<ConnectedChat['onInbound']>[0];
let sent: string[];
/** The answer of the last start of `proof` the assistant made. */
let startAnswer: () => Record<string, unknown>;
let lock: ConversationLockManager;
let submitted: Promise<WorkflowExecutionResult>[];

beforeEach(async () => {
  registerBuiltinProviders();
  startAnswer = scriptStart('proof');
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-unidentified-start-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  delete process.env.ARCHON_WEB_AUTH_HEADER;
  resetDatabase();
  const project = join(root, 'project');
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  await mkdir(join(project, '.archon', 'workflows'), { recursive: true });
  // No AI node, so nothing but the sender's identity can refuse it.
  await writeFile(
    join(project, '.archon', 'workflows', 'proof.yaml'),
    'name: proof\ndescription: proof.\nworktree:\n  enabled: false\nnodes:\n  - id: ok\n    bash: echo ok\n'
  );
  for (const args of [
    ['init', '-q', '--initial-branch=main'],
    ['add', '-A'],
    ['commit', '-q', '-m', 'base'],
  ]) {
    const git = Bun.spawnSync(['git', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      cwd: project,
    });
    expect(git.exitCode, git.stderr.toString()).toBe(0);
  }
  const codebase = await createCodebase({
    name: 'project',
    default_cwd: project,
    default_branch: 'main',
  });
  await getOrCreateConversation(descriptor.id, 'thread-1', codebase.id);

  sent = [];
  const connection: ConnectedChat = {
    descriptor,
    closed: Promise.resolve(),
    start: async () => {},
    close: async () => {},
    send: async ({ text }) => {
      sent.push(text);
    },
    resultFooter: async () => {},
    runEvent: async () => {},
    attentionNotice: async () => ({}),
    readFile: async () => ({ status: 'unavailable', message: 'no files' }),
    onInbound: handler => {
      inbound = handler;
    },
    onRunAction: () => {},
  };
  const platform = new ChatPluginPlatform(
    descriptor,
    { request: operation => operation(connection) },
    {}
  );
  lock = new ConversationLockManager();
  // A chat start goes through runStart, which this server's host drains at once.
  const draining = drainingOperatorDeps(new Map([[descriptor.id, platform]]));
  submitted = draining.submitted;
  registerChatInbound(
    connection,
    descriptor,
    parseAllowlist(undefined),
    platform,
    lock,
    draining.operatorDeps,
    new RunTriggers()
  );
});

afterEach(async () => {
  await Promise.all(submitted);
  clearRegistry();
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.database],
    ['ARCHON_WEB_AUTH_HEADER', saved.authHeader],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

/** Send `text` and return the runs that exist once its turn has ended. */
async function runsAfter(text: string, platformUserId: string, conversationId = 'thread-1') {
  await inbound({ conversationId, text, sender: { platformUserId } });
  // The conversation lock runs turns in order, so this one starts after the message's ends.
  await new Promise<void>(resolve => {
    void lock.acquireLock(conversationId, async () => resolve());
  });
  // A run the turn started settles detached, after the turn.
  const deadline = Date.now() + 20_000;
  for (;;) {
    const { rows } = await getDatabase().query<{ status: string; user_id: string | null }>(
      'SELECT status, user_id FROM remote_agent_workflow_runs'
    );
    if (rows.every(row => !['pending', 'running'].includes(row.status)) || Date.now() > deadline)
      return [...rows];
    await Bun.sleep(25);
  }
}

test('a message is refused when its sender cannot be looked up, and nothing is created', async () => {
  const conversations = async () =>
    (await getDatabase().query('SELECT id FROM remote_agent_conversations')).rows.length;
  const before = await conversations();
  await getDatabase().query('ALTER TABLE remote_agent_user_identities RENAME TO unreadable');

  expect(await runsAfter('run proof', 'sender')).toEqual([]);
  // In a new conversation the refusal leaves no row, which would have no owner.
  for (const text of ['run proof', 'hello', '/help'])
    expect(await runsAfter(text, 'sender', 'thread-new')).toEqual([]);
  expect(await conversations()).toBe(before);
  expect(sent).toHaveLength(4);
  for (const reply of sent) {
    expect(reply).toContain('archon doctor');
    expect(reply).not.toContain('remote_agent_user_identities');
  }
}, 30_000);

test('a known sender starts a run as themselves, and a message without a sender starts none', async () => {
  const { id } = await findOrCreateUserByPlatformIdentity(descriptor.id, 'sender');
  expect(await runsAfter('run proof', 'sender')).toEqual([{ status: 'completed', user_id: id }]);
  // runStart needs a user to run as, so an unidentified sender's start is refused.
  expect(await runsAfter('run proof', '')).toEqual([{ status: 'completed', user_id: id }]);
  expect(startAnswer()).toMatchObject({
    ok: false,
    refusal: { message: expect.stringContaining('A run needs a user to run as') },
  });
}, 30_000);

test('the web routes that can start work answer 503 and leave no row and no upload', async () => {
  process.env.ARCHON_WEB_AUTH_HEADER = 'X-Archon-User';
  const transport = new SSETransport();
  const app = new OpenAPIHono();
  registerApiRoutes(
    app,
    new WebAdapter(
      transport,
      new MessagePersistence((id, event) => transport.emit(id, event)),
      new WorkflowEventBridge(transport)
    ),
    lock
  );
  await getOrCreateConversation('web', 'web-1');
  const post = (path: string, body: object | FormData) =>
    app.request(path, {
      method: 'POST',
      headers: {
        'X-Archon-User': 'alice',
        ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body instanceof FormData ? body : JSON.stringify(body),
    });
  const upload = (fields: Record<string, string>) => {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) form.append(name, value);
    form.append('files', new File(['text'], 'note.txt', { type: 'text/plain' }));
    return form;
  };
  const stored = async () => {
    const { rows } = await getDatabase().query<{
      conversations: number;
      messages: number;
      runs: number;
    }>(
      `SELECT (SELECT COUNT(*) FROM remote_agent_conversations) AS conversations,
              (SELECT COUNT(*) FROM remote_agent_messages) AS messages,
              (SELECT COUNT(*) FROM remote_agent_workflow_runs) AS runs`
    );
    const [counts] = rows;
    if (!counts) throw new Error('the count query returned no row');
    return { ...counts, uploads: existsSync(join(root, 'home', 'artifacts', 'uploads')) };
  };
  const before = await stored();
  expect(before).toMatchObject({ messages: 0, runs: 0, uploads: false });

  await getDatabase().query('ALTER TABLE remote_agent_user_identities RENAME TO unreadable');
  const requests = [
    ['/api/conversations', {}],
    ['/api/conversations', { message: 'hello' }],
    ['/api/conversations/web-1/message', upload({ message: 'hello' })],
    ['/api/conversations/web-1/message', { message: '/help' }],
  ] as const;
  for (const [path, body] of requests) {
    const response = await post(path, body);
    expect(response.status, path).toBe(503);
    expect(await response.json()).toEqual({
      error: expect.stringContaining('archon doctor'),
    });
    expect(await stored(), path).toEqual(before);
  }

  await getDatabase().query('ALTER TABLE unreadable RENAME TO remote_agent_user_identities');
  expect((await post('/api/conversations', {})).status).toBe(200);
  expect((await stored()).conversations).toBe(before.conversations + 1);
}, 30_000);
