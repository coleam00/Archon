import { describe, test, expect, mock } from 'bun:test';
import { getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager } from '@archon/core';
import {
  NO_PROVIDER_INSTALLED_MESSAGE,
  NoDefaultProviderError,
  type ProviderRegistry,
} from '@archon/provider-contract';
import type { WebAdapter } from '../adapters/web';
import { validationErrorHook } from './openapi-defaults';
import { mockAllWorkflowModules } from '../test/workflow-mock-factories';

const mockFindConversationByPlatformId = mock(
  async (_platformId: string) =>
    null as null | {
      id: string;
      platform_conversation_id: string;
      title: string | null;
      created_at: Date;
      updated_at: Date;
      platform_type: string;
      deleted_at: Date | null;
      codebase_id: string | null;
    }
);
const mockSoftDeleteConversation = mock(async (_id: string) => {});
const mockUpdateConversationTitle = mock(async (_id: string, _title: string) => {});

const mockGenerateAndSetTitle = mock(async (..._args: unknown[]) => {});
const mockResolveTitleRequest = mock(async () => ({
  provider: 'claude',
  options: {} as Record<string, unknown>,
}));
mock.module('@archon/core', () => ({
  handleMessage: mock(async () => {}),
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  ProjectRegistrationError: class ProjectRegistrationError extends Error {},
  inspectProjectBaseBranch: mock(async () => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })),
  cloneRepository: mock(async () => {}),
  registerRepository: mock(async () => ({ success: true })),
  removeWorktree: mock(async () => ({ success: true })),
  ConversationNotFoundError: class ConversationNotFoundError extends Error {
    constructor(id: string) {
      super(`Conversation not found: ${id}`);
      this.name = 'ConversationNotFoundError';
    }
  },
  generateTitle: mockGenerateAndSetTitle,
  resolveTitleRequest: mockResolveTitleRequest,
  getArchonWorkspacesPath,
  createLogger: () => ({
    fatal: mock(() => undefined),
    error: mock(() => undefined),
    warn: mock(() => undefined),
    info: mock(() => undefined),
    debug: mock(() => undefined),
    trace: mock(() => undefined),
    child: mock(function (this: unknown) {
      return this;
    }),
    bindings: mock(() => ({ module: 'test' })),
    isLevelEnabled: mock(() => true),
    level: 'info',
  }),
}));

mockAllWorkflowModules();

const mockGetOrCreateConversation = mock(async () => ({
  id: 'internal-uuid-123',
  platform_conversation_id: 'web-test-abc',
  title: null,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  platform_type: 'web',
  deleted_at: null,
  codebase_id: null as string | null,
}));
mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  findConversationByPlatformId: mockFindConversationByPlatformId,
  softDeleteConversation: mockSoftDeleteConversation,
  updateConversationTitle: mockUpdateConversationTitle,
  listConversations: mock(async () => []),
  getOrCreateConversation: mockGetOrCreateConversation,
}));

mock.module('@archon/core/db/isolation-environments', () => ({ withCheckoutRemoval: mock() }));
mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
}));
mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
}));
const mockAddMessage = mock(async (_convId: string, _role: string, _content: string) => ({
  id: 'msg-uuid-1',
}));
mock.module('@archon/core/db/messages', () => ({
  addMessage: mockAddMessage,
}));
mock.module('@archon/core/db/codebases', () => ({
  listCodebaseClaims: mock(async () => [{ default_cwd: '/tmp/project' }]),
  getCodebase: mock(async () => null),
}));

import { registerApiRoutes } from './api';

const MOCK_CONV = {
  id: 'internal-uuid-123',
  platform_conversation_id: 'web-test-abc',
  title: null,
  created_at: new Date(),
  updated_at: new Date(),
  platform_type: 'web',
  deleted_at: null,
  codebase_id: null,
};

function makeApp(
  webAdapter = {} as WebAdapter,
  lockManager = {} as ConversationLockManager
): OpenAPIHono {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  registerApiRoutes(app, webAdapter, lockManager);
  return app;
}

const json = { 'Content-Type': 'application/json' };
const rename = { method: 'PATCH', headers: json, body: JSON.stringify({ title: 'New Title' }) };

describe('GET /api/conversations/:id', () => {
  test('returns the conversation with dates as ISO strings', async () => {
    const now = new Date('2025-06-01T12:00:00.000Z');
    mockFindConversationByPlatformId.mockImplementationOnce(async () => ({
      ...MOCK_CONV,
      created_at: now,
      updated_at: now,
      deleted_at: null,
      last_activity_at: undefined, // mock omission
    }));

    const response = await makeApp().request('/api/conversations/web-test-abc');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      platform_conversation_id: 'web-test-abc',
      created_at: '2025-06-01T12:00:00.000Z',
      updated_at: '2025-06-01T12:00:00.000Z',
      deleted_at: null,
      last_activity_at: null,
    });
  });

  test('returns 500 when DB throws unexpectedly', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => {
      throw new Error('DB connection lost');
    });
    const response = await makeApp().request('/api/conversations/web-test-abc');
    expect(response.status).toBe(500);
  });
});

test.each([{ method: 'GET' }, { method: 'DELETE' }, rename])(
  '$method of an unknown conversation id is 404',
  async init => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => null);
    const response = await makeApp().request('/api/conversations/web-nonexistent-id', init);
    expect(response.status).toBe(404);
  }
);

test('DELETE soft-deletes the conversation by its internal id', async () => {
  mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
  const response = await makeApp().request('/api/conversations/web-test-abc', {
    method: 'DELETE',
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ success: true });
  expect(mockSoftDeleteConversation).toHaveBeenCalledWith('internal-uuid-123');
});

describe('PATCH /api/conversations/:id', () => {
  test('resolves platform ID and updates title using internal ID', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    const response = await makeApp().request('/api/conversations/web-test-abc', rename);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(mockUpdateConversationTitle).toHaveBeenCalledWith('internal-uuid-123', 'New Title');
  });

  test('returns 400 for malformed JSON body', async () => {
    const response = await makeApp().request('/api/conversations/web-test-abc', {
      method: 'PATCH',
      headers: json,
      body: 'not valid json{',
    });
    expect(response.status).toBe(400);
  });

  test('a body without a title succeeds and changes nothing', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    const callsBefore = mockUpdateConversationTitle.mock.calls.length;
    const response = await makeApp().request('/api/conversations/web-test-abc', {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({}),
    });
    expect(response.status).toBe(200);
    expect(mockUpdateConversationTitle.mock.calls.length).toBe(callsBefore);
  });

  test('truncates title to 255 characters', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    const response = await makeApp().request('/api/conversations/web-test-abc', {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ title: 'a'.repeat(300) }),
    });
    expect(response.status).toBe(200);
    const lastCall = mockUpdateConversationTitle.mock.calls.at(-1) as [string, string];
    expect(lastCall[1].length).toBe(255);
  });
});

describe('POST /api/conversations', () => {
  const create = (body: string, web?: WebAdapter, lock?: ConversationLockManager) =>
    makeApp(web, lock).request('/api/conversations', { method: 'POST', headers: json, body });

  test('creates a conversation with a server-generated id and dispatches nothing', async () => {
    const response = await create(JSON.stringify({}));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { conversationId: string; dispatched?: boolean };
    expect(body).toMatchObject({ conversationId: 'web-test-abc', id: 'internal-uuid-123' });
    expect(body.dispatched).toBeUndefined();
  });

  test.each([JSON.stringify({ conversationId: 'my-custom-id' }), 'not valid json{'])(
    'refuses %s',
    async body => {
      expect((await create(body)).status).toBe(400);
    }
  );

  test('answers 400 with the missing-provider guidance when no default provider is configured', async () => {
    mockGetOrCreateConversation.mockRejectedValueOnce(
      new NoDefaultProviderError('/home/config.yaml')
    );

    const response = await create(JSON.stringify({}));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: expect.stringContaining('/home/config.yaml'),
      refusal: { code: 'no_default_provider' },
    });
  });

  test('answers 400 with the install guidance when no provider is installed at all', async () => {
    const none: ProviderRegistry = { get: () => undefined, list: () => [] };
    mockGetOrCreateConversation.mockRejectedValueOnce(
      new NoDefaultProviderError('/home/config.yaml', none)
    );

    const response = await create(JSON.stringify({}));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: NO_PROVIDER_INSTALLED_MESSAGE,
      refusal: { code: 'no_provider_installed' },
    });
  });

  test('an unrelated creation failure still answers a generic 500', async () => {
    mockGetOrCreateConversation.mockRejectedValueOnce(new Error('database unavailable'));

    const response = await create(JSON.stringify({}));

    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Failed to create conversation' });
  });

  describe('with a message (atomic create+send)', () => {
    const lock = {
      acquireLock: mock(async (_convId: string, fn: () => Promise<void>) => {
        await fn();
        return { status: 'started' as const };
      }),
    } as unknown as ConversationLockManager;
    const web = {
      emitLockEvent: mock((_convId: string, _locked: boolean) => {}),
      emitSSE: mock(async (_convId: string, _data: string) => {}),
    } as unknown as WebAdapter;
    const send = (message: string) => create(JSON.stringify({ message }), web, lock);

    test('creates the conversation, persists the message and dispatches it', async () => {
      const response = await send('hello');
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        conversationId: 'web-test-abc',
        id: 'internal-uuid-123',
        dispatched: true,
      });
      expect(mockAddMessage.mock.calls.at(-1)?.slice(0, 3)).toEqual([
        'internal-uuid-123',
        'user',
        'hello',
      ]);
    });

    test('forwards the resolved small-tier provider and options to title generation (#1855)', async () => {
      const titleOptions = {
        model: 'gpt-5.5',
        assistantConfig: { modelReasoningEffort: 'minimal' },
      };
      mockResolveTitleRequest.mockResolvedValueOnce({ provider: 'codex', options: titleOptions });
      await send('summarize this repo');
      // Title generation is chained behind resolveTitleRequest — flush microtasks.
      await new Promise(resolve => setTimeout(resolve, 0));
      const lastCall = mockGenerateAndSetTitle.mock.calls.at(-1);
      expect(lastCall?.[2]).toEqual({ provider: 'codex', options: titleOptions });
    });

    test("title generation spends the conversation's project credential", async () => {
      const conversation = await mockGetOrCreateConversation();
      mockGetOrCreateConversation.mockResolvedValueOnce({ ...conversation, codebase_id: 'cb-1' });
      mockResolveTitleRequest.mockResolvedValueOnce({ provider: 'claude', options: {} });
      await send('summarize this repo');
      await new Promise(resolve => setTimeout(resolve, 0));
      // generateTitle(conversationId, message, request, cwd, codebaseId)
      expect(mockGenerateAndSetTitle.mock.calls.at(-1)?.[4]).toBe('cb-1');
    });

    test('skips title generation for slash commands', async () => {
      const callsBefore = mockGenerateAndSetTitle.mock.calls.length;
      await send('/status');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(mockGenerateAndSetTitle.mock.calls.length).toBe(callsBefore);
    });
  });
});

// Forge adapter platform ids carry slashes, `#` and `!` (e.g. "owner/repo#24"). The client
// URL-encodes them and the route must look up the decoded id (#476).
describe('forge platform ids with encoded slashes', () => {
  const FORGE_CONV = { ...MOCK_CONV, id: 'forge-internal-uuid', platform_type: 'gitea' };
  const effects = {
    GET: () => undefined,
    DELETE: () =>
      expect(mockSoftDeleteConversation).toHaveBeenLastCalledWith('forge-internal-uuid'),
    PATCH: () =>
      expect(mockUpdateConversationTitle).toHaveBeenLastCalledWith(
        'forge-internal-uuid',
        'New Title'
      ),
  };
  for (const [encoded, decoded] of [
    ['CyberFitz-LLC%2Fdevops-platform%2324', 'CyberFitz-LLC/devops-platform#24'],
    ['owner%2Frepo!42', 'owner/repo!42'],
  ]) {
    test.each([{ method: 'GET' }, { method: 'DELETE' }, rename])(
      `$method resolves ${decoded}`,
      async init => {
        mockFindConversationByPlatformId.mockImplementationOnce(async () => ({
          ...FORGE_CONV,
          platform_conversation_id: decoded,
        }));
        const response = await makeApp().request(`/api/conversations/${encoded}`, init);
        expect(response.status).toBe(200);
        expect(mockFindConversationByPlatformId).toHaveBeenLastCalledWith(decoded);
        effects[init.method as keyof typeof effects]();
      }
    );
  }
});
