/** Fake implementations of core's database modules; the harness registers them as module mocks. */
import { mock } from 'bun:test';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import type * as ConversationDb from '../db/conversations';
import type * as CodebaseDb from '../db/codebases';
import type * as SessionDb from '../db/sessions';
import type * as WorkflowDb from '../db/workflows';
import type * as WorkflowEventDb from '../db/workflow-events';
import type * as MessageDb from '../db/messages';
import type { StoredCredential } from '../db/named-credentials';
import type { CredentialSelection } from '../credentials/selection';
import type { ResolvedCredential } from '../credentials/delivery';
import {
  makeConversation,
  makeIsolationEnvironment,
  makeMessage,
  type AgentIsolationEnvironment,
} from './orchestrator-agent-fixtures';

export const mockGetOrCreateConversation = mock<typeof ConversationDb.getOrCreateConversation>(() =>
  Promise.resolve({
    id: 'conv-1-db',
    platform_type: 'web',
    platform_conversation_id: 'conv-1',
    codebase_id: null,
    cwd: null,
    isolation_env_id: null,
    ai_assistant_type: 'claude',
    title: null,
    hidden: false,
    deleted_at: null,
    last_activity_at: null,
    user_id: null,
    created_at: new Date(),
    updated_at: new Date(),
  })
);
export const mockGetCodebase = mock<typeof CodebaseDb.getCodebase>(() => Promise.resolve(null));
export const mockGetCodebaseEnvVars = mock(() => Promise.resolve({}));
export const mockUpdateConversation = mock<typeof ConversationDb.updateConversation>(() =>
  Promise.resolve()
);
// The fixture conversation holds no checkout, so its binding for any project is none.
export const mockGetConversationCheckoutFor = mock<
  typeof ConversationDb.getConversationCheckoutFor
>(async id => makeConversation({ id }));
export const mockBindConversationCheckout = mock<typeof ConversationDb.bindConversationCheckout>(
  () => Promise.resolve(true)
);
export const mockSelectConversationProject = mock<typeof ConversationDb.selectConversationProject>(
  () => Promise.resolve()
);
export const mockDetachConversationProject =
  mock<typeof ConversationDb.detachConversationProject>();
export const mockGetConversationByPlatformId = mock<
  typeof ConversationDb.getConversationByPlatformId
>(() => Promise.resolve(null));

export const mockListCodebases = mock<typeof CodebaseDb.listCodebases>(() => Promise.resolve([]));
export const mockCreateCodebase = mock<typeof CodebaseDb.createCodebase>(() =>
  Promise.resolve({
    id: 'new-codebase-id',
    name: 'test-project',
    repository_url: null,
    default_cwd: '/repos/test-project',
    default_branch: null,
    ai_assistant_type: 'claude',
    kind: 'repo',
    commands: {},
    created_at: new Date(),
    updated_at: new Date(),
  })
);
export const mockRepairCodebaseRegistration = mock<typeof CodebaseDb.repairCodebaseRegistration>(
  () => Promise.resolve()
);
export const mockUpdateCodebase = mock<typeof CodebaseDb.updateCodebase>(() => Promise.resolve());
export const mockDeleteCodebase = mock<typeof CodebaseDb.deleteCodebase>(() => Promise.resolve());
export class MockCodebaseNotFoundError extends Error {
  constructor(public codebaseId: string) {
    super(`Codebase ${codebaseId} not found`);
    this.name = 'CodebaseNotFoundError';
  }
}

export const mockGetActiveSession = mock<typeof SessionDb.getActiveSession>(() =>
  Promise.resolve(null)
);
export const mockDeactivateSession = mock<typeof SessionDb.deactivateSession>(() =>
  Promise.resolve()
);
export const mockUpdateSession = mock<typeof SessionDb.updateSession>(() => Promise.resolve());
export const mockTransitionSession = mock<typeof SessionDb.transitionSession>(() =>
  Promise.resolve({
    id: 'session-1',
    conversation_id: 'conv-1-db',
    codebase_id: null,
    ai_assistant_type: 'claude',
    assistant_session_id: null,
    active: true,
    metadata: {},
    started_at: new Date(),
    ended_at: null,
    parent_session_id: null,
    transition_reason: null,
    ended_reason: null,
  })
);
export class MockSessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session not found: ${sessionId}`);
    this.name = 'SessionNotFoundError';
  }
}

export const mockRegisterFolder = mock(async (path: string, name?: string) => ({
  codebaseId: 'folder-id',
  name: name ?? 'platform',
  defaultCwd: path,
  alreadyExisted: false,
}));
export const mockRegisterRepository = mock(
  async (path: string, options: { name?: string } = {}) => ({
    codebaseId: 'repo-id',
    name: options.name ?? 'repo',
    defaultCwd: path,
    alreadyExisted: false,
  })
);

export const mockGetPausedWorkflowRun = mock<typeof WorkflowDb.getPausedWorkflowRun>(() =>
  Promise.resolve(null)
);
export const mockListResumableRunsByParentConversation = mock<
  typeof WorkflowDb.listResumableRunsByParentConversation
>(() => Promise.resolve([]));
export const mockUpdateWorkflowRun = mock<typeof WorkflowDb.updateWorkflowRun>(() =>
  Promise.resolve()
);
// The run-cancelling writers, so a test can prove a dispatch leaves a run's row alone.
export const mockCancelWorkflowRun = mock<typeof WorkflowDb.cancelWorkflowRun>(() =>
  Promise.resolve({ cancelled: true })
);
export const mockCancelResumableRunsForConversation = mock<
  typeof WorkflowDb.cancelResumableRunsForConversation
>(() => Promise.resolve([]));
// The run lookups operations make before acting.
export const mockGetWorkflowRunDb = mock<typeof WorkflowDb.getWorkflowRun>(() =>
  Promise.resolve(null)
);
// The project-scoped run-id prefix lookup (`resolveProjectRun`).
export const mockFindWorkflowRunsByIdPrefix = mock<typeof WorkflowDb.findWorkflowRunsByIdPrefix>(
  () => Promise.resolve([])
);
export const mockListDashboardRuns = mock<typeof WorkflowDb.listDashboardRuns>(() =>
  Promise.resolve({
    runs: [],
    total: 0,
    counts: { all: 0, running: 0, completed: 0, failed: 0, cancelled: 0, pending: 0, paused: 0 },
  })
);
export class MockWorkflowNotResumableError extends Error {
  constructor(
    readonly runId: string,
    readonly currentStatus: WorkflowRun['status']
  ) {
    super(`Workflow run is not resumable (id: ${runId}, status: ${currentStatus}).`);
    this.name = 'WorkflowNotResumableError';
  }
}

export const mockCreateWorkflowEvent = mock<typeof WorkflowEventDb.createWorkflowEvent>(() =>
  Promise.resolve()
);

export const mockAddMessage = mock<typeof MessageDb.addMessage>((conversationId, role, content) =>
  Promise.resolve(makeMessage({ conversation_id: conversationId, role, content }))
);
export const mockGetRecentWorkflowResultMessages = mock<
  typeof MessageDb.getRecentWorkflowResultMessages
>(() => Promise.resolve([]));
export const mockAdoptionMetadata = mock<
  typeof import('../db/isolation-environments').updateMetadata
>(async () => {});
export const mockResumedEnvironment = mock(
  async (): Promise<ReturnType<typeof makeIsolationEnvironment> | null> => null
);
export const mockAdoptedEnvironment = mock(
  async (): Promise<AgentIsolationEnvironment | null> =>
    makeIsolationEnvironment({ working_path: '/wt/adopted' })
);

// The credentials a turn's selection names, one per vendor: a usable credential, or the
// status a broken one reports. A vendor without one selects `native`.
type ChosenFixture =
  | { provider: string; cred: ResolvedCredential }
  | { provider: string; status: Exclude<StoredCredential, { state: 'usable' }> };
export const mockChosenCredentials = mock<() => Promise<ChosenFixture[]>>(async () => []);

/** The project key a codebase selects with: derived from its id, so a test can see which. */
export const mockProjectKeyOfCodebase = mock(async (codebaseId: string | null | undefined) =>
  codebaseId ? `project-of-${codebaseId}` : null
);

/** Names the fixture's credential `work` for its vendor (the vendor is its id), else native. */
export const mockSelectCredential = mock(
  async (vendor: string, projectKey: string | null): Promise<CredentialSelection> => {
    const row = (await mockChosenCredentials()).find(r => r.provider === vendor);
    if (!row) return { state: 'native', vendor };
    return {
      state: 'named',
      vendor,
      name: 'work',
      scope: projectKey === null ? 'install' : 'project',
      id: vendor,
      kind: 'cred' in row ? row.cred.kind : 'api_key',
    };
  }
);

/** Reads the fixture's credential by id (its vendor), as the store reads a row. */
export const mockReadCredential = mock(async (id: string): Promise<StoredCredential> => {
  const row = (await mockChosenCredentials()).find(r => r.provider === id);
  if (!row) return { state: 'not_connected', source: 'archon' };
  return 'cred' in row ? { state: 'usable', source: 'archon', credential: row.cred } : row.status;
});

// Per-user AI prefs (Phase 3). Default: empty — config-only behavior.
export const mockRequireUserAiPrefs = mock(
  async (_userId: string) => ({}) as Record<string, unknown>
);

/** The conversations module as the harness registers it. */
export const conversationsModuleMock = {
  getOrCreateConversation: mockGetOrCreateConversation,
  getConversationByPlatformId: mockGetConversationByPlatformId,
  getConversationCheckoutFor: mockGetConversationCheckoutFor,
  selectConversationProject: mockSelectConversationProject,
  detachConversationProject: mockDetachConversationProject,
  updateConversation: mockUpdateConversation,
  bindConversationCheckout: mockBindConversationCheckout,
  touchConversation: mock(() => Promise.resolve()),
};
