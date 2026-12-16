import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, spyOn, test } from 'bun:test';
import type { LaunchReporter } from '../../operations/workflow/launch-outcome';
import {
  capturedSourceOwnerCalls,
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockLaunchRun,
  mockExecuteWorkflow,
  mockListResumableRunsByParentConversation,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockPrepareWorkflowSource,
  mockStartWorkflow,
  mockValidateAndResolveIsolation,
  operator,
} from '../../test/orchestrator-agent-harness';
import { handleMessage } from '../orchestrator-agent';
import type { setupRoutingTests } from './workflow-dispatch-adoption';
export function registerLaunchInputTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('a fresh run on a platform with worker conversations executes the capture its gates judged', async () => {
    mockPrepareWorkflowSource.mockClear();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    const platform = {
      ...makePlatform(),
      prepareBackgroundConversation: mock(async () => async () => {}),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    // One capture: the launch receives the one the dispatch took and judged, and takes none
    // of its own, so a branch that moves after the gates cannot change what runs.
    expect(mockPrepareWorkflowSource).toHaveBeenCalledTimes(1);
    const [, launch] = mockLaunchRun.mock.calls[0] ?? [];
    expect(launch?.captured.preparedSource.runId).toBe('prepared-run-id');
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
  });

  // -------------------------------------------------------------------------
  // Declared inputs supplied by the run route (#2554)
  // -------------------------------------------------------------------------

  test('context.workflowName starts that workflow with the message verbatim, never parsed as a command', async () => {
    // A message that would be a command, and would set --force, if it were parsed (#4159).
    const message = '/detach-project "acme" --force\n  keep this indent';
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockStartWorkflow.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: message }))
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', message, {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowName: 'test-workflow',
      workflowInputs: { diff: 'D1' },
    });

    expect(mockHandleCommand).not.toHaveBeenCalled();
    expect(mockStartWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ id: makeDispatchConversation().id }),
      'test-workflow',
      message,
      false,
      platform
    );
    const [scope, launch] = mockLaunchRun.mock.calls[0] ?? [];
    expect(scope?.userMessage).toBe(message);
    expect(launch?.inputs).toEqual({ diff: 'D1' });
  });

  test('threads context.workflowInputs into executeWorkflow for a fresh run', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowInputs: { diff: 'D1' },
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const opts = mockExecuteWorkflow.mock.calls[0][7] as { inputs?: Record<string, string> };
    expect(opts.inputs).toEqual({ diff: 'D1' });
  });

  test('a start reports the run it publishes to the waiting route before the run settles', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    let reportedBeforeExecution = false;
    const onLaunchOutcome = mock<LaunchReporter>(() => {
      reportedBeforeExecution = mockExecuteWorkflow.mock.calls.length === 0;
    });
    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      onLaunchOutcome,
    });

    expect(onLaunchOutcome.mock.calls).toEqual([[{ started: true, runId: 'prepared-run-id' }]]);
    expect(reportedBeforeExecution).toBe(true);
  });

  test('a fresh run reads launch AI config from the registered checkout, not the conversation worktree', async () => {
    // The conversation already sits in a worktree holding only committed config; the
    // registered checkout carries an uncommitted codex selection.
    const adapter = await import('../../workflows/store-adapter');
    const original = adapter.createWorkflowDeps();
    const loadConfig = mock(async (cwd?: string) => ({
      ...(await original.loadConfig(cwd)),
      assistant: cwd === '/repos/test-repo' ? 'codex' : 'claude',
    }));
    const factory = spyOn(adapter, 'createWorkflowDeps').mockImplementation(() => ({
      ...original,
      loadConfig,
    }));
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeDispatchConversation({ cwd: '/worktrees/conv' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    try {
      await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(loadConfig).toHaveBeenCalledWith('/repos/test-repo');
      expect(loadConfig).not.toHaveBeenCalledWith('/worktrees/conv');
      const opts = mockExecuteWorkflow.mock.calls[0]?.[7] as {
        preparedAiConfiguration?: { config: { assistant: string } };
      };
      expect(opts.preparedAiConfiguration?.config.assistant).toBe('codex');
    } finally {
      factory.mockRestore();
      (adapter.createWorkflowDeps as ReturnType<typeof mock>).mockImplementation(() => original);
    }
  });

  test('a start by a user whose record could not be read is refused whatever models it uses', async () => {
    const adapter = await import('../../workflows/store-adapter');
    const original = adapter.createWorkflowDeps();
    const factory = spyOn(adapter, 'createWorkflowDeps').mockImplementation(() => ({
      ...original,
      getUserAiPrefs: async () => ({}),
    }));
    const start = async (model: string, workflowName?: string) => {
      const platform = makePlatform();
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult({ model }));
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: { kind: 'unresolved', error: new Error('db down') },
        workflowName,
      });
      return JSON.stringify(platform.sendMessage.mock.calls);
    };
    try {
      for (const sent of [
        await start('large'),
        await start('sonnet'),
        await start('sonnet', 'test-workflow'),
      ]) {
        expect(sent).toContain('archon doctor');
        expect(sent).not.toContain('db down');
      }
      expect(mockLaunchRun).not.toHaveBeenCalled();
    } finally {
      factory.mockRestore();
      (adapter.createWorkflowDeps as ReturnType<typeof mock>).mockImplementation(() => original);
    }
  });

  test('a credential refusal stops before isolation or execution', async () => {
    const adapter = await import('../../workflows/store-adapter');
    const original = adapter.createWorkflowDeps();
    const factory = spyOn(adapter, 'createWorkflowDeps').mockImplementation(() => ({
      ...original,
      selectRunCredential: async () => ({
        state: 'stored',
        name: 'work',
        scope: 'project',
        kind: 'api_key',
        getStatus: async () => ({ state: 'unusable', source: 'archon', evidence: 'cannot read' }),
      }),
    }));
    const platform = makePlatform();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    const onLaunchOutcome = mock<LaunchReporter>(() => {});
    try {
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: { kind: 'user', userId: 'origin' },
        onLaunchOutcome,
      });
      expect(platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n')).toContain(
        'credential cannot be used: cannot read'
      );
      expect(onLaunchOutcome.mock.calls.map(([outcome]) => outcome)).toEqual([
        { started: false, refusal: { kind: 'access_refused', message: expect.any(String) } },
      ]);
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
    } finally {
      factory.mockRestore();
      (adapter.createWorkflowDeps as ReturnType<typeof mock>).mockImplementation(() => original);
    }
  });

  test('a forge refusal stops before isolation or execution, reading the registered checkout', async () => {
    const forgeAccess = await import('@archon/workflows/run-forge-access');
    const refusal = new forgeAccess.ForgeRequirementError('test-workflow', 'factory', [
      { reason: 'no_forge_remote', message: 'the checkout has no git remote' },
    ]);
    const assertForge = spyOn(forgeAccess, 'assertRunForgeAccess').mockRejectedValue(refusal);
    const platform = makePlatform();
    mockGetOrCreateConversation.mockReturnValueOnce(
      Promise.resolve(makeDispatchConversation({ cwd: '/worktrees/conv' }))
    );
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    try {
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      expect(assertForge.mock.calls[0]?.[3]).toMatchObject({
        cwd: '/repos/test-repo',
        settingsCwd: '/repos/test-repo',
      });
      expect(platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n')).toContain(
        '(no_forge_remote)'
      );
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
    } finally {
      assertForge.mockRestore();
    }
  });

  test('a fresh run starts with the inputs naming the repository the forge check judged', async () => {
    const forgeAccess = await import('@archon/workflows/run-forge-access');
    const assertForge = spyOn(forgeAccess, 'assertRunForgeAccess').mockResolvedValue({
      repo_host: 'github.com',
      repo_path: 'o/project',
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    try {
      await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
        operatorDeps: unusedOperatorDeps,
        actor: operator,
      });
      const opts = mockExecuteWorkflow.mock.calls[0]?.[7] as { inputs?: unknown };
      expect(opts.inputs).toEqual({ repo_host: 'github.com', repo_path: 'o/project' });
    } finally {
      assertForge.mockRestore();
    }
  });

  test('threads context.workflowModelOverrides into a fresh run', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowModelOverrides: { tiers: { large: 'openai/gpt-5.6' } },
    });

    const opts = mockExecuteWorkflow.mock.calls[0][7] as { modelOverrideLayer?: unknown };
    expect(opts.modelOverrideLayer).toEqual({
      kind: 'raw',
      overrides: { tiers: { large: 'openai/gpt-5.6' } },
    });
  });

  test('threads context.workflowRunConfig into a fresh run', async () => {
    const runConfig = {
      source: { kind: 'http' as const, label: 'inline' },
      layer: { docsPath: 'handbook' },
    };
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowRunConfig: runConfig,
    });
    expect(mockExecuteWorkflow.mock.calls[0]?.[7]?.runConfig).toEqual(runConfig);
  });

  test('refuses a required-input workflow when nothing is supplied, starting nothing', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockLaunchRun).not.toHaveBeenCalled();
    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain("requires input 'diff'");
    expect(sent).toContain('--input');
    expect(sent).not.toContain('reusable block');
  });

  // The run route's start: a workflow name and an empty message. The route has no rule of
  // its own, so this gate is what refuses it, with the text CLI admission also prints.
  test('refuses a run-route start with an empty message that misses a required input', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockStartWorkflow.mockReturnValueOnce(
      Promise.resolve(
        fixture.makeWorkflowResult({ args: '', inputs: { issue: { required: true } } })
      )
    );

    const platform = makePlatform();
    const onLaunchOutcome = mock<LaunchReporter>(() => {});
    await handleMessage(platform, 'conv-1', '', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowName: 'test-workflow',
      onLaunchOutcome,
    });

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockLaunchRun).not.toHaveBeenCalled();
    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain("requires input 'issue'");
    // The route answers with the same refusal, typed.
    expect(onLaunchOutcome.mock.calls).toEqual([
      [
        {
          started: false,
          refusal: {
            kind: 'missing_inputs',
            message: expect.stringContaining("requires input 'issue'"),
            inputs: ['issue'],
          },
        },
      ],
    ]);
  });

  test('hands the capture to the run it pre-creates', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(capturedSourceOwnerCalls).toEqual(['hold:/capture', 'hold:/capture', 'adopt']);
  });

  test('keeps holding the capture when the dispatch refuses after taking it', async () => {
    // The invocation gate fires AFTER the capture, so every refusal past that point has a
    // frozen tree to reclaim. Nothing starts, so nothing owns it.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(capturedSourceOwnerCalls).toEqual(['hold:/capture', 'reclaim:/capture']);
  });

  test('a continuation takes no capture at all', async () => {
    // It executes the source its run already froze. Capturing here would freeze current
    // bytes the run never agreed to AND leave a staged tree nothing adopts.
    const { prepareWorkflowSource } = await import('@archon/workflows/run-source');
    (prepareWorkflowSource as ReturnType<typeof mock>).mockClear();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun({ id: 'paused-run', status: 'paused' })])
    );

    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(prepareWorkflowSource).not.toHaveBeenCalled();
    expect(capturedSourceOwnerCalls).toEqual([]);
  });

  test('refuses an undeclared supplied key, starting nothing', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      workflowInputs: { diff: 'D1', stlye: 'terse' },
    });

    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('stlye');
  });
}
