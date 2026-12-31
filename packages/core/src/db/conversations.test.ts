// @archon-test-isolated
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { NoDefaultProviderError } from '@archon/provider-contract';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
import { clearConfigCache } from '../config/config-loader';
import { setPlatformPolicies } from '../platforms/registry';
import { useScratchHomeDatabase } from '../test/scratch-home-database';
import type { Conversation } from '../types';
import { ConversationNotFoundError } from '../types';
import { getDatabase } from './connection';
import {
  bindConversationCheckout,
  findConversationByPlatformId,
  getConversationById,
  getConversationByPlatformId,
  getOrCreateConversation,
  selectConversationProject,
  updateConversation,
} from './conversations';
import { ensureWorkflowOriginAnchor } from './workflow-origin-anchor';

// Loading configuration needs what the host registers at start.
setPlatformPolicies([]);
registerBuiltinProviders();
registerCommunityProviders();

useScratchHomeDatabase();

async function insertCodebase(assistant: string | null = null, folder = '/repo'): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_codebases (name, default_cwd, ai_assistant_type)
     VALUES ('test', $1, $2) RETURNING id`,
    [folder, assistant]
  );
  return rows[0].id;
}

async function insertUser(): Promise<string> {
  const { rows } = await getDatabase().query<{ id: string }>(
    'INSERT INTO remote_agent_users (id) VALUES ($1) RETURNING id',
    [crypto.randomUUID()]
  );
  return rows[0].id;
}

async function readConversation(id: string): Promise<Conversation> {
  const conversation = await getConversationById(id);
  if (!conversation) throw new Error(`Conversation ${id} is not stored`);
  return conversation;
}

/** A stored conversation, last updated in 2020 so that a write to it shows in `updated_at`. */
async function insertConversation(values: Partial<Conversation> = {}): Promise<Conversation> {
  const { rows } = await getDatabase().query<{ id: string }>(
    `INSERT INTO remote_agent_conversations
       (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd,
        isolation_env_id, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, '2020-01-01 00:00:00') RETURNING id`,
    [
      values.platform_type ?? 'test',
      values.platform_conversation_id ?? crypto.randomUUID(),
      values.ai_assistant_type ?? 'claude',
      values.codebase_id ?? null,
      values.cwd ?? null,
      values.isolation_env_id ?? null,
    ]
  );
  return readConversation(rows[0].id);
}

/**
 * Run `write` and check that it changed `before` to `expected`, moved its `updated_at`, and left
 * every other column, and another conversation with the same values, as they were.
 */
async function expectOnlyChange(
  before: Conversation,
  write: () => Promise<unknown>,
  expected: Partial<Conversation>
): Promise<void> {
  const other = await insertConversation({
    ...before,
    platform_conversation_id: crypto.randomUUID(),
  });

  await write();

  const after = await readConversation(before.id);
  expect(after).toEqual({ ...before, ...expected, updated_at: after.updated_at });
  expect(after.updated_at).not.toEqual(before.updated_at);
  expect(await readConversation(other.id)).toEqual(other);
}

describe('conversations', () => {
  describe('getOrCreateConversation', () => {
    const inheritedAssistant = process.env.DEFAULT_AI_ASSISTANT;

    beforeEach(() => {
      // It is a fallback for the configured default, and would hide an unset one.
      delete process.env.DEFAULT_AI_ASSISTANT;
      clearConfigCache();
    });

    afterEach(() => {
      if (inheritedAssistant !== undefined) process.env.DEFAULT_AI_ASSISTANT = inheritedAssistant;
      clearConfigCache();
    });

    async function configureDefaultAssistant(assistant: string): Promise<void> {
      await writeFile(
        join(process.env.ARCHON_HOME!, 'config.yaml'),
        `defaultAssistant: ${assistant}\n`
      );
    }

    test('returns the existing conversation of that platform, with its first project and user', async () => {
      await insertConversation({ platform_type: 'slack', platform_conversation_id: 'chat' });
      const project = await insertCodebase('codex');
      const user = await insertUser();
      const first = await getOrCreateConversation('telegram', 'chat', project, undefined, user);
      expect(first).toMatchObject({
        platform_type: 'telegram',
        platform_conversation_id: 'chat',
        codebase_id: project,
        user_id: user,
      });

      const second = await getOrCreateConversation(
        'telegram',
        'chat',
        await insertCodebase('pi'),
        undefined,
        await insertUser()
      );

      expect(second).toEqual(first);
      expect(await readConversation(first.id)).toEqual(first);
    });

    test('takes the configured default assistant when no project is given', async () => {
      await configureDefaultAssistant('codex');

      const created = await getOrCreateConversation('web', 'chat');

      expect(created).toMatchObject({
        platform_type: 'web',
        platform_conversation_id: 'chat',
        ai_assistant_type: 'codex',
        codebase_id: null,
        cwd: null,
        user_id: null,
      });
      expect(await readConversation(created.id)).toEqual(created);
    });

    test("takes the project's assistant over the configured default", async () => {
      await configureDefaultAssistant('codex');
      const project = await insertCodebase('pi');

      const created = await getOrCreateConversation('web', 'chat', project);

      expect(await readConversation(created.id)).toMatchObject({
        ai_assistant_type: 'pi',
        codebase_id: project,
      });
    });

    test('rejects invalid configuration without storing a conversation', async () => {
      await configureDefaultAssistant('nope');

      await expect(getOrCreateConversation('web', 'chat')).rejects.toThrow(
        'Invalid defaultAssistant'
      );

      expect(await getConversationByPlatformId('web', 'chat')).toBeNull();
    });

    test('an unset default refuses the conversation without storing it', async () => {
      await expect(getOrCreateConversation('web', 'chat')).rejects.toBeInstanceOf(
        NoDefaultProviderError
      );

      expect(await getConversationByPlatformId('web', 'chat')).toBeNull();
    });

    test('refuses an unknown project without storing a conversation', async () => {
      await configureDefaultAssistant('codex');

      await expect(getOrCreateConversation('web', 'chat', 'unknown-project')).rejects.toThrow();

      expect(await getConversationByPlatformId('web', 'chat')).toBeNull();
    });

    test("a thread inherits its parent's project, folder and assistant", async () => {
      await configureDefaultAssistant('codex');
      // The same id on another platform is not the parent.
      await insertConversation({
        platform_type: 'cli',
        platform_conversation_id: 'channel',
        codebase_id: await insertCodebase(),
        cwd: '/other',
        ai_assistant_type: 'claude',
      });
      const project = await insertCodebase();
      await insertConversation({
        platform_type: 'discord',
        platform_conversation_id: 'channel',
        codebase_id: project,
        cwd: '/workspace/project',
        ai_assistant_type: 'pi',
      });

      const thread = await getOrCreateConversation('discord', 'thread', undefined, 'channel');

      expect(await readConversation(thread.id)).toMatchObject({
        platform_conversation_id: 'thread',
        codebase_id: project,
        cwd: '/workspace/project',
        ai_assistant_type: 'pi',
      });
    });

    test("an explicit project overrides the parent's, with the assistant its own configuration names", async () => {
      await configureDefaultAssistant('codex');
      const folder = join(process.env.ARCHON_HOME!, 'project');
      await mkdir(join(folder, '.archon'), { recursive: true });
      await writeFile(join(folder, '.archon', 'config.yaml'), 'assistant: pi\n');
      const project = await insertCodebase(null, folder);
      await insertConversation({
        platform_type: 'discord',
        platform_conversation_id: 'channel',
        codebase_id: await insertCodebase(),
        ai_assistant_type: 'claude',
      });

      const thread = await getOrCreateConversation('discord', 'thread', project, 'channel');

      expect(await readConversation(thread.id)).toMatchObject({
        codebase_id: project,
        ai_assistant_type: 'pi',
      });
    });

    test('a thread of a parent without a project inherits only its assistant', async () => {
      await configureDefaultAssistant('codex');
      await insertConversation({
        platform_type: 'discord',
        platform_conversation_id: 'channel',
        ai_assistant_type: 'pi',
      });

      const thread = await getOrCreateConversation('discord', 'thread', undefined, 'channel');

      expect(await readConversation(thread.id)).toMatchObject({
        codebase_id: null,
        cwd: null,
        ai_assistant_type: 'pi',
      });
    });

    test('a thread inherits nothing from the reserved workflow origin anchor', async () => {
      await configureDefaultAssistant('codex');
      const anchor = await getDatabase().withTransaction(ensureWorkflowOriginAnchor);
      const { rows } = await getDatabase().query<Conversation>(
        'SELECT * FROM remote_agent_conversations WHERE id = $1',
        [anchor]
      );
      expect(rows[0].ai_assistant_type).toBe('claude');

      const thread = await getOrCreateConversation(
        rows[0].platform_type,
        'thread',
        undefined,
        rows[0].platform_conversation_id
      );

      expect((await readConversation(thread.id)).ai_assistant_type).toBe('codex');
    });
  });

  describe('findConversationByPlatformId', () => {
    test('returns the conversation with that platform id, and null when there is none', async () => {
      await insertConversation({ platform_conversation_id: 'cli-1' });
      const wanted = await insertConversation({ platform_conversation_id: 'cli-2' });

      expect(await findConversationByPlatformId('cli-2')).toEqual(wanted);
      expect(await findConversationByPlatformId('cli-3')).toBeNull();
    });
  });

  describe('updateConversation', () => {
    async function boundConversation(): Promise<Conversation> {
      return insertConversation({
        codebase_id: await insertCodebase(),
        cwd: '/old',
        isolation_env_id: 'env-old',
      });
    }

    test('a new project leaves the folder and checkout as they were', async () => {
      const before = await boundConversation();
      const project = await insertCodebase();

      await expectOnlyChange(
        before,
        () => updateConversation(before.id, { codebase_id: project }),
        {
          codebase_id: project,
        }
      );
    });

    test('a new folder leaves the project and checkout as they were', async () => {
      const before = await boundConversation();

      await expectOnlyChange(before, () => updateConversation(before.id, { cwd: '/new' }), {
        cwd: '/new',
      });
    });

    test('changes project and folder together', async () => {
      const before = await boundConversation();
      const change = { codebase_id: await insertCodebase(), cwd: '/new' };

      await expectOnlyChange(before, () => updateConversation(before.id, change), change);
    });

    test('clears the project', async () => {
      const before = await boundConversation();

      await expectOnlyChange(before, () => updateConversation(before.id, { codebase_id: null }), {
        codebase_id: null,
      });
    });

    test('does nothing when no updates provided', async () => {
      const before = await boundConversation();

      await updateConversation(before.id, {});

      expect(await readConversation(before.id)).toEqual(before);
    });

    test('refuses an unknown conversation and names it', async () => {
      const error = await updateConversation('unknown', { cwd: '/new' }).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConversationNotFoundError);
      expect(error).toMatchObject({
        conversationId: 'unknown',
        message: 'Conversation not found: unknown',
      });
    });
  });

  describe('selectConversationProject', () => {
    test('an operator switch drops the checkout, also on the same project', async () => {
      const project = await insertCodebase();
      const before = await insertConversation({
        codebase_id: project,
        cwd: '/wt/a',
        isolation_env_id: 'env-a',
      });

      await expectOnlyChange(before, () => selectConversationProject(before.id, project, 'clear'), {
        cwd: null,
        isolation_env_id: null,
      });
    });

    test('a start on the project the conversation names keeps the checkout', async () => {
      const project = await insertCodebase();
      const before = await insertConversation({
        codebase_id: project,
        cwd: '/wt/a',
        isolation_env_id: 'env-a',
      });

      await expectOnlyChange(
        before,
        () => selectConversationProject(before.id, project, 'keep-same-project'),
        {}
      );
    });

    test('a start on another project drops the checkout', async () => {
      const project = await insertCodebase();
      const before = await insertConversation({
        codebase_id: await insertCodebase(),
        cwd: '/wt/a',
        isolation_env_id: 'env-a',
      });

      await expectOnlyChange(
        before,
        () => selectConversationProject(before.id, project, 'keep-same-project'),
        { codebase_id: project, cwd: null, isolation_env_id: null }
      );
    });

    test('refuses an unknown conversation', async () => {
      const project = await insertCodebase();

      await expect(selectConversationProject('unknown', project, 'clear')).rejects.toBeInstanceOf(
        ConversationNotFoundError
      );
    });
  });

  describe('bindConversationCheckout', () => {
    const checkout = { cwd: '/wt/a', isolation_env_id: 'env-a' };

    test('stores the checkout while the conversation names the project, and says it did', async () => {
      const project = await insertCodebase();
      const before = await insertConversation({ codebase_id: project });

      await expectOnlyChange(
        before,
        async () => {
          expect(await bindConversationCheckout(before.id, project, checkout)).toBe(true);
        },
        checkout
      );
    });

    test('changes nothing when the conversation names another project, and says it skipped', async () => {
      const project = await insertCodebase();
      const before = await insertConversation({
        codebase_id: await insertCodebase(),
        cwd: '/wt/b',
        isolation_env_id: 'env-b',
      });

      expect(await bindConversationCheckout(before.id, project, checkout)).toBe(false);

      expect(await readConversation(before.id)).toEqual(before);
    });
  });
});
