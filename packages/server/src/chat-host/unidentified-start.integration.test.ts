// @archon-test-isolated
/**
 * A chat message starts a run only when its sender is known or absent, never when the
 * sender could not be looked up. Real core and real SQLite, so the failure is the store's.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { descriptor } from './fixtures/descriptor';
import { registerChatInbound } from './inbound';
import { ChatPluginPlatform } from './platform';

const saved = { home: process.env.ARCHON_HOME, database: process.env.DATABASE_URL };
let root: string;
let inbound: Parameters<ConnectedChat['onInbound']>[0];
let sent: string[];
let lock: ConversationLockManager;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-unidentified-start-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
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
  registerChatInbound(
    connection,
    descriptor,
    parseAllowlist(undefined),
    platform,
    lock,
    new Map([[descriptor.id, platform]])
  );
});

afterEach(async () => {
  await closeDatabase();
  for (const [key, value] of [
    ['ARCHON_HOME', saved.home],
    ['DATABASE_URL', saved.database],
  ] as const) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  await removeTempTree(root);
});

/** Send `text` and return the runs that exist once its turn has ended. */
async function runsAfter(text: string, platformUserId: string) {
  await inbound({ conversationId: 'thread-1', text, sender: { platformUserId } });
  // The conversation lock runs turns in order, so this one starts after the message's ends.
  await new Promise<void>(resolve => {
    void lock.acquireLock('thread-1', async () => resolve());
  });
  const { rows } = await getDatabase().query<{ status: string; user_id: string | null }>(
    'SELECT status, user_id FROM remote_agent_workflow_runs'
  );
  return [...rows];
}

test('a start is refused when the sender cannot be looked up, and no run is created', async () => {
  await getDatabase().query('ALTER TABLE remote_agent_user_identities RENAME TO unreadable');
  expect(await runsAfter('/workflow run proof', 'sender')).toEqual([]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('could not identify the user');
  expect(sent[0]).not.toContain('remote_agent_user_identities');

  // A command that starts nothing still answers.
  await runsAfter('/help', 'sender');
  expect(sent).toHaveLength(2);
  expect(sent[1]).not.toContain('could not identify the user');
}, 30_000);

test('a known sender starts a run as themselves, and a message without a sender as nobody', async () => {
  const { id } = await findOrCreateUserByPlatformIdentity(descriptor.id, 'sender');
  expect(await runsAfter('/workflow run proof', 'sender')).toEqual([
    { status: 'completed', user_id: id },
  ]);
  const runs = await runsAfter('/workflow run proof', '');
  expect(runs).toHaveLength(2);
  expect(runs).toContainEqual({ status: 'completed', user_id: null });
}, 30_000);
