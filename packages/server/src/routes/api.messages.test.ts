import { describe, test, expect, mock, beforeEach, spyOn } from 'bun:test';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getArchonHome, getArchonWorkspacesPath } from '@archon/paths/archon-paths';
import { OpenAPIHono } from '@hono/zod-openapi';
import type { ConversationLockManager, HandleMessageContext } from '@archon/core';
import { SSEStreamingApi } from 'hono/streaming';
import { WebAdapter } from '../adapters/web';
import { MessagePersistence } from '../adapters/web/persistence';
import { SSETransport, DASHBOARD_STREAM } from '../adapters/web/transport';
import { WorkflowEventBridge } from '../adapters/web/workflow-bridge';
import { validationErrorHook } from './openapi-defaults';
import { getLog } from './api-route-kit';
import { makeIdleLockStats } from '../test/conversation-lock-fixtures';
import { makeListDashboardRunsMock, mockAllWorkflowModules } from '../test/workflow-mock-factories';
import { MAX_TOOL_OUTPUT_CHARS } from '../adapters/web/truncate';
import { sendMessageBodySchema } from './schemas/conversation.schemas';

// ---------------------------------------------------------------------------
// Mock setup — must be before dynamic imports of mocked modules
// ---------------------------------------------------------------------------

const mockFindConversationByPlatformId = mock(
  async (_id: string) =>
    null as null | {
      id: string;
      platform_conversation_id: string;
      title: string | null;
      ai_assistant_type: string;
      created_at: Date;
      updated_at: Date;
      platform_type: string;
      deleted_at: Date | null;
      codebase_id: string | null;
    }
);
const mockAddMessage = mock(
  async (_conversationId: string, _role: 'user' | 'assistant', _content: string) => ({
    id: 'msg-uuid-1',
    conversation_id: _conversationId,
    role: _role,
    content: _content,
    metadata: '{}',
    user_id: null,
    created_at: new Date().toISOString(),
  })
);
const mockListMessages = mock<typeof import('@archon/core/db/messages')['listMessages']>(
  async () => []
);
const mockHandleMessage = mock(async () => {});

mock.module('@archon/core', () => ({
  handleMessage: mockHandleMessage,
  getDatabaseType: () => 'sqlite',
  loadConfig: mock(async () => ({})),
  ProjectRegistrationError: class ProjectRegistrationError extends Error {},
  inspectProjectBaseBranch: mock(async () => ({
    kind: 'repo',
    defaultBranch: 'dev',
    reason: null,
  })),
  cloneRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  registerRepository: mock(async () => ({ codebaseId: 'x', alreadyExisted: false })),
  ConversationNotFoundError: class ConversationNotFoundError extends Error {
    constructor(id: string) {
      super(`Conversation not found: ${id}`);
      this.name = 'ConversationNotFoundError';
    }
  },
  getArchonWorkspacesPath,
  generateTitle: mock(async () => {}),
  resolveTitleRequest: mock(async () => ({ provider: 'claude', options: {} })),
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

const realCanonicalPath = await import('@archon/paths/canonical-path');
mock.module('@archon/paths/canonical-path', () => ({
  ...realCanonicalPath,
  canonicalPath: async (path: string) => path,
}));
mock.module('@archon/paths', () => ({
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
  getWorkflowFolderSearchPaths: mock(() => ['.archon/workflows']),
  getCommandFolderSearchPaths: mock(() => ['.archon/commands']),
  getBundledWorkflowsPath: mock(() => '/tmp/.archon-test-nonexistent/workflows'),
  getArchonWorkspacesPath,
}));

mockAllWorkflowModules();

mock.module('@archon/git', () => ({
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  isAncestor: mock(async () => false),
  removeSafeDirectory: mock(async () => undefined),
  removeWorktree: mock(async () => {}),
  toRepoPath: (p: string) => p,
  toWorktreePath: (p: string) => p,
}));

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  findConversationByPlatformId: mockFindConversationByPlatformId,
  getConversationByPlatformId: (_platform: string, id: string) =>
    mockFindConversationByPlatformId(id),
  listConversations: mock(async () => []),
  getOrCreateConversation: mock(async () => ({
    id: 'internal-uuid-123',
    platform_conversation_id: 'web-test-abc',
    title: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    platform_type: 'web',
    deleted_at: null,
    codebase_id: null,
    ai_assistant_type: 'claude',
  })),
  softDeleteConversation: mock(async () => {}),
  updateConversationTitle: mock(async () => {}),
  getConversationById: mock(async () => null),
}));

mock.module('@archon/core/db/codebases', () => ({
  listCodebaseClaims: mock(async () => [{ default_cwd: '/tmp/project' }]),
  getCodebase: mock(async () => null),
  deleteCodebase: mock(async () => {}),
}));

mock.module('@archon/core/db/isolation-environments', () => ({
  withCheckoutRemoval: mock(),
  listByCodebase: mock(async () => []),
  updateStatus: mock(async () => {}),
}));

mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  getWorkflowRunForAttention: mock(async () => null),
  listWorkflowRuns: mock(async () => []),
  listDashboardRuns: makeListDashboardRunsMock(),
  getWorkflowRun: mock(async () => null),
  cancelWorkflowRun: mock(async () => {}),
}));

mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listUsageHistories: mock(async () => new Map()),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  listWorkflowEvents: mock(async () => []),
}));

mock.module('@archon/core/db/messages', () => ({
  addMessage: mockAddMessage,
  listMessages: mockListMessages,
}));

import { registerApiRoutes } from './api';
import { ConversationLockManager as RealLockManager } from '@archon/core/utils/conversation-lock';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const MOCK_CONV = {
  id: 'internal-uuid-123',
  platform_conversation_id: 'web-test-abc',
  title: null,
  ai_assistant_type: 'claude',
  created_at: new Date(),
  updated_at: new Date(),
  platform_type: 'web',
  deleted_at: null,
  codebase_id: null,
};

const MOCK_MESSAGES = [
  {
    id: 'msg-1',
    conversation_id: 'internal-uuid-123',
    role: 'user' as const,
    content: 'Hello there',
    metadata: '{}',
    user_id: null,
    created_at: new Date().toISOString(),
  },
  {
    id: 'msg-2',
    conversation_id: 'internal-uuid-123',
    role: 'assistant' as const,
    content: 'Hi! How can I help?',
    metadata: '{"toolCalls":[]}',
    user_id: null,
    created_at: new Date().toISOString(),
  },
];

function makeApp(
  webAdapter?: WebAdapter,
  lockManager?: ConversationLockManager
): { app: OpenAPIHono; mockWebAdapter: WebAdapter } {
  const app = new OpenAPIHono({ defaultHook: validationErrorHook });
  const mockWebAdapter =
    webAdapter ??
    ({
      emitSSE: mock(async () => {}),
      emitLockEvent: mock(async () => {}),
    } as unknown as WebAdapter);
  const mockLockManager = {
    acquireLock: mock(async (_id: string, fn: () => Promise<void>) => {
      await fn();
      return { status: 'started' };
    }),
    getStats: mock(makeIdleLockStats),
  } as unknown as ConversationLockManager;
  registerApiRoutes(app, mockWebAdapter, lockManager ?? mockLockManager);
  return { app, mockWebAdapter };
}

// ---------------------------------------------------------------------------
// Tests: POST /api/conversations/:id/cancel
// ---------------------------------------------------------------------------

describe('POST /api/conversations/:id/cancel', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockFindConversationByPlatformId.mockResolvedValue(null);
    mockHandleMessage.mockReset();
  });

  async function cancel(app: OpenAPIHono, turnId: string, id = 'web-test-abc'): Promise<Response> {
    return app.request(`/api/conversations/${id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId }),
    });
  }

  test('does nothing when no reply is in flight', async () => {
    const { app } = makeApp(undefined, new RealLockManager());
    const response = await cancel(app, 'no-such-turn');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: false });
  });

  test('aborts the signal the in-flight turn was handed, once', async () => {
    let turnSignal: AbortSignal | undefined;
    let turnEnded!: () => void;
    const ended = new Promise<void>(resolve => {
      turnEnded = resolve;
    });
    mockHandleMessage.mockImplementationOnce(
      async (...args: unknown[]) =>
        new Promise<void>(resolve => {
          turnSignal = (args[3] as HandleMessageContext).abortSignal;
          turnSignal?.addEventListener('abort', () => resolve(), { once: true });
        })
    );
    const lockManager = new RealLockManager();
    const { app, mockWebAdapter } = makeApp(undefined, lockManager);
    (mockWebAdapter.emitLockEvent as ReturnType<typeof mock>).mockImplementation(
      async (_id: string, locked: boolean) => {
        if (!locked) turnEnded();
      }
    );

    const sent = await app.request('/api/conversations/web-test-abc/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'write a long essay' }),
    });
    const { turnId } = (await sent.json()) as { turnId: string };
    expect(turnSignal?.aborted).toBe(false);

    expect(await (await cancel(app, turnId)).json()).toEqual({ cancelled: true });
    expect(turnSignal?.aborted).toBe(true);
    // The turn ends and releases the conversation; a stop arriving after that is a no-op.
    await ended;
    expect(await (await cancel(app, turnId)).json()).toEqual({ cancelled: false });
  });

  test('refuses an id that is not a web conversation id, and a stop that names no reply', async () => {
    const { app } = makeApp(undefined, new RealLockManager());
    expect((await cancel(app, 'turn', 'bad.id')).status).toBe(400);
    const unnamed = await app.request('/api/conversations/web-test-abc/cancel', {
      method: 'POST',
    });
    expect(unnamed.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Tests: POST /api/conversations/:id/message
// ---------------------------------------------------------------------------

describe('POST /api/conversations/:id/message', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockHandleMessage.mockReset();
    mockAddMessage.mockReset();
  });

  test('publishes JSON and multipart message request bodies', async () => {
    const { app } = makeApp();
    const response = await app.request('/api/openapi.json');
    expect(response.status).toBe(200);
    const doc = (await response.json()) as ReturnType<typeof app.getOpenAPIDocument>;
    type Schema = NonNullable<NonNullable<typeof doc.components>['schemas']>[string];
    function resolve(schema: Schema | undefined): Exclude<Schema, { $ref: string }> {
      if (!schema) throw new Error('Missing schema');
      if ('$ref' in schema)
        return resolve(doc.components?.schemas?.[schema.$ref.split('/').at(-1) ?? '']);
      return schema;
    }
    const body = doc.paths['/api/conversations/{id}/message']?.post?.requestBody;
    if (!body || '$ref' in body) throw new Error('Missing message request body');
    expect(body.required).toBe(true);
    expect(Object.keys(body.content)).toEqual(['application/json', 'multipart/form-data']);
    const json = resolve(body.content['application/json']?.schema);
    const form = resolve(body.content['multipart/form-data']?.schema);
    for (const schema of [json, form]) {
      expect(schema.required).toEqual(['message']);
      expect(resolve(schema.properties?.message)).toMatchObject({ type: 'string', minLength: 1 });
    }
    expect(json.properties?.files).toBeUndefined();
    const files = resolve(form.properties?.files);
    expect(files).toMatchObject({ type: 'array', maxItems: 5 });
    if (!files.items || Array.isArray(files.items)) throw new Error('Missing file item schema');
    expect(resolve(files.items)).toMatchObject({ type: 'string', format: 'binary' });
  });

  test.each(['json', 'multipart'] as const)(
    '%s message validation follows the published schema',
    async transport => {
      mockFindConversationByPlatformId.mockResolvedValue(null);
      const { app } = makeApp();
      for (const message of [undefined, '', 'a', ' ', 'Hello']) {
        mockHandleMessage.mockClear();
        const form = new FormData();
        if (message !== undefined) form.set('message', message);
        const valid = sendMessageBodySchema.safeParse({ message }).success;
        const response = await app.request('/api/conversations/web-test-abc/message', {
          method: 'POST',
          ...(transport === 'json'
            ? {
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ message }),
              }
            : { body: form }),
        });
        expect(response.status).toBe(valid ? 200 : 400);
        expect(await response.json()).toEqual(
          valid
            ? { accepted: true, status: 'started' }
            : { error: 'message must be a non-empty string' }
        );
        expect(mockHandleMessage).toHaveBeenCalledTimes(valid ? 1 : 0);
      }
    }
  );

  test.each(['too many', 'too large'] as const)('refuses %s attachments', async kind => {
    mockFindConversationByPlatformId.mockResolvedValue(null);
    const { app } = makeApp();
    const form = new FormData();
    form.set('message', 'Hello');
    for (let index = 0; index < (kind === 'too many' ? 6 : 1); index++) {
      const content = kind === 'too large' ? new Uint8Array(10 * 1024 * 1024 + 1) : 'hello';
      form.append('files', new File([content], 'file.txt', { type: 'text/plain' }));
    }
    const response = await app.request('/api/conversations/web-test-abc/message', {
      method: 'POST',
      body: form,
    });
    expect(response.status).toBe(400);
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockAddMessage).not.toHaveBeenCalled();
  });

  // scripts/upload-rules-conformance.test.ts compares the console's rule with this one.
  // A FormData part with no type goes out as application/octet-stream, as a browser sends
  // it, and the parser may guess another.
  test.each([
    ['logo.svg', 'image/svg+xml', 400],
    ['p.heic', 'image/heic', 400],
    ['a.bmp', 'image/bmp', 400],
    ['a.yaml', 'application/x-yaml', 200],
    ['a.toml', 'application/toml', 200],
    ['a.sh', 'application/x-sh', 200],
    ['a.yaml', '', 200],
    ['a.xml', '', 200],
    ['a.ini', '', 200],
    ['a.env', '', 200],
    ['a.swift', '', 200],
    ['a.php', '', 200],
    ['a.rs', '', 200],
    ['a.json', '', 200],
    ['a.zip', 'application/zip', 400],
  ])('answers an upload of %s (%s) with %i', async (name, type, status) => {
    mockFindConversationByPlatformId.mockResolvedValue(null);
    const { app } = makeApp();
    const form = new FormData();
    form.set('message', 'Hello');
    form.append('files', new File(['x'], name, { type }));
    const response = await app.request('/api/conversations/web-test-abc/message', {
      method: 'POST',
      body: form,
    });
    expect(response.status).toBe(status);
  });

  test('refuses the whole send when a later file has an unsupported type', async () => {
    mockFindConversationByPlatformId.mockResolvedValue(null);
    const { app } = makeApp();
    const form = new FormData();
    form.set('message', 'Hello');
    form.append('files', new File(['hello'], 'sent-first.txt', { type: 'text/plain' }));
    form.append('files', new File(['x'], 'p.heic', { type: 'image/heic' }));
    const response = await app.request('/api/conversations/web-test-mixed/message', {
      method: 'POST',
      body: form,
    });
    expect(response.status).toBe(400);
    const uploadDir = join(getArchonHome(), 'artifacts', 'uploads');
    const stored = existsSync(uploadDir) ? readdirSync(uploadDir) : [];
    expect(stored.filter(name => name.endsWith('sent-first.txt'))).toEqual([]);
    expect(mockHandleMessage).not.toHaveBeenCalled();
    expect(mockAddMessage).not.toHaveBeenCalled();
  });

  test('persists the user message to the conversation it was sent to', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    const { app } = makeApp();
    await app.request('/api/conversations/web-test-abc/message', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Test message' }),
    });
    expect(mockAddMessage).toHaveBeenCalledWith(
      MOCK_CONV.id,
      'user',
      'Test message',
      undefined,
      undefined
    );
  });

  test.each(['not-valid-json{', 'null', '"Hello"', '["Hello"]', '{"message":42}'])(
    'refuses a JSON body with no string message: %s',
    async body => {
      const { app } = makeApp();
      const response = await app.request('/api/conversations/web-test-abc/message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      expect(response.status).toBe(400);
      expect(mockHandleMessage).not.toHaveBeenCalled();
      expect(mockAddMessage).not.toHaveBeenCalled();
    }
  );
});

// ---------------------------------------------------------------------------
// Tests: GET /api/conversations/:id/messages
// ---------------------------------------------------------------------------

describe('GET /api/conversations/:id/messages', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockListMessages.mockReset();
  });

  test('returns message history for a conversation', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockListMessages.mockImplementationOnce(async () => MOCK_MESSAGES);

    const { app } = makeApp();
    const response = await app.request('/api/conversations/web-test-abc/messages');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ id: string; role: string; content: string }>;
    expect(Array.isArray(body)).toBe(true);
    expect(body.length).toBe(2);
    expect(body[0]?.role).toBe('user');
    expect(body[1]?.role).toBe('assistant');
  });

  test('normalizes JSONB metadata (object) to JSON string', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockListMessages.mockImplementationOnce(async () => [
      {
        id: 'msg-1',
        conversation_id: MOCK_CONV.id,
        role: 'assistant' as const,
        content: 'Response',
        // Simulate PostgreSQL returning JSONB as an object
        metadata: { toolCalls: [{ name: 'bash' }] } as unknown as string,
        user_id: null,
        created_at: new Date().toISOString(),
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/conversations/web-test-abc/messages');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ metadata: string }>;
    // Metadata should be serialized to JSON string for frontend consumption
    expect(typeof body[0]?.metadata).toBe('string');
    const parsed = JSON.parse(body[0]?.metadata ?? '{}') as { toolCalls: unknown[] };
    expect(Array.isArray(parsed.toolCalls)).toBe(true);
  });

  test('falls back to empty JSON object when metadata serialization fails', async () => {
    const circular: Record<string, unknown> = { self: null };
    circular.self = circular;

    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockListMessages.mockImplementationOnce(async () => [
      {
        id: 'msg-1',
        conversation_id: MOCK_CONV.id,
        role: 'assistant' as const,
        content: 'Response',
        // Simulate unserializable metadata from PostgreSQL JSONB
        metadata: circular as unknown as string,
        user_id: null,
        created_at: new Date().toISOString(),
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/conversations/web-test-abc/messages');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ metadata: string }>;
    expect(body[0]?.metadata).toBe('{}');
  });

  test('returns 404 when conversation not found', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => null);
    const { app } = makeApp();
    const response = await app.request('/api/conversations/unknown-conv/messages');
    expect(response.status).toBe(404);
  });

  test('reads the requested page size, 200 by default and at most 500', async () => {
    mockFindConversationByPlatformId.mockImplementation(async () => MOCK_CONV);
    mockListMessages.mockImplementation(async () => []);
    const { app } = makeApp();
    for (const query of ['?limit=10', '', '?limit=500']) {
      expect((await app.request(`/api/conversations/web-test-abc/messages${query}`)).status).toBe(
        200
      );
    }
    expect(mockListMessages.mock.calls).toEqual([
      [MOCK_CONV.id, 10],
      [MOCK_CONV.id, 200],
      [MOCK_CONV.id, 500],
    ]);
  });

  test.each(['1.5', 'abc', '-1', '0', '501'])('refuses limit=%s', async limit => {
    mockFindConversationByPlatformId.mockImplementation(async () => MOCK_CONV);
    mockListMessages.mockImplementation(async () => []);
    const { app } = makeApp();
    const response = await app.request(`/api/conversations/web-test-abc/messages?limit=${limit}`);
    expect(response.status).toBe(400);
    expect(mockListMessages).not.toHaveBeenCalled();
  });

  test('returns 500 when DB throws', async () => {
    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockListMessages.mockImplementationOnce(async () => {
      throw new Error('DB failure');
    });
    const { app } = makeApp();
    const response = await app.request('/api/conversations/web-test-abc/messages');
    expect(response.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// Tests: GET /api/conversations/:id/messages — tool output bounding (#2236)
// ---------------------------------------------------------------------------

describe('GET /api/conversations/:id/messages — tool output bounding', () => {
  beforeEach(() => {
    mockFindConversationByPlatformId.mockReset();
    mockListMessages.mockReset();
  });

  test('truncates large tool output in hydration metadata', async () => {
    const largeOutput = 'y'.repeat(MAX_TOOL_OUTPUT_CHARS + 10_000);
    const storedMetadata = JSON.stringify({
      toolCalls: [
        {
          name: 'bash',
          input: { command: 'cat file.txt' },
          output: largeOutput,
          duration: 500,
        },
      ],
    });

    mockFindConversationByPlatformId.mockImplementationOnce(async () => MOCK_CONV);
    mockListMessages.mockImplementationOnce(async () => [
      {
        id: 'msg-tool',
        conversation_id: MOCK_CONV.id,
        role: 'assistant' as const,
        content: '',
        metadata: storedMetadata,
        user_id: null,
        created_at: new Date().toISOString(),
      },
    ]);

    const { app } = makeApp();
    const response = await app.request('/api/conversations/web-test-abc/messages');
    expect(response.status).toBe(200);

    const body = (await response.json()) as Array<{ metadata: string }>;
    const returnedMeta = JSON.parse(body[0]!.metadata) as {
      toolCalls: Array<{ output: string }>;
    };

    expect(returnedMeta.toolCalls[0]!.output.length).toBeLessThan(largeOutput.length);
  });
});

type ResponseReader = Pick<ReadableStreamDefaultReader<Uint8Array>, 'read' | 'cancel'>;

/**
 * A real web adapter behind the routes, with heartbeat sleeps held until the test (or
 * teardown) releases them, so stream delivery is deterministic.
 */
function sseHarness() {
  const transport = new SSETransport();
  const adapter = new WebAdapter(
    transport,
    new MessagePersistence((id, event) => transport.emit(id, event)),
    new WorkflowEventBridge(transport)
  );
  const { app } = makeApp(adapter);
  const waits: ReturnType<typeof Promise.withResolvers<void>>[] = [];
  const sleeps: { stream: SSEStreamingApi; ms: number }[] = [];
  const sleep = spyOn(SSEStreamingApi.prototype, 'sleep').mockImplementation(function (
    this: SSEStreamingApi,
    ms: number
  ) {
    sleeps.push({ stream: this, ms });
    const wait = Promise.withResolvers<void>();
    waits.push(wait);
    return wait.promise;
  });
  const readers: ResponseReader[] = [];
  async function settle(): Promise<void> {
    for (let i = 0; i < 40; i++) await Promise.resolve();
  }
  async function open(conversationId = 'web-test-abc'): Promise<ResponseReader> {
    const response = await app.request(`/api/stream/${conversationId}`);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('text/event-stream');
    if (!response.body) throw new Error('Missing SSE response body');
    const reader = response.body.getReader();
    readers.push(reader);
    return reader;
  }
  async function read(reader: ResponseReader): Promise<string> {
    const chunk = await reader.read();
    expect(chunk.done).toBe(false);
    return new TextDecoder().decode(chunk.value);
  }
  async function teardown(): Promise<void> {
    for (const reader of readers) await reader.cancel().catch(() => undefined);
    for (const wait of waits) wait.reject(new Error('test teardown'));
    await settle();
    sleep.mockRestore();
    transport.stop();
  }
  return { transport, adapter, waits, sleeps, settle, open, read, teardown };
}

describe('SSE route replay', () => {
  test.each(['web-test-abc', DASHBOARD_STREAM])(
    'retains cancelled replay and drains it once through /api/stream/%s',
    async conversationId => {
      const sse = sseHarness();
      async function connect(): Promise<ResponseReader> {
        const reader = await sse.open(conversationId);
        expect(await sse.read(reader)).toContain('"type":"heartbeat"');
        if (conversationId !== DASHBOARD_STREAM) {
          expect(await sse.read(reader)).toContain('"type":"conversation_lock"');
        }
        return reader;
      }
      try {
        for (const event of ['first', 'second', 'third', 'fourth']) {
          await sse.adapter.emitSSE(conversationId, event);
        }
        const original = await connect();
        expect(await sse.read(original)).toBe('data: first\n\n');
        // Hono prefetches second; third is pending when the response is cancelled.
        await sse.settle();
        await original.cancel();
        await sse.settle();

        const reconnected = await connect();
        expect(await sse.read(reconnected)).toBe('data: third\n\n');
        expect(await sse.read(reconnected)).toBe('data: fourth\n\n');
        await sse.settle();
        const live = sse.adapter.emitSSE(conversationId, 'after replay');
        expect(await sse.read(reconnected)).toBe('data: after replay\n\n');
        await live;
        await reconnected.cancel();
        await sse.settle();

        const later = await connect();
        const next = sse.adapter.emitSSE(conversationId, 'after reconnect');
        expect(await sse.read(later)).toBe('data: after reconnect\n\n');
        await next;
      } finally {
        await sse.teardown();
      }
    }
  );
});

describe('SSE lock snapshot', () => {
  test('a stream opened mid-turn starts with the lock state of its last lock event', async () => {
    const sse = sseHarness();
    async function snapshotOnOpen(): Promise<unknown> {
      const reader = await sse.open();
      await reader.read(); // heartbeat
      const chunk = new TextDecoder().decode((await reader.read()).value);
      return JSON.parse(chunk.replace(/^data: /, '').trim());
    }
    try {
      await sse.adapter.emitLockEvent('web-test-abc', true);
      expect(await snapshotOnOpen()).toMatchObject({ type: 'conversation_lock', locked: true });
      await sse.adapter.emitLockEvent('web-test-abc', false);
      expect(await snapshotOnOpen()).toMatchObject({ type: 'conversation_lock', locked: false });
    } finally {
      await sse.teardown();
    }
  });

  test('a reply that ends while a replacement stream writes its snapshot still reaches it', async () => {
    const sse = sseHarness();
    /** Everything the stream has delivered once nothing more arrives. */
    async function drained(reader: ResponseReader): Promise<string> {
      let text = '';
      for (;;) {
        const next = await Promise.race([
          reader.read(),
          new Promise<null>(resolve => setTimeout(() => resolve(null), 50)),
        ]);
        if (next === null || next.done) return text;
        text += new TextDecoder().decode(next.value);
      }
    }
    const realWrite = SSEStreamingApi.prototype.writeSSE;
    const write = spyOn(SSEStreamingApi.prototype, 'writeSSE');
    try {
      await drained(await sse.open());
      await sse.adapter.emitLockEvent('web-test-abc', true);
      // The reply ends exactly while the reconnecting stream writes its locked snapshot,
      // so the unlock event is delivered to the stream being replaced.
      let ended = false;
      write.mockImplementation(async function (this: SSEStreamingApi, message) {
        if (!ended && typeof message.data === 'string' && message.data.includes('"locked":true')) {
          ended = true;
          await sse.adapter.emitLockEvent('web-test-abc', false);
        }
        return realWrite.call(this, message);
      });
      const replacement = await drained(await sse.open());
      expect(ended).toBe(true);
      const locks = [...replacement.matchAll(/"locked":(true|false)/g)].map(m => m[1]);
      expect(locks.at(-1)).toBe('false');
    } finally {
      write.mockRestore();
      await sse.teardown();
    }
  });
});

describe('SSE heartbeat lifecycle', () => {
  for (const conversationId of ['web-test-abc', DASHBOARD_STREAM]) {
    test.each(['abort', 'close', 'error'] as const)(
      `${conversationId} stops heartbeats and finishes after %s`,
      async disconnect => {
        const sse = sseHarness();
        const write = spyOn(SSEStreamingApi.prototype, 'writeSSE');
        const close = spyOn(SSEStreamingApi.prototype, 'close');
        // The route must drop its writer, not only close it, or the transport keeps it until the reaper runs.
        const remove = spyOn(sse.adapter, 'removeStream');
        const register = spyOn(sse.adapter, 'registerStream');
        const warn = spyOn(getLog(), 'warn').mockClear();
        const failure = new Error('cancel is part of an unexpected failure message');
        try {
          const reader = await sse.open(conversationId);
          expect(await sse.read(reader)).toContain('"type":"heartbeat"');
          // A conversation stream writes its lock snapshot before the heartbeat loop.
          const opening = conversationId === DASHBOARD_STREAM ? 1 : 2;
          if (opening === 2) expect(await sse.read(reader)).toContain('"type":"conversation_lock"');
          await sse.settle();
          expect(sse.sleeps.map(s => s.ms)).toEqual([30000]);
          sse.waits[0]!.resolve();
          expect(await sse.read(reader)).toContain('"type":"heartbeat"');
          await sse.settle();
          expect(sse.waits).toHaveLength(2);
          expect(write).toHaveBeenCalledTimes(opening + 1);
          const activeStream = sse.sleeps[0]!.stream;
          if (disconnect === 'abort') {
            await reader.cancel();
            expect(activeStream.aborted).toBe(true);
          } else if (disconnect === 'close') {
            await activeStream.close();
            expect(activeStream.closed).toBe(true);
          }
          const closesBeforeWake = close.mock.calls.length;
          if (disconnect === 'error') sse.waits[1]!.reject(failure);
          else sse.waits[1]!.resolve();
          await sse.settle();
          expect(write).toHaveBeenCalledTimes(opening + 1);
          expect(sse.waits).toHaveLength(2);
          // Hono closes the stream after the route callback returns.
          expect(close).toHaveBeenCalledTimes(closesBeforeWake + 1);
          expect(remove).toHaveBeenCalledWith(conversationId, register.mock.calls[0]![1]);
          expect(sse.transport.hasActiveStream(conversationId)).toBe(false);
          if (disconnect === 'error') {
            expect(warn).toHaveBeenCalledWith(
              expect.objectContaining({ err: failure }),
              expect.any(String)
            );
          } else {
            expect(warn).not.toHaveBeenCalled();
          }
        } finally {
          await sse.teardown();
          write.mockRestore();
          close.mockRestore();
          warn.mockRestore();
        }
      }
    );
  }
});
