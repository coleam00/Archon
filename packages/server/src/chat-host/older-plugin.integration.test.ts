// @archon-test-isolated
/**
 * A chat plugin built before `workflowCommand` left the contract (#8933), over its real wire and
 * on real core and SQLite: every chat command it delivers is still answered in its conversation.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectChat, type ConnectedChat } from '@archon/chat-contract';
import { createCodebase } from '@archon/core/db/codebases';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import { getOrCreateConversation } from '@archon/core/db/conversations';
import { setPlatformPolicies } from '@archon/core/platforms/registry';
import { parseAllowlist } from '@archon/core/utils/allowlist';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { removeTempTree } from '@archon/paths/test-utils';
import { PluginRpc, streamPair } from '@archon/provider-contract/plugin';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import { drainingOperatorDeps } from '../test/chat-start-harness';
import { descriptor } from './fixtures/descriptor';
import { registerChatInbound } from './inbound';
import { ChatPluginPlatform } from './platform';
import { RunTriggers } from './run-triggers';

const saved = { home: process.env.ARCHON_HOME, database: process.env.DATABASE_URL };
let root: string;
let peer: PluginRpc;
let chat: ConnectedChat;
let sent: { conversationId: string; text: string }[];
let lock: ConversationLockManager;

beforeEach(async () => {
  registerBuiltinProviders();
  setPlatformPolicies([]);
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-older-chat-plugin-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  await mkdir(process.env.ARCHON_HOME);
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');
  const folder = join(root, 'project');
  await mkdir(folder);
  const codebase = await createCodebase({ name: 'project', default_cwd: folder, kind: 'folder' });
  await getOrCreateConversation(descriptor.id, 'thread-1', codebase.id);

  const pair = streamPair();
  peer = new PluginRpc(pair.provider);
  sent = [];
  const older = {
    ...descriptor,
    // As Slack's descriptor had them.
    capabilities: { ...descriptor.capabilities, canDetachProject: true as const },
    workflowCommand: { prefix: '/fixture-workflow ' },
  };
  peer.handle('initialize', () => older);
  peer.handle('chat/start', () => ({}));
  peer.handle('chat/send', params => {
    sent.push(params as (typeof sent)[number]);
    return {};
  });
  const connection = await connectChat(pair.host, older);
  chat = connection;
  const platform = new ChatPluginPlatform(
    connection.descriptor,
    { request: operation => operation(connection) },
    {}
  );
  lock = new ConversationLockManager();
  registerChatInbound(
    connection,
    connection.descriptor,
    parseAllowlist(undefined),
    platform,
    lock,
    drainingOperatorDeps(new Map([[descriptor.id, platform]])).operatorDeps,
    new RunTriggers()
  );
  await connection.start();
});

afterEach(async () => {
  await chat.close();
  await peer.close();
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

test.each([
  ['/help', '/setproject'],
  ['/status', '- Project: project'],
  ['/setproject project', 'Project set to **project**'],
  ['/reset', 'Cleared workspace binding'],
  ['/detach-project project', 'This conversation is now neutral'],
  // What the older plugin sends on for its own workflow command.
  ['/workflow run hello', 'Unknown command: /workflow run'],
])('%s from an older plugin is answered in its conversation', async (text, reply) => {
  const message = { conversationId: 'thread-1', text, sender: { platformUserId: 'U1' } };
  expect(await peer.request('chat/inbound', message)).toEqual({ status: 'accepted' });
  // The conversation lock runs turns in order, so this one starts after the message's ends.
  await new Promise<void>(resolve => {
    void lock.acquireLock('thread-1', async () => resolve());
  });
  expect(sent).toEqual([{ conversationId: 'thread-1', text: expect.stringContaining(reply) }]);
});
