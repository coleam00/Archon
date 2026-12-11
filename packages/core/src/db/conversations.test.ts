// @archon-test-isolated
import { mock, describe, test, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { createMockQuery, createQueryResult, mockPostgresDialect } from '../test/mocks/database';
import * as configLoader from '../config/config-loader';

const mockQuery = createMockQuery();

// Mock the connection module before importing the module under test
mock.module('./connection', () => ({
  pool: {
    query: mockQuery,
  },
  getDialect: () => mockPostgresDialect,
  getDatabase: () => ({
    withTransaction: <T>(fn: (query: typeof mockQuery) => Promise<T>): Promise<T> => fn(mockQuery),
  }),
}));

import {
  bindConversationCheckout,
  getConversationCheckoutFor,
  getOrCreateConversation,
  selectConversationProject,
  updateConversation,
  findConversationByPlatformId,
} from './conversations';
import type { Conversation } from '../types';
import { ConversationNotFoundError } from '../types';

describe('conversations', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  describe('getOrCreateConversation', () => {
    const mergedConfig = (assistant: string | undefined) =>
      ({ assistant }) as Awaited<ReturnType<typeof configLoader.loadConfig>>;
    let loadConfigSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
      loadConfigSpy = spyOn(configLoader, 'loadConfig').mockResolvedValue(mergedConfig('claude'));
    });

    afterEach(() => {
      loadConfigSpy.mockRestore();
    });

    const existingConversation: Conversation = {
      id: 'conv-123',
      platform_type: 'telegram',
      platform_conversation_id: 'chat-456',
      ai_assistant_type: 'claude',
      codebase_id: null,
      cwd: null,
      isolation_env_id: null,
      title: null,
      hidden: false,
      deleted_at: null,
      user_id: null,
      last_activity_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    test('returns existing conversation when found', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([existingConversation]));

      const result = await getOrCreateConversation('telegram', 'chat-456');

      expect(result).toEqual(existingConversation);
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledWith(
        'SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2',
        ['telegram', 'chat-456']
      );
    });

    test('creates new conversation with default assistant type', async () => {
      const newConversation: Conversation = {
        ...existingConversation,
        id: 'conv-new',
      };

      // First query returns empty (no existing)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Second query creates new
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation('telegram', 'chat-789');

      expect(result).toEqual(newConversation);
      expect(loadConfigSpy).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['telegram', 'chat-789', 'claude', null, null, null]
      );
    });

    test('uses codebase assistant type when codebaseId provided', async () => {
      const newConversation: Conversation = {
        ...existingConversation,
        id: 'conv-new',
        ai_assistant_type: 'codex',
        codebase_id: 'codebase-123',
      };

      // First query returns empty (no existing)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Second query fetches codebase
      mockQuery.mockResolvedValueOnce(createQueryResult([{ ai_assistant_type: 'codex' }]));
      // Third query creates new
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation('telegram', 'chat-789', 'codebase-123');

      expect(result).toEqual(newConversation);
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        'SELECT ai_assistant_type, default_cwd FROM remote_agent_codebases WHERE id = $1',
        ['codebase-123']
      );
      expect(mockQuery).toHaveBeenNthCalledWith(
        3,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['telegram', 'chat-789', 'codex', 'codebase-123', null, null]
      );
      // The codebase-level assistant short-circuits the config chain.
      expect(loadConfigSpy).not.toHaveBeenCalled();
    });

    test('resolves the configured default assistant when no codebase is scoped', async () => {
      loadConfigSpy.mockResolvedValueOnce(mergedConfig('codex'));

      const newConversation: Conversation = {
        ...existingConversation,
        id: 'conv-new',
        ai_assistant_type: 'codex',
      };

      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation('web', 'web-new-chat');

      expect(result).toEqual(newConversation);
      expect(loadConfigSpy).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['web', 'web-new-chat', 'codex', null, null, null]
      );
    });

    test('rejects invalid configuration without recording a fallback provider', async () => {
      loadConfigSpy.mockRejectedValueOnce(new Error('config unavailable'));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await expect(getOrCreateConversation('web', 'web-new-chat')).rejects.toThrow(
        'config unavailable'
      );
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    test('an unset default refuses conversation creation before inserting a database row', async () => {
      loadConfigSpy.mockResolvedValueOnce(mergedConfig(undefined));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      await expect(getOrCreateConversation('web', 'web-new-chat')).rejects.toThrow(
        /No (default provider|providers installed)/
      );
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    test('falls back to configured default when codebase not found', async () => {
      const newConversation: Conversation = {
        ...existingConversation,
        id: 'conv-new',
      };

      // First query returns empty (no existing)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Second query fetches codebase - not found
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Third query creates new
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation('telegram', 'chat-789', 'non-existent-codebase');

      expect(result).toEqual(newConversation);
      // Missing row → falls through to the config chain.
      expect(loadConfigSpy).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenNthCalledWith(
        3,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['telegram', 'chat-789', 'claude', 'non-existent-codebase', null, null]
      );
    });

    test('inherits context from parent conversation', async () => {
      const parentConversation: Conversation = {
        ...existingConversation,
        id: 'parent-conv',
        platform_conversation_id: 'parent-channel',
        codebase_id: 'codebase-123',
        cwd: '/workspace/project',
        ai_assistant_type: 'codex',
      };
      const newConversation: Conversation = {
        ...existingConversation,
        id: 'thread-conv',
        platform_conversation_id: 'thread-123',
        codebase_id: 'codebase-123',
        cwd: '/workspace/project',
        ai_assistant_type: 'codex',
      };

      // First query returns empty (no existing thread conversation)
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      // Second query fetches parent conversation
      mockQuery.mockResolvedValueOnce(createQueryResult([parentConversation]));
      // Third query creates new
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation(
        'discord',
        'thread-123',
        undefined,
        'parent-channel'
      );

      expect(result).toEqual(newConversation);
      expect(mockQuery).toHaveBeenCalledTimes(3);
      // Verify parent lookup
      expect(mockQuery).toHaveBeenNthCalledWith(
        2,
        `SELECT * FROM remote_agent_conversations WHERE platform_type = $1 AND platform_conversation_id = $2 AND id <> '00000000-0000-4000-8000-000000003640'`,
        ['discord', 'parent-channel']
      );
      // Verify inherited values in INSERT
      expect(mockQuery).toHaveBeenNthCalledWith(
        3,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['discord', 'thread-123', 'codex', 'codebase-123', '/workspace/project', null]
      );
      // Parent inheritance short-circuits the config chain.
      expect(loadConfigSpy).not.toHaveBeenCalled();
    });

    test('an unpinned explicit project overrides the parent provider through project configuration', async () => {
      loadConfigSpy.mockResolvedValueOnce(mergedConfig('pi'));
      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...existingConversation, ai_assistant_type: 'codex' }])
      );
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ai_assistant_type: null, default_cwd: '/project' }])
      );
      mockQuery.mockResolvedValueOnce(
        createQueryResult([{ ...existingConversation, ai_assistant_type: 'pi' }])
      );

      await getOrCreateConversation('discord', 'new-thread', 'project-id', 'parent');

      expect(loadConfigSpy).toHaveBeenCalledWith('/project');
      expect(mockQuery).toHaveBeenNthCalledWith(4, expect.any(String), [
        'discord',
        'new-thread',
        'pi',
        'project-id',
        null,
        null,
      ]);
    });

    test('does not inherit when parent has no context', async () => {
      const parentConversation: Conversation = {
        ...existingConversation,
        id: 'parent-conv',
        platform_conversation_id: 'parent-channel',
        codebase_id: null,
        cwd: null,
      };
      const newConversation: Conversation = {
        ...existingConversation,
        id: 'thread-conv',
        platform_conversation_id: 'thread-123',
      };

      mockQuery.mockResolvedValueOnce(createQueryResult([]));
      mockQuery.mockResolvedValueOnce(createQueryResult([parentConversation]));
      mockQuery.mockResolvedValueOnce(createQueryResult([newConversation]));

      const result = await getOrCreateConversation(
        'discord',
        'thread-123',
        undefined,
        'parent-channel'
      );

      expect(result).toEqual(newConversation);
      // Should use inherited assistant type but null for codebase/cwd
      expect(mockQuery).toHaveBeenNthCalledWith(
        3,
        'INSERT INTO remote_agent_conversations (platform_type, platform_conversation_id, ai_assistant_type, codebase_id, cwd, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *',
        ['discord', 'thread-123', 'claude', null, null, null]
      );
    });
  });

  describe('findConversationByPlatformId', () => {
    const cliConversation: Conversation = {
      id: 'conv-cli-1',
      platform_type: 'cli',
      platform_conversation_id: 'cli-1234-abc',
      ai_assistant_type: 'claude',
      codebase_id: null,
      cwd: null,
      isolation_env_id: null,
      title: null,
      hidden: false,
      deleted_at: null,
      user_id: null,
      last_activity_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    };

    test('returns conversation when platform_conversation_id matches', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([cliConversation]));

      const result = await findConversationByPlatformId('cli-1234-abc');

      expect(result).toEqual(cliConversation);
      expect(mockQuery).toHaveBeenCalledWith(
        `SELECT * FROM remote_agent_conversations WHERE platform_conversation_id = $1 AND id <> '00000000-0000-4000-8000-000000003640'`,
        ['cli-1234-abc']
      );
    });

    test('rejects a platform id shared by multiple platforms in either row order', async () => {
      const slack = { ...cliConversation, id: 'conv-slack', platform_type: 'slack' };
      for (const rows of [
        [cliConversation, slack],
        [slack, cliConversation],
      ]) {
        mockQuery.mockResolvedValueOnce(createQueryResult(rows));
        await expect(findConversationByPlatformId('cli-1234-abc')).rejects.toThrow(
          'Ambiguous conversation platform ID'
        );
      }
    });

    test('returns null when no conversation matches', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([]));

      const result = await findConversationByPlatformId('nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('updateConversation', () => {
    test('updates codebase_id only', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

      await updateConversation('conv-123', { codebase_id: 'codebase-456' });

      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE remote_agent_conversations SET codebase_id = $1, updated_at = NOW() WHERE id = $2',
        ['codebase-456', 'conv-123']
      );
    });

    test('updates cwd only', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

      await updateConversation('conv-123', { cwd: '/workspace/project' });

      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE remote_agent_conversations SET cwd = $1, updated_at = NOW() WHERE id = $2',
        ['/workspace/project', 'conv-123']
      );
    });

    test('updates both fields', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

      await updateConversation('conv-123', {
        codebase_id: 'codebase-456',
        cwd: '/workspace/project',
      });

      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE remote_agent_conversations SET codebase_id = $1, cwd = $2, updated_at = NOW() WHERE id = $3',
        ['codebase-456', '/workspace/project', 'conv-123']
      );
    });

    test('does nothing when no updates provided', async () => {
      await updateConversation('conv-123', {});

      expect(mockQuery).not.toHaveBeenCalled();
    });

    test('allows setting codebase_id to null', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

      await updateConversation('conv-123', { codebase_id: null });

      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE remote_agent_conversations SET codebase_id = $1, updated_at = NOW() WHERE id = $2',
        [null, 'conv-123']
      );
    });

    test('throws ConversationNotFoundError when conversation not found (rowCount === 0)', async () => {
      // Simulate UPDATE returning 0 rows affected
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0));

      await expect(
        updateConversation('non-existent-id', { codebase_id: 'codebase-456' })
      ).rejects.toThrow(ConversationNotFoundError);

      // Verify the error contains the conversation ID
      try {
        mockQuery.mockResolvedValueOnce(createQueryResult([], 0));
        await updateConversation('test-conv-id', { cwd: '/workspace' });
      } catch (error) {
        expect(error).toBeInstanceOf(ConversationNotFoundError);
        expect((error as ConversationNotFoundError).conversationId).toBe('test-conv-id');
        expect((error as ConversationNotFoundError).message).toBe(
          'Conversation not found: test-conv-id'
        );
      }
    });
  });

  describe('selectConversationProject', () => {
    const current = (codebase_id: string) =>
      createQueryResult([{ codebase_id, binding_generation: 4 }]);

    test('a start attaching the project the conversation names keeps its binding and selection', async () => {
      mockQuery.mockResolvedValueOnce(current('codebase-a'));

      expect(
        await selectConversationProject('conv-123', 'codebase-a', 'keep-same-project')
      ).toEqual({ project: 'codebase-a', generation: 4 });
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['a start attaching another project', 'codebase-b', 'keep-same-project'],
      ['a switch to the same project', 'codebase-a', 'clear'],
    ] as const)(
      '%s drops the binding and starts a new selection',
      async (_label, project, binding) => {
        mockQuery.mockResolvedValueOnce(current('codebase-a'));
        mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

        expect(await selectConversationProject('conv-123', project, binding)).toEqual({
          project,
          generation: 5,
        });
        expect(mockQuery).toHaveBeenLastCalledWith(
          'UPDATE remote_agent_conversations SET codebase_id = $1, cwd = NULL, isolation_env_id = NULL, binding_generation = $2, updated_at = NOW() WHERE id = $3',
          [project, 5, 'conv-123']
        );
      }
    );
  });

  describe('bindConversationCheckout', () => {
    const selection = { project: 'codebase-a', generation: 4 };

    test('writes the checkout only while the conversation holds the selection, and says it did', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 1));

      const bound = await bindConversationCheckout('conv-123', selection, {
        cwd: '/wt/a',
        isolation_env_id: 'env-a',
      });

      expect(bound).toBe(true);
      expect(mockQuery).toHaveBeenCalledWith(
        'UPDATE remote_agent_conversations SET cwd = $1, isolation_env_id = $2, updated_at = NOW() WHERE id = $3 AND codebase_id = $4 AND binding_generation = $5',
        ['/wt/a', 'env-a', 'conv-123', 'codebase-a', 4]
      );
    });

    test('reports a skip when the conversation holds another selection', async () => {
      mockQuery.mockResolvedValueOnce(createQueryResult([], 0));

      expect(
        await bindConversationCheckout('conv-123', selection, { isolation_env_id: null })
      ).toBe(false);
    });
  });

  describe('getConversationCheckoutFor', () => {
    const selection = { project: 'codebase-a', generation: 4 };
    const row = (codebase_id: string, binding_generation: number) =>
      createQueryResult([{ codebase_id, isolation_env_id: 'env-a', binding_generation }]);

    test('returns the checkout the conversation holds under the selection', async () => {
      mockQuery.mockResolvedValueOnce(row('codebase-a', 4));

      expect(await getConversationCheckoutFor('conv-123', selection)).toEqual({
        conversationId: 'conv-123',
        selection,
        isolationEnvId: 'env-a',
      });
    });

    test.each([
      ['another project', 'codebase-b', 4],
      ['a later selection of the same project', 'codebase-a', 5],
    ])('returns no checkout under %s', async (_label, project, generation) => {
      mockQuery.mockResolvedValueOnce(row(project, generation));

      expect((await getConversationCheckoutFor('conv-123', selection)).isolationEnvId).toBeNull();
    });
  });
});
