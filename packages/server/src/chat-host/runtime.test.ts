import { unusedOperatorDeps } from '@archon/core/test/operator-deps';
import { expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeDatabase, resetDatabase } from '@archon/core/db/connection';
import type { IWorkflowPlatform } from '@archon/workflows/deps';
import { ConversationLockManager } from '@archon/core/utils/conversation-lock';
import { createChatHost } from './runtime';
import { ChatPluginPlatform, ChatPluginUnavailableError } from './platform';
import { ChatSupervisor } from './supervisor';
import { setLogSink } from '@archon/paths';
import { removeTempTree, testTimeout } from '@archon/paths/test-utils';
import { descriptor } from './fixtures/descriptor';

async function until(check: () => boolean, ms = 2000) {
  const deadline = Date.now() + testTimeout(ms);
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Chat host did not reach the expected state');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test(
  'platform registration precedes readiness, and health follows process liveness',
  async () => {
    const platforms = new Map<string, IWorkflowPlatform>();
    const health = ['Web'];
    const start = spyOn(ChatSupervisor.prototype, 'start');
    const host = createChatHost(
      [{ descriptor, argv: [process.execPath, `${import.meta.dir}/fixtures/plugin.ts`, 'normal'] }],
      {},
      new ConversationLockManager(),
      platforms,
      health,
      unusedOperatorDeps
    );
    try {
      const platform = platforms.get(descriptor.id);
      expect(platform).toBeInstanceOf(ChatPluginPlatform);
      expect(health).toEqual(['Web']);
      expect(start).not.toHaveBeenCalled();
      await expect(platform?.sendMessage('thread', 'hello')).rejects.toBeInstanceOf(
        ChatPluginUnavailableError
      );
      host.start();
      expect(start).toHaveBeenCalledTimes(1);
      await until(() => health.includes(`Chat: ${descriptor.id}`));
      await platform?.sendMessage('thread', 'hello');
    } finally {
      await host.stop();
      start.mockRestore();
    }
    expect(health).toEqual(['Web']);
    expect(platforms.has(descriptor.id)).toBe(true);
  },
  testTimeout(5000)
);

test(
  'health shows a plugin that failed to start with its state',
  async () => {
    const health = ['Web'];
    const host = createChatHost(
      [
        {
          descriptor,
          argv: [process.execPath, `${import.meta.dir}/fixtures/plugin.ts`, 'nonretry'],
        },
      ],
      {},
      new ConversationLockManager(),
      new Map(),
      health,
      unusedOperatorDeps
    );
    try {
      host.start();
      expect(health).toEqual(['Web', `Chat: ${descriptor.id} (starting)`]);
      await until(() => health.includes(`Chat: ${descriptor.id} (failed)`));
      expect(health).toEqual(['Web', `Chat: ${descriptor.id} (failed)`]);
    } finally {
      await host.stop();
    }
    expect(health).toEqual(['Web']);
  },
  testTimeout(5000)
);

test(
  'an allowlist that names no user warns once before any connection and refuses every connection',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'chat-runtime-'));
    const file = join(root, 'plugin.log');
    writeFileSync(file, '');
    const env = {
      ARCHON_HOME: root,
      DATABASE_URL: '',
      FIXTURE_ALLOWED_USERS: ' ,  , ',
    };
    const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
    Object.assign(process.env, env);
    resetDatabase();
    const warnings: Record<string, unknown>[] = [];
    setLogSink(line => {
      const record = JSON.parse(line) as Record<string, unknown>;
      if (record.msg === 'chat.allowlist_no_valid_entry') warnings.push(record);
    });
    const locks = new ConversationLockManager();
    // An admitted message must fail the assertion below, not start a real agent turn.
    const dispatch = spyOn(locks, 'acquireLock').mockResolvedValue({
      status: 'started',
      turnId: 'turn',
    });
    // Each plugin process appends its pid, then the host's two responses.
    const lines = () => readFileSync(file, 'utf8').split('\n').filter(Boolean);
    const responses = () => lines().filter(line => line.startsWith('{'));
    const health: string[] = [];
    const host = createChatHost(
      [
        {
          descriptor,
          argv: [process.execPath, `${import.meta.dir}/fixtures/plugin.ts`, 'traffic', file],
        },
      ],
      {},
      locks,
      new Map(),
      health,
      unusedOperatorDeps
    );
    try {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        plugin: descriptor.id,
        envVar: 'FIXTURE_ALLOWED_USERS',
      });
      expect(JSON.stringify(warnings)).not.toContain(env.FIXTURE_ALLOWED_USERS);
      expect(lines()).toEqual([]);

      host.start();
      await until(() => health.includes(`Chat: ${descriptor.id}`), 5000);
      process.kill(Number(lines()[0]));
      await until(() => responses().length === 2, 5000);

      const rejected = { status: 'rejected', reason: 'not_allowed' };
      expect(responses().map(line => JSON.parse(line) as unknown)).toEqual([
        { message: rejected, action: rejected },
        { message: rejected, action: rejected },
      ]);
      expect(dispatch).not.toHaveBeenCalled();
      expect(warnings).toHaveLength(1);
    } finally {
      await host.stop();
      setLogSink(undefined);
      await closeDatabase();
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await removeTempTree(root);
    }
  },
  testTimeout(15_000)
);

test('no receipts leave platform and health registries unchanged', async () => {
  const platforms = new Map<string, IWorkflowPlatform>();
  const health = ['Web'];
  const host = createChatHost(
    [],
    {},
    new ConversationLockManager(),
    platforms,
    health,
    unusedOperatorDeps
  );
  host.start();
  await host.stop();
  expect(platforms.size).toBe(0);
  expect(health).toEqual(['Web']);
});
