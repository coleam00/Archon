import { beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { makeTestResolvedWorkflow, makeTestWorkflowWithSource } from '@archon/workflows/test-utils';
import type { WorkflowRun } from '@archon/workflows/schemas/workflow-run';
import { WORKFLOW_SOURCE_METADATA_KEY } from '@archon/workflows/schemas/workflow-run';
import { toBranchName } from '@archon/git';
import {
  CAPTURED_SOURCE_ROOTS,
  makeCodebase,
  makeDispatchConversation,
  makeForegroundPlatform,
  makeIsolationEnvironment,
  makePlatform,
  makeResumableRun,
  mockAdoptedEnvironment,
  mockAdoptionMetadata,
  mockCancelResumableRunsForConversation,
  mockCancelWorkflowRun,
  mockCloseRunLiveOwner,
  mockDiscoverWorkflowsWithConfig,
  mockDispatchBackgroundWorkflow,
  mockExecuteWorkflow,
  mockFailPreparedRun,
  mockListResumableRunsByParentConversation,
  mockGetCodebase,
  mockGetCurrentBranchStrict,
  mockGetOrCreateConversation,
  mockGetWorkflowRunDb,
  mockHandleCommand,
  mockHydrateResumableRun,
  mockLogger,
  mockPrepareWorkflowSource,
  mockResolveWorkflowAdoption,
  mockResolveWorkflowSourceRoot,
  mockUpdateWorkflowRun,
  mockStartRunLiveOwner,
  mockUpdateConversation,
  mockValidateAndResolveIsolation,
  operator,
  resetDispatchMocks,
} from '../../test/orchestrator-agent-harness';
import * as resumePrompt from '../dispatch/resume-prompt';
import { handleMessage } from '../orchestrator-agent';

export function setupRoutingTests() {
  function makeWorkflowResult(
    options: {
      force?: boolean;
      resumeRun?: WorkflowRun;
      args?: string;
      /** Declared `inputs:` on the resolved workflow (#2554). */
      inputs?: Record<string, { required?: boolean; default?: string }>;
      worktreeEnabled?: boolean;
    } = {}
  ) {
    return {
      success: true,
      message: 'ok',
      workflow: options.resumeRun
        ? { kind: 'resume' as const, run: options.resumeRun }
        : {
            kind: 'start' as const,
            definition: makeTestResolvedWorkflow({
              name: 'test-workflow',
              ...(options.inputs ? { inputs: options.inputs } : {}),
              ...(options.worktreeEnabled === undefined
                ? {}
                : { worktree: { enabled: options.worktreeEnabled } }),
            }),
            args: options.args ?? 'test message',
            force: options.force,
          },
    };
  }

  beforeEach(() => {
    resetDispatchMocks();
    for (const id of [
      '11111111-1111-4111-8111-111111111111',
      '22222222-2222-4222-8222-222222222222',
    ])
      makeResumableRun({ id, status: 'completed' });
  });

  /** Drive a refused resume (a lost race by default) with an optional supplied-input map. */
  async function dispatchLosingResumeRace(
    platform: ReturnType<typeof makePlatform>,
    workflowInputs?: Record<string, string>,
    refusal?: Error
  ): Promise<void> {
    // `mock.module` MERGES, so `WorkflowNotResumableError` is the real class here.
    const { WorkflowNotResumableError } = await import('../../db/workflows');
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'raced-run-1',
          working_path: '/repos/test-repo/worktrees/paused',
          status: 'paused',
        }),
      ])
    );
    mockHydrateResumableRun.mockReturnValueOnce(
      Promise.reject(refusal ?? new WorkflowNotResumableError('raced-run-1', 'running'))
    );
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      ...(workflowInputs ? { workflowInputs } : {}),
    });
  }
  return {
    makeWorkflowResult,
    dispatchLosingResumeRace,
  };
}

export function registerAdoptionTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('a terminal status write failure during worktree preparation is not retried', async () => {
    const { IsolationBlockedError } = await import('@archon/isolation');
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockValidateAndResolveIsolation.mockRejectedValueOnce(
      new IsolationBlockedError('setup failed', 'creation_failed')
    );
    mockFailPreparedRun.mockRejectedValueOnce(new Error('database write unavailable'));
    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });
    expect(mockFailPreparedRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
  });

  test('calls executeWorkflow (not dispatchBackground) on a foreground-default adapter', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(
      Promise.resolve(makeCodebase({ default_branch: 'develop' }))
    );
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('prepared-run-id');
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    const opts = callArgs[callArgs.length - 1] as {
      baseBranch?: string;
    };
    expect(callArgs[6]).toMatchObject({
      conversationId: 'conv-1-db',
      parentConversationId: 'conv-1-db',
    });
    // The codebase's stored default branch rides along as the $BASE_BRANCH fallback.
    expect(opts.baseBranch).toBe('develop');
  });

  // Adoption lane on the FOREGROUND dispatch (#2747 review): the background path
  // inherits the adopted estate; the foreground path must honor it too.
  test('adopt with reuse-worktree lane runs the foreground dispatch in the adopted worktree', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'reuse-worktree',
          environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
    expect(mockAdoptionMetadata).toHaveBeenCalledWith(
      'env-1',
      {
        adopted: true,
        worktree_registration_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
        ),
      },
      expect.objectContaining({ id: 'env-1' })
    );
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    expect(callArgs[3]).toBe('/wt/adopted');
    const opts = callArgs[callArgs.length - 1] as {
      adoptedFromRunId?: string;
      continuationMode?: string;
    };
    expect(opts.adoptedFromRunId).toBe('11111111-1111-4111-8111-111111111111');
    expect(opts.continuationMode).toBe('adopt');
    expect(mockUpdateConversation).toHaveBeenCalledWith('conv-1-db', {
      cwd: '/wt/adopted',
      isolation_env_id: 'env-1',
    });
  });

  test.each([
    [
      'worktree',
      {
        kind: 'reuse-worktree' as const,
        environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
      },
      '/wt/adopted',
    ],
    [
      'branch',
      {
        kind: 'checkout-branch' as const,
        taskBranch: { kind: 'existing' as const, branch: toBranchName('feature/adopted') },
      },
      '/adopted/snapshot',
    ],
  ])(
    "foreground adoption checks the forge against the adopted %s's pack settings",
    async (_estate, lane, settingsCwd) => {
      const forgeAccess = await import('@archon/workflows/run-forge-access');
      const assertForge = spyOn(forgeAccess, 'assertRunForgeAccess').mockResolvedValue(undefined);
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      mockResolveWorkflowAdoption.mockResolvedValueOnce({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane,
      });
      try {
        await handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
          actor: operator,
          workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
        });
        expect(assertForge.mock.calls[0]?.[3]).toMatchObject({
          cwd: '/repos/test-repo',
          settingsCwd,
        });
      } finally {
        assertForge.mockRestore();
      }
    }
  );

  test('background adoption leaves recording to dispatch', async () => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    const lane = {
      kind: 'reuse-worktree' as const,
      environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
    };
    mockResolveWorkflowAdoption.mockResolvedValueOnce({
      adoptedRun: makeResumableRun({
        id: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
      }),
      lane,
    });
    mockAdoptionMetadata.mockClear();
    mockLogger.warn.mockClear();
    let recordedByDispatcher = false;
    mockDispatchBackgroundWorkflow.mockImplementationOnce(async ctx => {
      expect(mockAdoptionMetadata).not.toHaveBeenCalled();
      const { adoptRegisteredWorktree } = await import('../../operations/workflow-adoption');
      if (ctx.adoptionLane?.kind !== 'reuse-worktree') throw new Error('Missing reuse lane');
      await adoptRegisteredWorktree(
        { getById: mockAdoptedEnvironment, updateMetadata: mockAdoptionMetadata },
        ctx.adoptionLane,
        '/test/cwd'
      );
      recordedByDispatcher = true;
    });
    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });
    expect(mockDispatchBackgroundWorkflow).toHaveBeenCalledTimes(1);
    expect(recordedByDispatcher).toBe(true);
    expect(mockAdoptionMetadata).toHaveBeenCalledTimes(1);
    expect(
      mockLogger.warn.mock.calls.filter(([, event]) => event === 'worktree_adopted')
    ).toHaveLength(1);
  });

  test.each([
    ['missing', null, 'Isolation environment env-1 not found', undefined],
    [
      'mismatched',
      makeIsolationEnvironment({ working_path: '/wt/from-branch' }),
      'does not match',
      undefined,
    ],
    [
      'replaced',
      makeIsolationEnvironment({
        working_path: '/wt/adopted',
        metadata: { worktree_registration_id: 'replacement' },
      }),
      'changed during adoption',
      undefined,
    ],
    [
      'switched',
      makeIsolationEnvironment({ working_path: '/wt/adopted' }),
      'expected branch',
      'other',
    ],
    [
      'detached',
      makeIsolationEnvironment({ working_path: '/wt/adopted' }),
      'expected branch',
      null,
    ],
  ] as const)(
    'foreground adoption refuses a %s environment before capture',
    async (_reason, environment, message, branch) => {
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      mockResolveWorkflowAdoption.mockResolvedValueOnce({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'reuse-worktree',
          environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
        },
      });
      if (branch !== undefined) mockGetCurrentBranchStrict.mockResolvedValueOnce(branch);
      mockAdoptedEnvironment.mockResolvedValueOnce(environment);
      mockPrepareWorkflowSource.mockClear();
      mockAdoptionMetadata.mockClear();
      mockLogger.warn.mockClear();
      const platform = makeForegroundPlatform();
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
      });
      expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', expect.stringContaining(message));
      expect(mockPrepareWorkflowSource).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(mockAdoptionMetadata).not.toHaveBeenCalled();
      expect(
        mockLogger.warn.mock.calls.filter(([, event]) => event === 'worktree_adopted')
      ).toHaveLength(0);
    }
  );

  test('adopt with checkout-branch lane materializes the exact adopted branch', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(mockValidateAndResolveIsolation).toHaveBeenCalled();
    const isoArgs = mockValidateAndResolveIsolation.mock.calls[0] as unknown[];
    const hints = isoArgs[4] as {
      workflowType?: string;
      taskBranch?: { kind: string; branch?: string };
    };
    expect(hints.workflowType).toBe('task');
    expect(hints.taskBranch).toEqual({ kind: 'existing', branch: 'feature/adopted' });
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    const opts = callArgs[callArgs.length - 1] as { adoptedFromRunId?: string };
    expect(opts.adoptedFromRunId).toBe('11111111-1111-4111-8111-111111111111');
  });

  // R7: the resolver short-circuits on `existingEnvId` before hints are read, so a
  // checkout-branch adoption must neutralize the conversation's stale env and key
  // its reuse lookup with a unique per-dispatch workflow id.
  test('adopt checkout-branch ignores a stale isolation env and keys a unique worktree', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeDispatchConversation({ isolation_env_id: 'env-stale' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(mockValidateAndResolveIsolation).toHaveBeenCalled();
    const isoArgs = mockValidateAndResolveIsolation.mock.calls[0] as unknown[];
    const convArg = isoArgs[0] as { isolation_env_id?: string | null };
    expect(convArg.isolation_env_id).toBeNull();
    const hints = isoArgs[4] as {
      workflowId?: string;
      taskBranch?: { kind: string; branch?: string };
    };
    expect(hints.taskBranch).toEqual({ kind: 'existing', branch: 'feature/adopted' });
    expect(typeof hints.workflowId).toBe('string');
    expect(hints.workflowId!.length).toBeGreaterThan(0);
  });

  // R8: a reuse-worktree adoption executes inside the inherited worktree, so the
  // frozen source must come from there — not from the parent checkout.
  test('adopt with reuse-worktree captures workflow source from the inherited worktree', async () => {
    mockResolveWorkflowSourceRoot.mockResolvedValue('/canonical/repo');
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'reuse-worktree',
          environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(mockPrepareWorkflowSource).toHaveBeenCalled();
    const lastCaptureCall = mockPrepareWorkflowSource.mock.calls.at(-1) as unknown[];
    const captureArg = lastCaptureCall[1] as {
      sourceRoot?: string;
    };
    expect(captureArg.sourceRoot).toBe('/wt/adopted');
    expect(mockResolveWorkflowSourceRoot).not.toHaveBeenCalledWith('/wt/adopted');
  });

  // R10: a checkout-branch adoption runs in a worktree on the adopted branch,
  // so its frozen source must come from that worktree — not from the parent checkout.
  test('adopt with checkout-branch captures workflow source from the created worktree', async () => {
    mockResolveWorkflowSourceRoot.mockResolvedValue('/canonical/repo');
    mockValidateAndResolveIsolation.mockImplementationOnce(() =>
      Promise.resolve({
        cwd: '/wt/from-branch',
        status: 'new',
        env: makeIsolationEnvironment(),
      })
    );
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(mockPrepareWorkflowSource).toHaveBeenCalled();
    const lastCaptureCall = mockPrepareWorkflowSource.mock.calls.at(-1) as unknown[];
    const captureArg = lastCaptureCall[1] as {
      sourceRoot?: string;
    };
    expect(captureArg.sourceRoot).toBe('/adopted/snapshot');
    expect(mockResolveWorkflowSourceRoot).not.toHaveBeenCalledWith('/wt/from-branch');
  });

  // The run row exists before the worktree, so its recorded source must be rewritten
  // with the created worktree as origin; the executor keeps a recorded source as-is.
  test('adopt with checkout-branch records the created worktree as the run source origin', async () => {
    const adapter = await import('../../workflows/store-adapter');
    const original = adapter.createWorkflowDeps();
    const updates: Array<Record<string, unknown>> = [];
    const factory = spyOn(adapter, 'createWorkflowDeps').mockImplementation(() => ({
      ...original,
      store: {
        ...original.store,
        updateWorkflowRun: async (_id: string, data: { metadata?: Record<string, unknown> }) => {
          if (data.metadata) updates.push(data.metadata);
        },
      },
    }));
    mockValidateAndResolveIsolation.mockImplementationOnce(() =>
      Promise.resolve({ cwd: '/wt/from-branch', status: 'new', env: makeIsolationEnvironment() })
    );
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      })
    );
    try {
      await handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
      });
      const recorded = updates
        .map(metadata => metadata[WORKFLOW_SOURCE_METADATA_KEY] as { origin?: string } | undefined)
        .filter(record => record !== undefined);
      expect(recorded.at(-1)?.origin).toBe('/wt/from-branch');
    } finally {
      factory.mockRestore();
      (adapter.createWorkflowDeps as ReturnType<typeof mock>).mockImplementation(() => original);
    }
  });

  // F1: the deferred capture swaps the executed graph for the branch's vintage, so the
  // invocation gates must be judged against THAT definition — a required input declared
  // only on the branch must refuse the run instead of slipping through on the parent's
  // vintage.
  test('adopt with checkout-branch enforces an input declared only on the branch', async () => {
    mockPrepareWorkflowSource.mockImplementationOnce(() =>
      Promise.resolve({
        runId: 'prepared-run-id',
        origin: '/wt/from-branch',
        manifest: {
          version: 1,
          engine_version: 'test',
          origin: '/wt/from-branch',
          captured_at: '2026-08-21T00:00:00.000Z',
          digest: 'branch-digest',
          file_count: 1,
          byte_count: 1,
          scopes: ['project'],
          source_config: {
            load_default_workflows: true,
            load_default_commands: true,
          },
        },
        anchor: {
          root: '/capture-branch',
          digest: 'branch-digest',
          config: {
            load_default_workflows: true,
            load_default_commands: true,
          },
        },
        roots: {
          project: '/capture-branch/project',
          globalWorkflows: '/capture-branch/global/workflows',
          globalCommands: '/capture-branch/global/commands',
          globalScripts: '/capture-branch/global/scripts',
          bundledWorkflows: '/capture-branch/bundled/workflows',
          bundledCommands: '/capture-branch/bundled/commands/defaults',
          installed: { kind: 'captured', captureRoot: '/capture-branch' },
          kind: 'captured',
          anchor: {
            root: '/capture-branch',
            digest: 'branch-digest',
            config: {
              load_default_workflows: true,
              load_default_commands: true,
            },
          },
        },
      })
    );
    // Discovery off the branch capture resolves a definition that requires an input
    // the caller did not supply — a contract the parent checkout's YAML never had.
    mockDiscoverWorkflowsWithConfig.mockImplementationOnce(() =>
      Promise.resolve({
        workflows: [
          makeTestWorkflowWithSource({
            name: 'test-workflow',
            inputs: { diff: { required: true } },
          }),
        ],
        errors: [],
      })
    );
    mockValidateAndResolveIsolation.mockImplementationOnce(() =>
      Promise.resolve({
        cwd: '/wt/from-branch',
        status: 'new',
        env: makeIsolationEnvironment(),
      })
    );
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockResolveWorkflowAdoption.mockImplementationOnce(() =>
      Promise.resolve({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      })
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', expect.stringContaining('diff'));
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  // The adopted branch carries its own definition. Its worktree setting, not the registered
  // checkout's, decides whether the adoption runs: the two disagree in both directions here.
  test.each([
    { checkout: true, branch: false, refused: true },
    { checkout: false, branch: true, refused: false },
  ])(
    'adopt judges worktrees on the branch definition: checkout $checkout, branch $branch',
    async ({ checkout, branch, refused }) => {
      // A capture with project files, so dispatch re-reads the definition from it.
      mockPrepareWorkflowSource.mockResolvedValueOnce({
        runId: 'prepared-run-id',
        origin: '/adopted/snapshot',
        manifest: {
          version: 1,
          engine_version: 'test',
          origin: '/adopted/snapshot',
          captured_at: '2026-08-21T00:00:00.000Z',
          digest: 'test-digest',
          file_count: 1,
          byte_count: 1,
          scopes: ['project'],
          source_config: CAPTURED_SOURCE_ROOTS.anchor.config,
        },
        anchor: CAPTURED_SOURCE_ROOTS.anchor,
        roots: CAPTURED_SOURCE_ROOTS,
      });
      mockDiscoverWorkflowsWithConfig.mockResolvedValueOnce({
        workflows: [
          makeTestWorkflowWithSource({ name: 'test-workflow', worktree: { enabled: branch } }),
        ],
        errors: [],
      });
      mockValidateAndResolveIsolation.mockResolvedValueOnce({
        cwd: '/wt/from-branch',
        status: 'new',
        env: makeIsolationEnvironment(),
      });
      mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
      mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
      mockHandleCommand.mockReturnValueOnce(
        Promise.resolve(fixture.makeWorkflowResult({ worktreeEnabled: checkout }))
      );
      mockResolveWorkflowAdoption.mockResolvedValueOnce({
        adoptedRun: makeResumableRun({
          id: '11111111-1111-4111-8111-111111111111',
          status: 'completed',
        }),
        lane: {
          kind: 'checkout-branch',
          taskBranch: { kind: 'existing', branch: toBranchName('feature/adopted') },
        },
      });

      const platform = makeForegroundPlatform();
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
      });

      const refusal = expect.stringContaining('disables worktrees');
      if (refused) {
        expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', refusal);
        expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
        expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      } else {
        expect(platform.sendMessage).not.toHaveBeenCalledWith('conv-1', refusal);
        expect(mockExecuteWorkflow).toHaveBeenCalled();
      }
    }
  );

  // An adopting start never touches the conversation's other runs: it is refused before any of
  // them is resumed (#6678), and several of them are not listed as a choice the start replaced.
  test.each([
    { label: 'a paused run', runs: [{ id: 'unrelated-paused', status: 'paused' as const }] },
    {
      label: 'several resumable runs',
      runs: [
        { id: 'unrelated-paused', status: 'paused' as const },
        { id: 'unrelated-failed', status: 'failed' as const },
      ],
    },
  ])('adopt is refused in a conversation holding $label', async ({ runs }) => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'test message' }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve(runs.map(run => makeResumableRun(run)))
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    // handleMessage funnels dispatch refusals into its user-facing error notice.
    const sent = platform.sendMessage.mock.calls.map(call => String(call[1])).join('\n');
    expect(sent).toContain("Cannot adopt run '11111111-1111-4111-8111-111111111111'");
    for (const run of runs) expect(sent).toContain(run.id);
    // The open runs are not offered as a choice the declaration was traded for.
    expect(sent).not.toContain('Name the one to continue');
    // No unrelated run is looked up to resume, claimed or executed.
    for (const run of runs) expect(mockGetWorkflowRunDb).not.toHaveBeenCalledWith(run.id);
    expect(mockResolveWorkflowAdoption).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
  });

  // A declared adopt or supersede is a fresh start (#6691): beside one failed run of the
  // workflow, which a plain start would offer as a resume / abandon / force choice, it starts
  // the declared run. That includes declaring the failed run itself.
  const COMPLETED_RUN_ID = '11111111-1111-4111-8111-111111111111';
  const FAILED_RUN_ID = '22222222-2222-4222-8222-222222222222';
  // Whether the dispatch built the resume / abandon / force offer, whatever its wording.
  const offersResume = async (dispatch: () => Promise<void>): Promise<boolean> => {
    const offer = spyOn(resumePrompt, 'buildFailedRunResumePrompt');
    try {
      await dispatch();
      return offer.mock.calls.length > 0;
    } finally {
      offer.mockRestore();
    }
  };
  // The run beside the declared start keeps its row: nothing cancels, fails or updates it.
  const expectRunUntouched = (id: string): void => {
    expect(mockCancelWorkflowRun).not.toHaveBeenCalled();
    expect(mockCancelResumableRunsForConversation).not.toHaveBeenCalled();
    expect(mockFailPreparedRun.mock.calls.filter(([runId]) => runId === id)).toHaveLength(0);
    expect(mockUpdateWorkflowRun.mock.calls.filter(([runId]) => runId === id)).toHaveLength(0);
  };
  test.each([
    { label: 'adopt of another run', mode: 'adopt' as const, target: COMPLETED_RUN_ID },
    { label: 'adopt of that failed run', mode: 'adopt' as const, target: FAILED_RUN_ID },
    { label: 'supersede of that failed run', mode: 'supersede' as const, target: FAILED_RUN_ID },
  ])(
    'a declared $label beside one failed run starts it in the foreground',
    async ({ mode, target }) => {
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      const failed = makeResumableRun({ id: FAILED_RUN_ID, status: 'failed' });
      mockListResumableRunsByParentConversation.mockResolvedValueOnce([failed]);
      const declared =
        target === failed.id ? failed : makeResumableRun({ id: target, status: 'completed' });
      if (mode === 'adopt')
        mockResolveWorkflowAdoption.mockResolvedValueOnce({
          adoptedRun: declared,
          lane: {
            kind: 'reuse-worktree',
            environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
          },
        });

      const offered = await offersResume(() =>
        handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
          actor: operator,
          ...(mode === 'adopt'
            ? { workflowAdoptRunId: target }
            : { workflowSupersedesRunId: target }),
        })
      );

      expect(offered).toBe(false);
      // The failed run is neither resumed, claimed nor changed: the start is a fresh run.
      expectRunUntouched(failed.id);
      expect(mockHydrateResumableRun).not.toHaveBeenCalled();
      expect(mockStartRunLiveOwner).not.toHaveBeenCalledWith(failed.id);
      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
      const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
      const opts = callArgs[callArgs.length - 1] as {
        adoptedFromRunId?: string;
        continuationMode?: string;
      };
      expect(opts.adoptedFromRunId).toBe(target);
      expect(opts.continuationMode).toBe(mode);
      if (mode === 'adopt') expect(callArgs[3]).toBe('/wt/adopted');
    }
  );

  // An operator pause ends only on an explicit resume, so a plain start offers that run rather
  // than continuing it. A declared start beside it is a fresh run too: no menu, no resume.
  test('a declared adopt beside one operator-paused run starts it in the foreground', async () => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    const paused = makeResumableRun({
      id: 'operator-paused',
      status: 'paused',
      metadata: {
        pause_cause: 'operator',
        operator_pause: {
          requested: { by: null, via: 'cli', at: '2026-10-05T12:00:00.000Z' },
          pausedAt: '2026-10-05T12:01:00.000Z',
        },
      },
    });
    mockListResumableRunsByParentConversation.mockResolvedValueOnce([paused]);
    mockResolveWorkflowAdoption.mockResolvedValueOnce({
      adoptedRun: makeResumableRun({ id: COMPLETED_RUN_ID, status: 'completed' }),
      lane: {
        kind: 'reuse-worktree',
        environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
      },
    });

    const offered = await offersResume(() =>
      handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: COMPLETED_RUN_ID,
      })
    );

    expect(offered).toBe(false);
    expectRunUntouched(paused.id);
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockStartRunLiveOwner).not.toHaveBeenCalledWith(paused.id);
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    const opts = callArgs[callArgs.length - 1] as {
      adoptedFromRunId?: string;
      continuationMode?: string;
    };
    expect(callArgs[3]).toBe('/wt/adopted');
    expect(opts.adoptedFromRunId).toBe(COMPLETED_RUN_ID);
    expect(opts.continuationMode).toBe('adopt');
  });

  // The run route's path: it is the only surface that forwards a declaration, and its web
  // adapter dispatches in the background. The start goes out with its declaration rather than
  // being answered with the menu.
  test.each(['adopt', 'supersede'] as const)(
    'a declared %s of the one failed run is dispatched in the background',
    async mode => {
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      const failed = makeResumableRun({ id: FAILED_RUN_ID, status: 'failed' });
      mockListResumableRunsByParentConversation.mockResolvedValueOnce([failed]);
      if (mode === 'adopt')
        mockResolveWorkflowAdoption.mockResolvedValueOnce({
          adoptedRun: failed,
          lane: {
            kind: 'reuse-worktree',
            environment: makeIsolationEnvironment({ working_path: '/wt/adopted' }),
          },
        });

      const offered = await offersResume(() =>
        handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
          actor: operator,
          ...(mode === 'adopt'
            ? { workflowAdoptRunId: failed.id }
            : { workflowSupersedesRunId: failed.id }),
        })
      );

      expect(offered).toBe(false);
      expectRunUntouched(failed.id);
      expect(mockDispatchBackgroundWorkflow).toHaveBeenCalledTimes(1);
      const [ctx] = mockDispatchBackgroundWorkflow.mock.calls[0] ?? [];
      expect(ctx?.declaredContinuation?.run.id).toBe(failed.id);
      expect(ctx?.declaredContinuation?.stamp.mode).toBe(mode);
    }
  );

  // The paused run holds the adopted worktree, so the adoption resolver would answer with its
  // holder ("let it finish"). The shared conflict answers first, and the resolver never runs.
  test('adopt beside a paused run holding the target worktree gets the shared refusal', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({ id: 'holder-paused', status: 'paused', working_path: '/wt/adopted' }),
      ])
    );
    const resolveAdoption = mockResolveWorkflowAdoption.getMockImplementation();
    if (!resolveAdoption) throw new Error('Missing adoption implementation');
    mockResolveWorkflowAdoption.mockClear();
    mockResolveWorkflowAdoption.mockRejectedValue(
      new Error(
        "Cannot adopt run '11111111-1111-4111-8111-111111111111': its worktree at '/wt/adopted' " +
          "is held by live run 'holder-paused' (paused). Let it finish first."
      )
    );
    try {
      const platform = makeForegroundPlatform();
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
      });

      const sent = platform.sendMessage.mock.calls.map(call => String(call[1])).join('\n');
      expect(sent).toContain(
        "Cannot adopt run '11111111-1111-4111-8111-111111111111': this conversation already continues run 'holder-paused'"
      );
      expect(sent).not.toContain('Let it finish');
      expect(mockResolveWorkflowAdoption).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    } finally {
      mockResolveWorkflowAdoption.mockImplementation(resolveAdoption);
    }
  });
}
