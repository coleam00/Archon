// @archon-test-isolated
import { operatorDepsWith } from '../test/operator-deps';
import { afterEach, expect, test } from 'bun:test';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { clearRegistry, getRegistration, registerProvider } from '@archon/providers/registry';
import { registerBuiltinProviders } from '@archon/providers/in-process';
import type { SendQueryOptions } from '@archon/providers/types';
import { closeDatabase, resetDatabase } from '../db/connection';
import { getOrCreateConversation, updateConversationTitle } from '../db/conversations';
import { findOrCreateUserByPlatformIdentity, getUserById, setUserRole } from '../db/users';
import { setPlatformPolicies } from '../platforms/registry';
import type { IPlatformAdapter } from '../types';
import { handleMessage } from './orchestrator-agent';

const originalHome = process.env.ARCHON_HOME;
const originalDatabaseUrl = process.env.DATABASE_URL;
let root: string | undefined;

afterEach(async () => {
  await closeDatabase();
  if (originalHome === undefined) delete process.env.ARCHON_HOME;
  else process.env.ARCHON_HOME = originalHome;
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  clearRegistry();
  if (root) await removeTempTree(root);
});

/**
 * The prompt and the operation table each decide what a sender may do. This reads both from one
 * real turn, on an install without distinct users, where the turn has no credential.
 */
test("a Slack sender's turn teaches the project tools exactly when its own calls are admitted", async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'archon-chat-teaching-')));
  process.env.ARCHON_HOME = join(root, 'home');
  delete process.env.DATABASE_URL;
  resetDatabase();
  setPlatformPolicies([]);
  await mkdir(process.env.ARCHON_HOME, { recursive: true });
  await writeFile(join(process.env.ARCHON_HOME, 'config.yaml'), 'defaultAssistant: claude\n');

  let sent: SendQueryOptions | undefined;
  registerBuiltinProviders();
  const registration = getRegistration('claude');
  clearRegistry();
  registerProvider({
    ...registration,
    factory: () =>
      Object.assign(registration.factory(), {
        async *sendQuery(
          _prompt: string,
          _cwd: string,
          _resume?: string,
          options?: SendQueryOptions
        ) {
          sent = options;
          yield { type: 'result' as const, sessionId: 'session-1' };
        },
      }),
  });

  const conversationId = crypto.randomUUID();
  const conversation = await getOrCreateConversation('slack', conversationId);
  // A titled conversation starts no title generation, which would be a second provider call.
  await updateConversationTitle(conversation.id, 'Register a repo');
  const platform: IPlatformAdapter = {
    capabilities: { messagePersistence: 'adapter' },
    sendMessage: async () => {},
    ensureThread: async id => id,
    getStreamingMode: () => 'batch',
    getPlatformType: () => 'slack',
    start: async () => {},
    stop: () => {},
  };
  const { id: userId } = await findOrCreateUserByPlatformIdentity('slack', 'U123');

  /** One turn's system prompt, and what its own `projectAdd` tool answers an invalid input. */
  const turn = async (): Promise<{ prompt: string; called: string }> => {
    sent = undefined;
    await handleMessage(platform, conversationId, 'register this repo', {
      operatorDeps: operatorDepsWith({ userOf: getUserById }),
      actor: { kind: 'user', userId },
    });
    const options = sent as SendQueryOptions | undefined;
    const projectAdd = options?.nativeTools?.find(tool => tool.name === 'projectAdd');
    if (projectAdd === undefined) throw new Error('The turn offered no projectAdd tool.');
    // Permission is checked before the input is read, so an admitted call stops at the input.
    return {
      prompt: options?.appendSystemPrompt ?? '',
      called: JSON.stringify(await projectAdd.handler({})),
    };
  };

  const asMember = await turn();
  expect(asMember.called).toContain('not_permitted');
  expect(asMember.prompt).toContain(
    'To register, move or remove a project, the user needs an admin.'
  );
  expect(asMember.prompt).not.toContain('`projectAdd`');
  expect(asMember.prompt).not.toContain('`projectMove`');

  await setUserRole(userId, 'admin');
  const asAdmin = await turn();
  expect(asAdmin.called).not.toContain('not_permitted');
  expect(asAdmin.prompt).toContain('`projectAdd`');
  expect(asAdmin.prompt).toContain('`projectMove`');
  expect(asAdmin.prompt).not.toContain('the user needs an admin.');
});
