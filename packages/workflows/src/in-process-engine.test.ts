// @archon-test-isolated
import { WorkflowExecutionHandoffError } from './engine-port';
/**
 * Wires the shared `IWorkflowEngine` contract-test suite
 * (`engine-contract-tests.ts`) against `InProcessWorkflowEngine`
 * (issue #3334).
 *
 * Mock setup mirrors `executor/test-utils.ts`, the scaffolding of the
 * `executor.*.test.ts` files — `InProcessWorkflowEngine` delegates straight through to the
 * real `executeWorkflow`/`hydrateResumableRun`, so the same fs/git/dag-executor
 * seams need stubbing here too. This file deliberately does NOT mock
 * `./executor` or `@archon/workflows/executor` itself.
 */
import { providerRegistry } from '@archon/providers';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { opsCwd } from './engine-contract-fixtures';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { getRunArtifactsDirForRoot, getRunScratchDir } from '@archon/paths/archon-paths';

// --- Mock logger ---
const mockLogFn = mock(() => {});
const mockLogger = {
  info: mockLogFn,
  warn: mockLogFn,
  error: mockLogFn,
  debug: mockLogFn,
  trace: mockLogFn,
  fatal: mockLogFn,
  child: mock(() => mockLogger),
  bindings: mock(() => ({ module: 'test' })),
  isLevelEnabled: mock(() => true),
  level: 'info',
};

mock.module('@archon/paths', () => ({
  createLogger: mock(() => mockLogger),
  parseOwnerRepo: mock(() => null),
  resolveRepoProjectIdentity: mock(() => null),
  resolveProjectStorageKey: mock(() => ({ kind: 'cwd', cwd: opsCwd() })),
  getProjectStoragePaths: mock(() => ({
    root: '/tmp/ws',
    artifactsRoot: '/tmp/ws/artifacts',
    logsDir: '/tmp/ws/logs',
    stateRoot: '/tmp/ws/state',
    workflowSourceRoot: '/tmp/ws/workflow-source',
  })),
  getStoragePathsForRoot: mock((root: string) => ({
    root,
    artifactsRoot: `${root}/artifacts`,
    logsDir: `${root}/logs`,
    stateRoot: `${root}/state`,
    workflowSourceRoot: `${root}/workflow-source`,
  })),
  isInsideArchonHome: mock(() => true),
  slugifyFolderName: mock((name: string) => name),
  getScopeArtifactsPath: mock(
    (root: string, wf: string, scope: string) => `${root}/scopes/${wf}/${scope}`
  ),
  captureWorkflowInvoked: mock(() => {}),
}));

mock.module('@archon/git', () => ({
  cachedDefaultBranch: mock(async () => undefined),
  lastFetchedAt: mock(async () => null),
  RemoteUnreadableError: class RemoteUnreadableError extends Error {},
  unlockWorktreeCommand: mock(() => 'git worktree unlock'),
  removeWorktreeCommand: mock(() => 'git worktree remove'),
  removeSafeDirectory: mock(async () => undefined),
  fetchBaseBranch: mock(async () => 'main'),
  fetchBranch: mock(async () => undefined),
  mergeBase: mock(async () => null),
  commitOf: mock(async () => undefined),
  isAncestor: mock(async () => false),
  getDefaultBranch: mock(async () => 'main'),
  chooseRemote: mock(async () => ({ kind: 'remote', name: 'origin' })),
  toRepoPath: mock((p: string) => p),
}));

// --- Mock dag-executor: the DAG loop itself is out of scope for this suite
// (dag-executor.test.ts / child-runs.*.test.ts own that); this suite only proves
// the InProcessWorkflowEngine -> executeWorkflow/hydrateResumableRun wiring. ---
type ExecuteDagWorkflow = typeof import('./dag-executor').executeDagWorkflow;
let executedWorkflow: Parameters<ExecuteDagWorkflow>[0]['workflow'] | undefined;
/** Stands in for the DAG body in the subscription cases, which need it to write rows. */
let dagBody: ExecuteDagWorkflow | undefined;
const mockExecuteDagWorkflow = mock<ExecuteDagWorkflow>(async input => {
  executedWorkflow = input.workflow;
  return dagBody?.(input);
});
mock.module('./dag-executor', () => ({
  executeDagWorkflow: mockExecuteDagWorkflow,
}));

mock.module('./logger', () => ({
  logNotice: mock(async () => undefined),
  logWorkflowStart: mock(async () => {}),
  logWorkflowResume: mock(async () => {}),
  logWorkflowError: mock(async () => {}),
}));

const mockEmitter = {
  registerRun: mock(() => {}),
  unregisterRun: mock(() => {}),
  emit: mock(() => {}),
};
mock.module('./event-emitter', () => ({
  getWorkflowEventEmitter: mock(() => mockEmitter),
}));

// --- Bootstrap provider registry (after path mocks), same as executor/test-utils.ts ---
import { clearRegistry } from '@archon/providers';
import { registerBuiltinProviders, registerCommunityProviders } from '@archon/providers/in-process';
clearRegistry();
registerBuiltinProviders();
registerCommunityProviders();

// --- Import after mocks ---
import { InProcessWorkflowEngine } from './in-process-engine';
import { runWorkflowEngineContractTests } from './engine-contract-tests';
import { executeWorkflow } from './executor';
import { createFileWorkflowStore } from './file-store';
import { resolveWorkflow } from './graph-plan';
import type { IWorkflowPlatform, WorkflowDeps } from './deps';
import type { WorkflowRunDelivery } from './engine-port';
import { ResumeCheckoutMissingError, executionClaim, type IWorkflowStore } from './store';
import type { WorkflowRun } from './schemas/workflow-run';
import { makeTestComposedWorkflow, makeTestWorkflow } from './test-utils';
import { ResumeRequirementUnmetError } from './utils/workflow-requirements';

runWorkflowEngineContractTests(providerRegistry, deps => new InProcessWorkflowEngine(deps), {
  executedWorkflow: () => executedWorkflow,
});

describe('InProcessWorkflowEngine', () => {
  const roots = trackTempRoots();
  beforeEach(() => {
    roots(opsCwd());
  });
  const originalArchonHome = process.env.ARCHON_HOME;
  afterEach(() => {
    dagBody = undefined;
    if (originalArchonHome === undefined) delete process.env.ARCHON_HOME;
    else process.env.ARCHON_HOME = originalArchonHome;
  });

  const platform = {
    sendMessage: async (): Promise<void> => undefined,
    getPlatformType: () => 'test' as const,
  } as unknown as IWorkflowPlatform;
  const parent = resolveWorkflow({
    name: 'parent',
    description: 'Parent',
    nodes: [
      { id: 'first', kind: 'agent', source: { kind: 'inline', prompt: 'One' } },
      { id: 'child', kind: 'workflow', workflow: 'child', depends_on: ['first'] },
    ],
  });
  const child = resolveWorkflow({
    name: 'child',
    description: 'Child',
    nodes: [{ id: 'inner', kind: 'agent', source: { kind: 'inline', prompt: 'Two' } }],
  });

  async function makeEngine(): Promise<{
    engine: InProcessWorkflowEngine;
    store: IWorkflowStore;
    deps: WorkflowDeps;
  }> {
    const store = await createFileWorkflowStore({
      root: roots(await mkdtemp(join(tmpdir(), 'archon-engine-subscribe-'))),
    });
    const deps = {
      providers: providerRegistry,
      store,
      loadConfig: async () => ({
        assistant: 'claude',
        assistants: { claude: {}, codex: {} },
        baseBranch: '',
        commands: { folder: '' },
      }),
      getAgentProvider: () => ({
        checkCredential: async () => ({ state: 'not_checked', source: 'native' }),
        run: async (): Promise<void> => undefined,
      }),
    } as unknown as WorkflowDeps;
    return { engine: new InProcessWorkflowEngine(deps), store, deps };
  }

  describe.each(['pending', 'claimed'] as const)('%s continuation submission', state => {
    it.each([
      [
        'mode',
        { mode: 'supersede' },
        'ancestor',
        'ancestor',
        'adopt',
        'conflicts with recorded continuation mode',
      ],
      [
        'ancestor',
        { mode: 'adopt' },
        'ancestor',
        'other',
        'adopt',
        'conflicts with recorded continuation ancestor',
      ],
      [
        'malformed stamp',
        { mode: 'unsupported' },
        'ancestor',
        'ancestor',
        'adopt',
        'Invalid recorded continuation metadata.',
      ],
      [
        'legacy mode',
        undefined,
        'ancestor',
        'ancestor',
        'supersede',
        'conflicts with recorded continuation mode',
      ],
      [
        'absent ancestor',
        undefined,
        undefined,
        'ancestor',
        'adopt',
        'conflicts with recorded continuation ancestor',
      ],
    ] as const)(
      'submit refuses a pending row with conflicting %s before inheritance',
      async (_label, stamp, recordedId, callerId, callerMode, message) => {
        const { engine, store } = await makeEngine();
        const pending = await store.createWorkflowRun({
          workflow_name: parent.name,
          user_message: '',
          adopted_from_run_id: recordedId,
          metadata: stamp ? { continuation: stamp } : {},
        });
        if (state === 'claimed') await store.claimPendingWorkflowRun(pending.id, '/other-worker');
        const before = await store.getWorkflowRun(pending.id);
        const read = spyOn(store, 'getWorkflowRun');
        let executed = false;
        dagBody = async () => {
          executed = true;
          return undefined;
        };
        await expect(
          engine.submit({
            platform,
            conversationId: 'conv-1',
            cwd: opsCwd(),
            workflow: parent,
            userMessage: '',
            options: {
              preCreatedRun: pending,
              adoptedFromRunId: callerId,
              continuationMode: callerMode,
            },
          })
        ).rejects.toThrow(message);
        expect(read).not.toHaveBeenCalledWith(callerId);
        expect(executed).toBe(false);
        read.mockRestore();
        const after = await store.getWorkflowRun(pending.id);
        if (state === 'claimed') expect(after).toEqual(before);
        else expect(after?.status).toBe('failed');
      }
    );
  });

  it.each(['pending', 'claimed'] as const)(
    'configuration refusal ends a %s row only while nobody claimed it',
    async state => {
      const { engine, store } = await makeEngine();
      const pending = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        metadata: { ai_configuration: { version: 2 } },
      });
      if (state === 'claimed') await store.claimPendingWorkflowRun(pending.id, '/other-worker');
      const before = await store.getWorkflowRun(pending.id);
      const execute = spyOn(store, 'claimPendingWorkflowRun');
      await expect(
        engine.submit({
          platform,
          conversationId: 'conv-1',
          cwd: opsCwd(),
          workflow: parent,
          userMessage: '',
          options: { preCreatedRun: pending },
        })
      ).rejects.toThrow('Invalid recorded run AI configuration');
      expect(execute).not.toHaveBeenCalled();
      execute.mockRestore();
      const after = await store.getWorkflowRun(pending.id);
      if (state === 'claimed') expect(after).toEqual(before);
      else expect(after?.status).toBe('failed');
    }
  );

  it.each(['initial', 'resumed', 'replaced'] as const)(
    'configuration failure only terminalizes the owned resume claim (%s)',
    async claim => {
      const { store, deps } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
        metadata: { ai_configuration: { version: 2 } },
      });
      let owned = await store.claimPendingWorkflowRun(run.id);
      if (!owned) throw new Error('expected initial claim');
      if (claim !== 'initial') {
        await store.failWorkflowRun(run.id, 'interrupted');
        owned = await store.resumeWorkflowRun(run.id);
      }
      if (claim === 'replaced') {
        await store.failWorkflowRun(run.id, 'interrupted');
        await store.resumeWorkflowRun(run.id);
      }
      const before = await store.getWorkflowRun(run.id);
      await expect(
        executeWorkflow(deps, platform, 'conv-1', opsCwd(), parent, '', undefined, {
          preCreatedRun: owned,
          priorCompletedNodes: new Map(),
        })
      ).rejects.toThrow('Invalid recorded run AI configuration');
      const after = await store.getWorkflowRun(run.id);
      if (claim === 'replaced') expect(after).toEqual(before);
      else expect(after?.status).toBe('failed');
    }
  );

  const completeNode = (store: IWorkflowStore, runId: string, step: string): Promise<void> =>
    store.persistWorkflowEvent({
      workflow_run_id: runId,
      event_type: 'node_completed',
      step_name: step,
      data: { node_output: step },
    });

  it.each(['gone', 'a file'])(
    'refuses a run whose working path is %s, before anything claims it',
    async state => {
      const { engine, store } = await makeEngine();
      const gone = join(roots(await mkdtemp(join(tmpdir(), 'archon-gone-'))), 'removed-worktree');
      if (state === 'a file') await writeFile(gone, '');
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: gone,
      });
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (!failed) throw new Error('expected failed run');
      await expect(
        engine.resume({
          platform,
          conversationId: 'conv-1',
          cwd: gone,
          userMessage: '',
          run: failed,
          legacyWorkflow: parent,
        })
      ).rejects.toBeInstanceOf(ResumeCheckoutMissingError);
      expect(await store.getWorkflowRun(run.id)).toEqual(failed);
    }
  );

  // The requirement comes from a composed block: a parent that declares none still has it.
  it.each([
    ['refuses', undefined],
    ['continues', 'token'],
  ] as const)("a resume %s by the connection of the run's user", async (does, token) => {
    const { store, deps } = await makeEngine();
    const connection = mock(async (_userId: string) => token);
    const engine = new InProcessWorkflowEngine({
      ...deps,
      isPerUserGitHubEnabled: () => true,
      getUserGithubToken: connection,
    });
    const workflow = makeTestComposedWorkflow(
      [
        makeTestWorkflow({
          name: 'gh-block',
          requires: ['github'],
          nodes: [{ id: 'work', prompt: 'work' }],
        }),
        makeTestWorkflow({ name: 'composes-gh', nodes: [{ id: 'sub', include: 'gh-block' }] }),
      ],
      'composes-gh'
    );
    const { id } = await store.createWorkflowRun({
      workflow_name: workflow.name,
      user_message: '',
      working_path: opsCwd(),
      origin: { userId: 'user-a' },
    });
    await store.claimPendingWorkflowRun(id);
    await store.failWorkflowRun(id, 'interrupted');
    const failed = await store.getWorkflowRun(id);
    if (!failed) throw new Error('expected failed run');
    const resumed = engine.resume({
      platform,
      conversationId: 'conv-1',
      cwd: opsCwd(),
      userMessage: '',
      run: failed,
      legacyWorkflow: workflow,
    });
    if (does === 'refuses') {
      await expect(resumed).rejects.toBeInstanceOf(ResumeRequirementUnmetError);
      expect(await store.getWorkflowRun(id)).toEqual(failed);
    } else {
      expect((await resumed).runId).toBe(id);
      await (await resumed).settled;
    }
    expect(connection.mock.calls[0]).toEqual(['user-a']);
  });

  // The rule the operator route reads (`removedPauseRefusal`) also guards the engine's claim,
  // so a direct resume through the port never takes a run attention offers only abandon.
  it.each([
    ['an old approval gate', 'gate'],
    ['an event wait without a pause id', 'event'],
    ['a message wait without a pause id', 'message'],
  ] as const)('refuses %s before anything claims the run', async (_, shape) => {
    const { engine, store } = await makeEngine();
    const run = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      working_path: opsCwd(),
    });
    const waitingSince = '2026-01-01T00:00:00.000Z';
    if (shape === 'gate') {
      await store.updateWorkflowRun(run.id, {
        status: 'paused',
        metadata: { approval: { nodeId: 'first', message: 'Approve?', type: 'approval' } },
      });
    } else {
      await store.updateWorkflowRun(run.id, { status: 'running' });
      await store.pauseWorkflowRunForWait(
        run.id,
        shape === 'event'
          ? {
              owner: 'node',
              nodeId: 'first',
              kind: 'event',
              event: 'ready',
              waitingSince,
              resumeAt: '2026-01-02T00:00:00.000Z',
            }
          : { owner: 'node', nodeId: 'first', kind: 'attention', waitingSince, message: 'Ok?' },
        { kind: 'started', stepName: 'first' }
      );
    }
    const paused = await store.getWorkflowRun(run.id);
    if (paused?.status !== 'paused') throw new Error('expected paused run');
    await expect(
      engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: paused,
        legacyWorkflow: parent,
      })
    ).rejects.toThrow(
      `Abandon it with runAbandon (on the CLI: \`archon workflow abandon --run ${run.id}\`).`
    );
    expect(await store.getWorkflowRun(run.id)).toEqual(paused);
  });

  it('preserves a configuration load failure with exactly one terminal write on resume', async () => {
    const { engine, store, deps } = await makeEngine();
    const run = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      working_path: opsCwd(),
    });
    await completeNode(store, run.id, 'first');
    await store.failWorkflowRun(run.id, 'interrupted');
    const failed = await store.getWorkflowRun(run.id);
    if (!failed) throw new Error('expected failed run');
    const cause = new Error('config read unavailable');
    const loadConfig = spyOn(deps, 'loadConfig').mockRejectedValue(cause);
    const fail = store.failWorkflowRun.bind(store);
    const failRun = spyOn(store, 'failWorkflowRun')
      .mockRejectedValue(new Error('second failure write refused'))
      .mockImplementationOnce(fail);
    try {
      const admission = await engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        legacyWorkflow: parent,
      });
      await expect(admission.settled).rejects.toBe(cause);
      expect(failRun).toHaveBeenCalledTimes(1);
      expect(await store.getWorkflowRun(run.id)).toMatchObject({
        status: 'failed',
        metadata: { error: cause.message },
      });
    } finally {
      loadConfig.mockRestore();
      failRun.mockRestore();
    }
  });

  it.each(['preparation', 'configuration', 'stamp'] as const)(
    'public resume failure preserves a replaced claim during %s',
    async phase => {
      const { engine, store } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
        metadata:
          phase === 'configuration'
            ? { ai_configuration: { version: 2 } }
            : phase === 'stamp'
              ? { continuation: { mode: 'unsupported' } }
              : {},
      });
      await completeNode(store, run.id, 'first');
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (!failed) throw new Error('expected failed run');
      let replacement: WorkflowRun | undefined;
      const admission = engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        legacyWorkflow: parent,
        prepareExecution: async () => {
          await store.failWorkflowRun(run.id, 'replaced');
          await store.resumeWorkflowRun(run.id);
          replacement = (await store.getWorkflowRun(run.id)) ?? undefined;
          if (phase === 'preparation') throw new Error('preparation refused');
          return { cwd: opsCwd() };
        },
      });
      if (phase === 'preparation') await expect(admission).rejects.toThrow('preparation refused');
      else {
        const accepted = await admission;
        await expect(accepted.settled).rejects.toThrow(
          phase === 'configuration'
            ? 'Invalid recorded run AI configuration'
            : 'Invalid recorded continuation metadata'
        );
      }
      if (!replacement) throw new Error('expected replacement claim');
      expect(await store.getWorkflowRun(run.id)).toEqual(replacement);
    }
  );

  it.each(['preparation', 'stamp'] as const)(
    'public resume records an owned %s failure',
    async phase => {
      const { engine, store } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
        metadata: phase === 'stamp' ? { continuation: { mode: 'unsupported' } } : {},
      });
      await completeNode(store, run.id, 'first');
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (!failed) throw new Error('expected failed run');
      const cause = new Error('preparation refused');
      const admission = engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        legacyWorkflow: parent,
        prepareExecution: async () => {
          if (phase === 'preparation') throw cause;
          return { cwd: opsCwd() };
        },
      });
      if (phase === 'preparation') await expect(admission).rejects.toBe(cause);
      else {
        const accepted = await admission;
        await expect(accepted.settled).rejects.toThrow('Invalid recorded continuation metadata');
      }
      expect(await store.getWorkflowRun(run.id)).toMatchObject({
        status: 'failed',
        metadata: {
          error:
            phase === 'preparation' ? cause.message : 'Invalid recorded continuation metadata.',
        },
      });
    }
  );

  describe.each(['stamp', 'workflow'] as const)('%s resume refusal', phase => {
    it.each(['owned', 'settled', 'replaced'] as const)(
      'preserves the refusal without a status read for a %s claim',
      async claim => {
        const { engine, store } = await makeEngine();
        const run = await store.createWorkflowRun({
          workflow_name: parent.name,
          user_message: '',
          working_path: opsCwd(),
          metadata: phase === 'stamp' ? { continuation: { mode: 'unsupported' } } : {},
        });
        await completeNode(store, run.id, 'first');
        await store.failWorkflowRun(run.id, 'interrupted');
        const failed = await store.getWorkflowRun(run.id);
        if (!failed) throw new Error('expected failed run');
        const statusRead = spyOn(store, 'getWorkflowRunStatus').mockRejectedValue(
          new Error('status read unavailable')
        );
        let before: WorkflowRun | null = null;
        try {
          const admission = await engine.resume({
            platform,
            conversationId: 'conv-1',
            cwd: opsCwd(),
            userMessage: '',
            run: failed,
            legacyWorkflow:
              phase === 'stamp'
                ? parent
                : resolveWorkflow({
                    name: parent.name,
                    description: 'Budgeted parent',
                    budget: { max_work_units: 5 },
                    nodes: [{ id: 'child', kind: 'workflow', workflow: 'child' }],
                  }),
            prepareExecution: async () => {
              if (claim === 'settled') await store.cancelWorkflowRun(run.id);
              if (claim === 'replaced') {
                await store.failWorkflowRun(run.id, 'replaced');
                await store.resumeWorkflowRun(run.id);
              }
              before = await store.getWorkflowRun(run.id);
              return { cwd: opsCwd() };
            },
          });
          const refusal =
            phase === 'stamp' ? 'Invalid recorded continuation metadata' : "node 'child'";
          await expect(admission.settled).rejects.toThrow(refusal);
          expect(statusRead).not.toHaveBeenCalled();
          const after = await store.getWorkflowRun(run.id);
          if (claim === 'owned') {
            expect(after).toMatchObject({
              status: 'failed',
              metadata: { error: expect.stringContaining(refusal) },
            });
          } else {
            expect(before).toMatchObject({
              status: claim === 'settled' ? 'cancelled' : 'running',
            });
            expect(after).toEqual(before);
          }
        } finally {
          statusRead.mockRestore();
        }
      }
    );
  });

  it.each(['owned', 'replaced'] as const)(
    'container refusal settles only the owned resume claim (%s)',
    async claim => {
      const { engine, store } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
        metadata: { isolation: 'container', isolation_env_id: 'env-x' },
      });
      await completeNode(store, run.id, 'first');
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (!failed) throw new Error('expected failed run');
      let replacement: WorkflowRun | undefined;
      const accepted = await engine.resume({
        platform: {
          ...platform,
          sendMessage: async () => {
            if (claim === 'replaced') {
              await store.failWorkflowRun(run.id, 'replaced');
              await store.resumeWorkflowRun(run.id);
              replacement = (await store.getWorkflowRun(run.id)) ?? undefined;
            }
          },
        },
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        legacyWorkflow: parent,
      });
      const result = await accepted.settled;
      expect(result).toMatchObject({ success: false, error: expect.stringContaining('CLI') });
      if (claim === 'replaced') {
        if (!replacement) throw new Error('expected replacement claim');
        expect(await store.getWorkflowRun(run.id)).toEqual(replacement);
      } else {
        if (result.success) throw new Error('expected refusal');
        expect(await store.getWorkflowRun(run.id)).toMatchObject({
          status: 'failed',
          metadata: { error: result.error },
        });
        expect((await store.resumeWorkflowRun(run.id)).status).toBe('running');
      }
    }
  );

  it.each(['failed', 'cancelled'] as const)(
    'returns the original %s resume result without another terminal write or required status read',
    async status => {
      const { engine, store } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
      });
      await completeNode(store, run.id, 'first');
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (!failed) throw new Error('expected failed run');
      const cause = new Error('DAG failed');
      const readStatus = store.getWorkflowRunStatus.bind(store);
      let statusRead: ReturnType<typeof spyOn> | undefined;
      dagBody = async () => {
        statusRead = spyOn(store, 'getWorkflowRunStatus')
          .mockRejectedValue(new Error('post-settlement status read refused'))
          .mockImplementationOnce(readStatus);
        if (status === 'cancelled') {
          await store.cancelWorkflowRun(run.id);
          return undefined;
        }
        throw cause;
      };
      const fail = store.failWorkflowRun.bind(store);
      const failRun = spyOn(store, 'failWorkflowRun')
        .mockRejectedValue(new Error('second failure write refused'))
        .mockImplementationOnce(fail);
      try {
        const admission = await engine.resume({
          platform,
          conversationId: 'conv-1',
          cwd: opsCwd(),
          userMessage: '',
          run: failed,
          legacyWorkflow: parent,
        });
        expect(await admission.settled).toEqual({
          success: false,
          workflowRunId: run.id,
          error: status === 'failed' ? cause.message : 'Workflow did not complete successfully',
        });
        expect(failRun).toHaveBeenCalledTimes(status === 'failed' ? 1 : 0);
        expect(statusRead).toHaveBeenCalledTimes(1);
        expect(await readStatus(run.id)).toBe(status);
        if (status === 'failed')
          expect(await store.getWorkflowRun(run.id)).toMatchObject({
            metadata: { error: cause.message },
          });
      } finally {
        statusRead?.mockRestore();
        failRun.mockRestore();
      }
    }
  );

  it('rejects an owned container refusal when its failure write rejects', async () => {
    const { engine, store } = await makeEngine();
    const run = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      working_path: opsCwd(),
      metadata: { isolation: 'container', isolation_env_id: 'env-x' },
    });
    await completeNode(store, run.id, 'first');
    await store.failWorkflowRun(run.id, 'interrupted');
    const failed = await store.getWorkflowRun(run.id);
    if (!failed) throw new Error('expected failed run');
    const persistError = new Error('failure write refused');
    const failRun = spyOn(store, 'failWorkflowRun').mockRejectedValue(persistError);
    try {
      const admission = await engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        legacyWorkflow: parent,
      });
      await expect(admission.settled).rejects.toMatchObject({
        name: 'TerminalStatusWriteError',
        cause: persistError,
        failure: expect.stringContaining('CLI'),
      });
      expect(failRun).toHaveBeenCalledTimes(1);
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
    } finally {
      failRun.mockRestore();
    }
  });

  it('stale container submit preserves another worker claim', async () => {
    const { engine, store } = await makeEngine();
    const pending = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      metadata: { isolation: 'container', isolation_env_id: 'env-x' },
    });
    await store.claimPendingWorkflowRun(pending.id, '/other-worker');
    const before = await store.getWorkflowRun(pending.id);
    const result = await engine.submit({
      platform,
      conversationId: 'conv-1',
      cwd: opsCwd(),
      workflow: parent,
      userMessage: '',
      options: { preCreatedRun: pending },
    });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('CLI') });
    expect(await store.getWorkflowRun(pending.id)).toEqual(before);
  });

  it('CHECK-12 INTEG-3 refuses direct submissions whether the block reads its session input or not', async () => {
    const { engine, store } = await makeEngine();
    const createRun = spyOn(store, 'createWorkflowRun');
    let executed = false;
    dagBody = async () => {
      executed = true;
      return undefined;
    };
    const used = { ...child.nodes[0]!, context: { resume: '$INPUTS.implementor' } };
    for (const nodes of [child.nodes, [used]]) {
      const workflow = resolveWorkflow({
        ...child,
        nodes: [...nodes],
        inputs: { implementor: { session: true } },
      });
      await expect(
        engine.submit({
          platform,
          conversationId: 'conv-1',
          cwd: '/tmp/ops',
          workflow,
          userMessage: '',
        })
      ).rejects.toThrow(/session input 'implementor'.*must be included/);
    }
    expect(executed).toBe(false);
    expect(createRun).not.toHaveBeenCalled();
  });

  const lifecycle = (deliveries: WorkflowRunDelivery[]): string[] =>
    deliveries
      .filter(({ event }) => event.event_type.startsWith('workflow_') || event.step_name)
      .map(({ event }) => `${event.workflow_run_id}:${event.event_type}:${event.step_name ?? ''}`);

  it.each(['read', 'post-publication', 'pre-publication'] as const)(
    'preserves ownership across a %s rejection on resume',
    async kind => {
      const { engine, store } = await makeEngine();
      const run = await store.createWorkflowRun({
        workflow_name: parent.name,
        user_message: '',
        working_path: opsCwd(),
      });
      await completeNode(store, run.id, 'first');
      await store.failWorkflowRun(run.id, 'interrupted');
      const failed = await store.getWorkflowRun(run.id);
      if (failed?.status !== 'failed') throw new Error('expected failed run');
      const cause = new Error('required operation failed');
      let read: ReturnType<typeof spyOn> | undefined;
      dagBody = async ({ workflowRun }) => {
        if (kind === 'pre-publication') throw cause;
        const context = {
          owner: 'node' as const,
          nodeId: 'review',
          kind: 'attention' as const,
          form: 'approval' as const,
          pauseId: 'published',
          waitingSince: '2026-01-01T00:00:00.000Z',
          message: 'Review?',
        };
        await store.pauseWorkflowRunForWait(workflowRun.id, context, {
          kind: 'started',
          stepName: 'review',
        });
        await store.resumeWorkflowRun(workflowRun.id);
        if (kind === 'read') {
          const get = store.getWorkflowRun.bind(store);
          read = spyOn(store, 'getWorkflowRun')
            .mockImplementation(get)
            .mockImplementationOnce(async () => {
              throw cause;
            });
        }
        if (kind === 'post-publication')
          throw new WorkflowExecutionHandoffError(workflowRun.id, cause);
        return {
          kind: 'container_pause',
          pause: { kind: 'wait', context },
        };
      };
      try {
        const admission = await engine.resume({
          platform,
          conversationId: 'conv-1',
          cwd: opsCwd(),
          userMessage: '',
          run: failed,
          legacyWorkflow: parent,
        });
        if (kind === 'pre-publication') {
          expect(await admission.settled).toMatchObject({ success: false, error: cause.message });
        } else {
          await expect(admission.settled).rejects.toMatchObject({
            name: 'WorkflowExecutionHandoffError',
            workflowRunId: run.id,
            cause,
          });
        }
        expect(await store.getWorkflowRunStatus(run.id)).toBe(
          kind === 'pre-publication' ? 'failed' : 'running'
        );
      } finally {
        read?.mockRestore();
      }
    }
  );

  it('keeps the execution error when resume cannot mark the run failed', async () => {
    const { engine, store } = await makeEngine();
    const run = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      working_path: opsCwd(),
    });
    await completeNode(store, run.id, 'first');
    await store.failWorkflowRun(run.id, 'interrupted');
    const failed = await store.getWorkflowRun(run.id);
    if (failed?.status !== 'failed') throw new Error('expected failed run');
    const persistError = new Error('SQLITE_BUSY');
    const failRun = spyOn(store, 'failWorkflowRun').mockRejectedValue(persistError);
    try {
      const admission = await engine.resume({
        platform,
        conversationId: 'conv-1',
        cwd: opsCwd(),
        userMessage: '',
        run: failed,
        // The executor refuses a run budget over a `workflow:` node before its own
        // terminal-write boundary, so only the engine's catch can record the failure.
        legacyWorkflow: resolveWorkflow({
          name: parent.name,
          description: 'Budgeted parent',
          budget: { max_work_units: 5 },
          nodes: [{ id: 'child', kind: 'workflow', workflow: 'child' }],
        }),
      });
      await expect(admission.settled).rejects.toMatchObject({
        name: 'TerminalStatusWriteError',
        cause: persistError,
        failure: expect.objectContaining({ message: expect.stringContaining("node 'child'") }),
      });
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
    } finally {
      failRun.mockRestore();
    }
  });

  it('resume settles before the host drains scratch cleanup', async () => {
    const { engine, store } = await makeEngine();
    const home = roots(await mkdtemp(join(tmpdir(), 'archon-engine-resume-scratch-')));
    process.env.ARCHON_HOME = home;
    const root = join(home, 'project');
    const run = await store.createWorkflowRun({
      workflow_name: parent.name,
      user_message: '',
      working_path: root,
    });
    await store.updateWorkflowRun(run.id, { output_root: root });
    await completeNode(store, run.id, 'first');
    await store.failWorkflowRun(run.id, 'interrupted');
    const failed = await store.getWorkflowRun(run.id);
    if (failed?.status !== 'failed') throw new Error('expected a failed run');
    const scratch = getRunScratchDir(getRunArtifactsDirForRoot(root, run.id));
    await mkdir(scratch, { recursive: true });
    dagBody = async ({ deps, workflowRun }) => {
      await completeNode(deps.store, workflowRun.id, 'child');
      await deps.store.completeWorkflowRun(workflowRun.id, { duration_ms: 1 });
      return undefined;
    };
    const cleanups: (() => Promise<void>)[] = [];

    const admission = await engine.resume({
      platform,
      conversationId: 'conv-1',
      cwd: root,
      userMessage: '',
      run: failed,
      legacyWorkflow: parent,
      options: { deferScratchCleanup: cleanup => cleanups.push(cleanup) },
    });
    const result = await admission.settled;

    expect(result).toMatchObject({ success: true, workflowRunId: run.id });
    expect(await store.getWorkflowRunStatus(run.id)).toBe('completed');
    expect(cleanups).toHaveLength(1);
    expect(existsSync(scratch)).toBe(true);
    await Promise.all(cleanups.map(cleanup => cleanup()));
    expect(existsSync(scratch)).toBe(false);
  });

  it('delivers the run and its workflow child in commit order', async () => {
    const { engine, store } = await makeEngine();
    let childRunId = '';
    dagBody = async ({ deps, workflow, workflowRun }) => {
      if (workflow.name === 'parent') {
        await completeNode(deps.store, workflowRun.id, 'first');
        const childRun = await deps.store.createWorkflowRun({
          workflow_name: 'child',
          user_message: '',
          parent_run_id: workflowRun.id,
        });
        childRunId = childRun.id;
        await executeWorkflow(deps, platform, 'conv-1', opsCwd(), child, '', undefined, {
          preCreatedRun: childRun,
        });
        await completeNode(deps.store, workflowRun.id, 'child');
      } else {
        await completeNode(deps.store, workflowRun.id, 'inner');
      }
      await deps.store.completeWorkflowRun(workflowRun.id, { duration_ms: 1 });
      return undefined;
    };
    const unrelated = await store.createWorkflowRun({ workflow_name: 'other', user_message: '' });
    const runId = '00000000-0000-4000-8000-000000000001';
    const pending = await store.createWorkflowRun({
      id: runId,
      workflow_name: 'parent',
      user_message: '',
    });
    const deliveries: WorkflowRunDelivery[] = [];
    const subscription = await engine.subscribe(runId, delivery => deliveries.push(delivery));

    const result = await engine.submit({
      platform,
      conversationId: 'conv-1',
      cwd: opsCwd(),
      workflow: parent,
      userMessage: '',
      options: { preCreatedRun: pending },
    });
    await store.persistWorkflowEvent({
      workflow_run_id: unrelated.id,
      event_type: 'workflow_started',
    });
    await subscription.close();

    expect(result).toMatchObject({ success: true, workflowRunId: runId });
    expect(lifecycle(deliveries)).toEqual([
      `${runId}:workflow_started:`,
      `${runId}:node_completed:first`,
      `${childRunId}:workflow_started:`,
      `${childRunId}:node_completed:inner`,
      `${childRunId}:workflow_completed:`,
      `${runId}:node_completed:child`,
      `${runId}:workflow_completed:`,
    ]);
    expect(deliveries.some(({ event }) => event.workflow_run_id === unrelated.id)).toBe(false);
  });

  it('a subscription opened before resume sees only the new segment', async () => {
    const { engine, store } = await makeEngine();
    const claims: (string | null)[] = [];
    const onExecutionClaimed = (claim: string | null): void => {
      claims.push(claim);
    };
    dagBody = async ({ deps, workflowRun, priorCompletedNodes }) => {
      expect(claims).toHaveLength(priorCompletedNodes?.has('first') ? 2 : 1);
      expect(claims.at(-1)).toBe(executionClaim(workflowRun.metadata));
      if (priorCompletedNodes?.has('first')) {
        await completeNode(deps.store, workflowRun.id, 'child');
        await deps.store.completeWorkflowRun(workflowRun.id, { duration_ms: 1 });
      } else {
        await completeNode(deps.store, workflowRun.id, 'first');
        await deps.store.failWorkflowRun(workflowRun.id, 'interrupted');
      }
      return undefined;
    };
    const first = await engine.submit({
      platform,
      conversationId: 'conv-1',
      cwd: opsCwd(),
      workflow: parent,
      userMessage: '',
      options: { onExecutionClaimed },
    });
    const failed = await store.getWorkflowRun(first.workflowRunId ?? '');
    if (failed?.status !== 'failed') throw new Error('expected a failed first segment');
    const deliveries: WorkflowRunDelivery[] = [];
    const subscription = await engine.subscribe(failed.id, delivery => deliveries.push(delivery));

    const admission = await engine.resume({
      platform,
      conversationId: 'conv-1',
      cwd: opsCwd(),
      userMessage: '',
      run: failed,
      legacyWorkflow: parent,
      options: { onExecutionClaimed },
    });
    await admission.settled;
    expect(claims[0]).toBeNull();
    expect(typeof claims[1]).toBe('string');
    await subscription.close();

    expect(lifecycle(deliveries)).toEqual([
      `${failed.id}:workflow_resumed:`,
      `${failed.id}:workflow_started:`,
      `${failed.id}:node_completed:child`,
      `${failed.id}:workflow_completed:`,
    ]);
  });
});
