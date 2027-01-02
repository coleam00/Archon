// @archon-test-isolated
import { expect, mock, test } from 'bun:test';
import type {
  IWorkflowEngine,
  WorkflowResumeInput,
  WorkflowResumeOptions,
} from '@archon/workflows/engine-port';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { WorkflowNotResumableError } from '@archon/workflows/store';
import type { IIsolationProvider, IIsolationStore } from '@archon/isolation';
import { toBranchName } from '@archon/git';
import { HeadlessPlatform } from './headless-platform';

const run: WorkflowRun = {
  origin: { conversationId: 'conv' },
  id: 'run',
  workflow_name: 'deliver',
  conversation_id: 'conv',
  parent_conversation_id: null,
  codebase_id: 'cb',
  status: 'paused',
  outcome: null,
  completed_outcome: null,
  user_message: 'deliver',
  metadata: {},
  active_phase_started_at: null,
  started_at: new Date(),
  completed_at: null,
  last_activity_at: null,
  working_path: import.meta.dir,
  user_id: null,
  parent_run_id: null,
  adopted_from_run_id: null,
  output_root: null,
  checkout_baseline: null,
  files_retired_at: null,
  item_id: null,
};
const providerCreate = mock<IIsolationProvider['create']>(async () => ({
  id: '/child',
  provider: 'worktree',
  workingPath: '/child',
  branchName: toBranchName('child'),
  status: 'active',
  createdAt: new Date(),
  metadata: {
    provenance: 'created',
    adopted: false,
    creationId: '58e2e55c-b565-4cca-8786-4bc9b86d6fa8',
    branchCreated: true,
  },
}));
const isolation = await import('@archon/isolation');
mock.module('@archon/isolation', () => ({
  ...isolation,
  configureIsolation: mock(() => undefined),
  getIsolationProvider: () => ({ create: providerCreate }),
}));
const realRunLiveOwner = { ...(await import('../services/run-live-owner')) };
mock.module('../services/run-live-owner', () => ({
  ...realRunLiveOwner,
  startRunLiveOwner: async () => ({ close: async () => {} }),
  RunLiveOwnerAlreadyOwnedError: class extends Error {},
}));
mock.module('./resolve-run-workflow', () => ({
  resolveRunWorkflow: async () => ({ ok: true, workflow: { name: 'deliver', nodes: [] } }),
}));
const realResumeAi = { ...(await import('./resume-ai')) };
mock.module('./resume-ai', () => ({ ...realResumeAi, assertResumeAiReady: async () => {} }));
const { resumeWorkflowContinuation } = await import('./continuation-host');

const isolationCreate = mock<IIsolationStore['create']>(async input => ({
  ...input,
  id: 'child-env',
  provider: input.provider ?? 'worktree',
  status: 'active',
  created_at: new Date(),
  created_by_platform: input.created_by_platform ?? null,
  created_by_user_id: input.created_by_user_id ?? null,
  metadata: input.metadata ?? {},
}));
const isolationStore = {
  create: isolationCreate,
  listActive: async () => [],
} satisfies Parameters<typeof import('./registered-worktree').createRegisteredWorktree>[0];

/** Resume `run` through the host and resolve one child, returning the engine's resume input. */
async function resumeAndResolveChild(
  storedBranch: string | null,
  resumedRun: WorkflowRun,
  actorUserId?: string,
  executionOptions?: Pick<WorkflowResumeOptions, 'deferScratchCleanup'>
): Promise<WorkflowResumeInput | undefined> {
  let captured: WorkflowResumeInput | undefined;
  const engine: IWorkflowEngine = {
    async submit() {
      throw new Error('not invoked');
    },
    async resume(input) {
      captured = input;
      throw new WorkflowNotResumableError(input.run.id, 'running');
    },
    async subscribe() {
      throw new Error('not invoked');
    },
    async watchAttention() {
      throw new Error('not invoked');
    },
  };
  await resumeWorkflowContinuation(
    {
      engine,
      deps: {
        store: {
          getWorkflowRun: async () => resumedRun,
          readCheckoutRefusal: async () => undefined,
        },
      },
      records: {
        codebases: {
          getCodebase: async () => ({
            id: 'cb',
            name: 'project',
            kind: 'repo',
            default_cwd: '/repo',
            default_branch: storedBranch,
          }),
        },
        isolation: { ...isolationStore, listByCodebase: async () => [] },
      },
    } as unknown as import('./host-store').WorkflowHost,
    resumedRun.id,
    async () => ({
      kind: 'ready',
      platform: new HeadlessPlatform(),
      conversationId: 'conv',
    }),
    undefined,
    actorUserId,
    executionOptions
  );
  const resolver = captured?.options?.resolveChildIsolation;
  if (!resolver) throw new Error('Child resolver missing');
  await resolver.resolve({
    setupEnvironment: {},
    parentRun: resumedRun,
    nodeId: 'child',
    codebaseId: 'cb',
  });
  return captured;
}

for (const choice of [null, '', ' release ']) {
  test(`continuation forwards ${String(choice)} to resume and child isolation`, async () => {
    const captured = await resumeAndResolveChild(choice, run);
    expect(captured?.options?.baseBranch).toBe(choice?.trim() || undefined);
    expect(providerCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseBranch: choice?.trim() || undefined }),
      expect.any(Function)
    );
  });
}

for (const [label, actorUserId, expectedUser] of [
  ['the resuming actor', 'actor-1', 'actor-1'],
  ['the run owner when no actor resumes', undefined, 'owner-1'],
] as const) {
  test(`child worktree is attributed to ${label}`, async () => {
    await resumeAndResolveChild(null, { ...run, user_id: 'owner-1' }, actorUserId);
    expect(isolationCreate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        created_by_user_id: expectedUser,
        created_by_platform: new HeadlessPlatform().getPlatformType(),
      })
    );
  });
}

test('continuation forwards host-owned scratch cleanup to the engine', async () => {
  const deferScratchCleanup = mock((_cleanup: () => Promise<void>) => {});
  const captured = await resumeAndResolveChild(null, run, undefined, { deferScratchCleanup });
  expect(captured?.options?.deferScratchCleanup).toBe(deferScratchCleanup);
});
