/** Fakes for the `@archon/core/db/*` modules the workflow commands read and write. */
import { noRunCounts } from '@archon/workflows/schemas/workflow-run-listing';
import { PROVIDER_EVENT_ROW_TYPES } from '@archon/workflows/store';
import { mock } from 'bun:test';

/**
 * No command test opens a live SQLite handle (#2240): a store call the harness does not
 * fake reaches this connection and throws, instead of querying a database under a home
 * the test removes.
 */
function unfakedDatabase(): never {
  throw new Error('workflow command harness: a store call reached the real database; fake it');
}
const connection = await import('@archon/core/db/connection');
mock.module('@archon/core/db/connection', () => ({
  ...connection,
  getDatabase: unfakedDatabase,
  getDialect: unfakedDatabase,
  pool: { query: unfakedDatabase, connect: unfakedDatabase },
}));

mock.module('@archon/core/db/users', () => ({
  findOrCreateUserByPlatformIdentity: mock(() => Promise.resolve({ id: 'user-cli-1' })),
  findUserByPlatformIdentity: mock(() => Promise.resolve({ id: 'user-cli-1' })),
}));

mock.module('@archon/core/db/conversations', () => ({
  bindConversationCheckout: mock(async () => true),
  selectConversationProject: mock(() => Promise.resolve()),
  getOrCreateConversation: mock(() =>
    Promise.resolve({ id: 'conv-123', platform_type: 'cli', platform_conversation_id: 'cli-123' })
  ),
  getConversationById: mock(() =>
    Promise.resolve({
      id: 'conv-123',
      platform_type: 'cli',
      platform_conversation_id: 'cli-123',
    })
  ),
  updateConversation: mock(() => Promise.resolve()),
}));

mock.module('@archon/core/db/codebases', () => ({
  findCodebaseByDefaultCwd: mock(() => Promise.resolve(null)),
  listCodebaseClaims: mock(() => Promise.resolve([])),
  findCodebaseByPathPrefix: mock(() => Promise.resolve(null)),
  getCodebase: mock(() => Promise.resolve(null)),
}));

mock.module('@archon/core/db/isolation-environments', () => ({
  withCheckoutRemoval: mock(),
  createIsolationStore: mock(() => ({ readCheckoutHolder: async () => null })),
  updateMetadata: mock(async () => undefined),
  getById: mock((): Promise<null> => Promise.resolve(null)),
  findActiveByWorkflow: mock(() => Promise.resolve(null)),
  create: mock(() => Promise.resolve({ id: 'iso-123' })),
  listActive: mock(() => Promise.resolve([])),
  findLatestByCodebaseAndWorkingPath: mock(() => Promise.resolve(null)),
  // Reached only by the resume path. mock.module() merges over the real module,
  // so omitting this would leave the real implementation to hit the connection trap.
  listByCodebase: mock(() => Promise.resolve([])),
}));

mock.module('@archon/core/db/messages', () => ({
  addMessage: mock(() => Promise.resolve()),
}));

/** A created run row, pending, as the store returns it. */
const mockCreateWorkflowRun = mock(
  (data: {
    workflow_name: string;
    id?: string;
    origin?: import('@archon/workflows/schemas/workflow-run').WorkflowRunOrigin;
  }) =>
    Promise.resolve({
      origin: data.origin ?? null,
      id: data.id ?? 'run-detached-created',
      workflow_name: data.workflow_name,
      conversation_id: data.origin?.conversationId ?? null,
      status: 'pending',
      working_path: null,
      started_at: new Date(),
      metadata: {},
    })
);

export const mockLookupWorkflowRun = mock<
  typeof import('@archon/core/db/workflows').getWorkflowRun
>(async () => null);
export const mockCancelWorkflowRunCommand = mock<
  typeof import('@archon/core/db/workflows').cancelWorkflowRun
>(async () => ({ cancelled: true }));

mock.module('@archon/core/db/workflows', () => ({
  pauseWorkflowRunForOperator: mock(async () => ({ paused: false })),
  requestRunStop: mock(async () => undefined),
  listResumableRunsForConversation: mock(async () => []),
  requestOperatorPause: mock(async () => undefined),
  updateWorkflowRunMetadataIfRunning: mock(async () => true),
  updateWorkflowRunMetadataIfPending: mock(async () => true),
  claimUnownedStartForRedispatch: mock(async () => true),
  recordPendingRunConversation: mock(async () => true),
  getRunIdsByIsolationEnvId: mock(async (): Promise<string[]> => []),
  getWorkflowRunsByIds: mock(async () => []),
  insertWorkflowRun: async (): Promise<never> => {
    throw new Error('Unexpected admission run insert');
  },
  createWorkflowRun: mockCreateWorkflowRun,
  getActiveWorkflowRun: mock(() => Promise.resolve(null)),
  getWorkflowRunStatus: mock(() => Promise.resolve(null)),
  failWorkflowRun: mock(() => Promise.resolve({ failed: true })),
  cancelWorkflowRun: mockCancelWorkflowRunCommand,
  findChildRuns: mock(() => Promise.resolve([])),
  getRunAncestry: mock(() => Promise.resolve([])),
  resumeWorkflowRun: mock(() => Promise.resolve(null)),
  getWorkflowRun: mockLookupWorkflowRun,
  getWorkflowRunForAttention: mockLookupWorkflowRun,
  findAdoptingRuns: mock(() => Promise.resolve([])),
  findWorkflowRunsByIdPrefix: mock(() => Promise.resolve([])),
  updateWorkflowRun: mock(() => Promise.resolve()),
  listWorkflowRuns: mock(() => Promise.resolve([])),
  listDashboardRuns: mock(async () => ({ runs: [], total: 0, counts: noRunCounts() })),
  deleteOldWorkflowRuns: mock(() => Promise.resolve({ runs: [] })),
}));

// The engine reads the live checkout paths before a claim or resume (`resolveCheckoutPath`).
const isolationEnvUsers = await import('@archon/core/db/isolation-env-users');
mock.module('@archon/core/db/isolation-env-users', () => ({
  ...isolationEnvUsers,
  listCheckoutPaths: mock(async () => []),
}));

mock.module('@archon/core/db/workflow-events', () => ({
  readEventRowsIn: mock(async () => []),
  listRunNodeActivity: mock(async () => new Map()),
  listLatestEventTimes: mock(async () => new Map()),
  listLatestAgentMessages: mock(async () => new Map()),
  insertWorkflowEvent: mock(() => Promise.resolve()),
  listWorkflowEvents: mock(() => Promise.resolve([])),
  listEventsForRuns: mock(() => Promise.resolve(new Map())),
  listUsageHistories: mock(() => Promise.resolve(new Map())),
  createWorkflowEvent: mock(() => Promise.resolve()),
  PROVIDER_EVENT_ROW_TYPES,
}));

// The node-session DB layer, mocked so nothing a workflow command loads opens a database.
// Safe from mock.module pollution: every suite using the harness is its own isolated
// `bun test` invocation.
mock.module('@archon/core/db/workflow-node-sessions', () => ({
  deleteWorkflowNodeSessions: mock(() => Promise.resolve({ deleted: 0 })),
  listWorkflowNodeSessions: mock(() => Promise.resolve([])),
  upsertWorkflowNodeSession: mock(() => Promise.resolve()),
}));
