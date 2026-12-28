// @archon-test-isolated
/** `/commands` with a real store and real command files. */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import type { CommandReply, Conversation } from '../../types';

const root = await realpath(await mkdtemp(join(tmpdir(), 'archon-chat-commands-')));
process.env.ARCHON_HOME = join(root, 'home');
process.env.DATABASE_URL = '';

const { closeDatabase } = await import('../../db/connection');
const { registerFolder } = await import('../sql-registration');
const { handleCommand } = await import('../command-handler');
const { setPlatformPolicies } = await import('../../platforms/registry');
setPlatformPolicies([]);

const canDenyRead = process.platform !== 'win32' && process.getuid?.() !== 0;

let count = 0;
let project: string;
let conversation: Conversation;

beforeEach(async () => {
  project = join(root, `project-${++count}`);
  await write('.archon/commands/first.md');
  const { codebaseId } = await registerFolder(project);
  conversation = {
    id: `conversation-${count}`,
    platform_type: 'web',
    platform_conversation_id: `web-${count}`,
    ai_assistant_type: 'claude',
    codebase_id: codebaseId,
    cwd: null,
    isolation_env_id: null,
    title: null,
    hidden: false,
    deleted_at: null,
    last_activity_at: null,
    user_id: null,
    created_at: new Date(),
    updated_at: new Date(),
  };
});

afterAll(async () => {
  await closeDatabase();
  await removeTempTree(root);
});

async function write(file: string, body = 'Do the work.'): Promise<void> {
  const path = join(project, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

async function commands(): Promise<CommandReply> {
  const reply = await handleCommand(conversation, '/commands', { kind: 'operator' });
  if (reply.message === undefined) throw new Error('/commands did not answer with a message');
  return reply;
}

describe('/commands', () => {
  test('lists the files the project has now, not the ones it was registered with', async () => {
    expect((await commands()).message).toContain('first - ');

    await rm(join(project, '.archon/commands/first.md'));
    await write('.archon/commands/second.md');

    const reply = await commands();
    expect(reply.success).toBe(true);
    expect(reply.message).toContain(`second - ${join('.archon/commands', 'second.md')}`);
    expect(reply.message).not.toContain('first');
  });

  test("includes the project's configured command folder", async () => {
    await write('.archon/config.yaml', 'commands:\n  folder: prompts\n');
    await write('prompts/extra.md');
    expect((await commands()).message).toContain(`extra - ${join('prompts', 'extra.md')}`);
  });

  test('says so when there are no command files', async () => {
    await rm(join(project, '.archon/commands/first.md'));
    expect(await commands()).toMatchObject({
      success: true,
      message: expect.stringContaining('No command files found'),
    });
  });

  test('reports a missing checkout instead of an empty list', async () => {
    await rm(project, { recursive: true });
    const reply = await commands();
    expect(reply.success).toBe(false);
    expect(reply.message).toContain(project);
    expect(reply.publicMessage).toContain('project directory no longer exists');
    expect(reply.publicMessage).not.toContain(root);
  });

  test.skipIf(!canDenyRead)('reports a folder it cannot read', async () => {
    await write('.archon/config.yaml', 'commands:\n  folder: prompts\n');
    await write('prompts/extra.md');
    await chmod(join(project, 'prompts'), 0o000);
    try {
      const reply = await commands();
      expect(reply.success).toBe(false);
      expect(reply.message).toContain('EACCES');
      for (const text of [reply.message, reply.publicMessage]) {
        expect(text).toContain('first - ');
        expect(text).toContain('Cannot read the command folder prompts');
      }
      expect(reply.publicMessage).not.toContain(root);
    } finally {
      await chmod(join(project, 'prompts'), 0o755);
    }
  });
});
