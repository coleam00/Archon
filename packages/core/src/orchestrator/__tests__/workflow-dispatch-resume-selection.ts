import { resolve } from 'node:path';
import { expect, mock, spyOn, test } from 'bun:test';
import {
  DEFAULT_PROVIDER_CAPS,
  makeCodebase,
  makeDispatchConversation,
  makeForegroundPlatform,
  makeIsolationEnvironment,
  makePlatform,
  makeResumableRun,
  mockAdoptionMetadata,
  mockCreateWorkflowRun,
  mockDispatchBackgroundWorkflow,
  mockExecuteWorkflow,
  mockListResumableRunsByParentConversation,
  mockFindWorkflowRunsByIdPrefix,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockGetWorkflowRunDb,
  mockHandleCommand,
  mockHydrateResumableRun,
  mockListCodebases,
  mockPrepareWorkflowSource,
  mockResolveWorkflowAdoption,
  mockResumedEnvironment,
  mockSendQuery,
  mockStartRunLiveOwner,
  mockValidateAndResolveIsolation,
  operator,
} from '../../test/orchestrator-agent-harness';
import { handleMessage } from '../orchestrator-agent';
import type { setupRoutingTests } from './workflow-dispatch-adoption';
export function registerResumeSelectionTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('adopt and supersede together refuse before dispatch', async () => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    const resolveAdoption = mockResolveWorkflowAdoption.getMockImplementation();
    if (!resolveAdoption) throw new Error('Missing adoption implementation');
    mockResolveWorkflowAdoption.mockResolvedValue({
      adoptedRun: makeResumableRun({ id: 'adopted-run', status: 'completed' }),
      lane: { kind: 'in-place' },
    });
    mockPrepareWorkflowSource.mockClear();
    const platform = makeForegroundPlatform();
    try {
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowAdoptRunId: 'adopted-run',
        workflowSupersedesRunId: '22222222-2222-4222-8222-222222222222',
      });
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining('adoptRunId and supersedesRunId are mutually exclusive')
      );
      expect(mockResolveWorkflowAdoption).not.toHaveBeenCalled();
      expect(mockHydrateResumableRun).not.toHaveBeenCalled();
      expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
      expect(mockPrepareWorkflowSource).not.toHaveBeenCalled();
      expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    } finally {
      mockResolveWorkflowAdoption.mockImplementation(resolveAdoption);
    }
  });

  test.each([
    { label: 'implicit continuation of a paused run', explicit: false },
    { label: 'explicit resume of a failed run', explicit: true },
  ])('supersede is refused before $label', async ({ explicit }) => {
    const run = explicit
      ? makeResumableRun({ status: 'failed' })
      : makeResumableRun({ id: 'unrelated-paused', status: 'paused' });
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(
      fixture.makeWorkflowResult(explicit ? { resumeRun: run } : {})
    );
    if (!explicit) mockListResumableRunsByParentConversation.mockResolvedValueOnce([run]);
    mockPrepareWorkflowSource.mockClear();
    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowSupersedesRunId: '22222222-2222-4222-8222-222222222222',
    });
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining(
        `Cannot supersede run '22222222-2222-4222-8222-222222222222': this conversation already continues run '${run.id}' (${run.status}). Resume or abandon that run first`
      )
    );
    // The implicit candidate is never looked up for resume (#6678).
    if (!explicit) expect(mockGetWorkflowRunDb).not.toHaveBeenCalledWith(run.id);
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockPrepareWorkflowSource).not.toHaveBeenCalled();
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
  });

  test('direct supersede resolves a project prefix before recording and executing', async () => {
    const codebase = makeCodebase();
    const ancestor = makeResumableRun({
      id: '22222222-2222-4222-8222-222222222222',
      codebase_id: codebase.id,
      status: 'completed',
    });
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(codebase);
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockFindWorkflowRunsByIdPrefix.mockResolvedValueOnce([ancestor]);

    await handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowSupersedesRunId: '22222222',
    });

    expect(mockFindWorkflowRunsByIdPrefix).toHaveBeenCalledWith('22222222', codebase.id);
    expect(mockCreateWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowRun.mock.calls[0][0]).toMatchObject({
      adopted_from_run_id: ancestor.id,
      metadata: { continuation: { mode: 'supersede' } },
    });
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0][7]).toMatchObject({
      adoptedFromRunId: ancestor.id,
      continuationMode: 'supersede',
    });
  });

  test.each([false, true])('fresh supersede records provenance (force=%s)', async force => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult({ force }));
    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowSupersedesRunId: '22222222-2222-4222-8222-222222222222',
    });
    expect(mockCreateWorkflowRun).toHaveBeenCalledTimes(1);
    expect(mockCreateWorkflowRun.mock.calls[0][0]).toMatchObject({
      adopted_from_run_id: '22222222-2222-4222-8222-222222222222',
      metadata: { continuation: { mode: 'supersede' } },
    });
    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0][7]).toMatchObject({
      adoptedFromRunId: '22222222-2222-4222-8222-222222222222',
      continuationMode: 'supersede',
    });
  });

  test.each([false, true])(
    'a target resumed after admission refuses before execution (background=%s)',
    async background => {
      makeResumableRun({ id: '22222222-2222-4222-8222-222222222222', status: 'running' });
      mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
      mockGetCodebase.mockResolvedValueOnce(makeCodebase());
      mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
      mockPrepareWorkflowSource.mockClear();
      const platform = background ? makePlatform() : makeForegroundPlatform();
      await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
        actor: operator,
        workflowSupersedesRunId: '22222222-2222-4222-8222-222222222222',
      });
      expect(platform.sendMessage).toHaveBeenCalledWith(
        'conv-1',
        expect.stringContaining(
          "Cannot supersede run '22222222-2222-4222-8222-222222222222': it is still running."
        )
      );
      expect(mockPrepareWorkflowSource).not.toHaveBeenCalled();
      expect(mockCreateWorkflowRun).not.toHaveBeenCalled();
      expect(mockExecuteWorkflow).not.toHaveBeenCalled();
      expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    }
  );

  test('fresh background supersede forwards provenance to dispatch', async () => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    await handleMessage(makePlatform(), 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowSupersedesRunId: '22222222-2222-4222-8222-222222222222',
    });
    expect(mockDispatchBackgroundWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        declaredContinuation: {
          run: expect.objectContaining({ id: '22222222-2222-4222-8222-222222222222' }),
          stamp: { mode: 'supersede' },
        },
      }),
      expect.objectContaining({ workflow: expect.objectContaining({ name: 'test-workflow' }) }),
      expect.anything()
    );
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('a fresh-worktree adoption is refused when the workflow opts out of worktrees', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    const noWorktreeResult = fixture.makeWorkflowResult({ worktreeEnabled: false });
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(noWorktreeResult));
    mockResolveWorkflowAdoption.mockResolvedValueOnce({
      adoptedRun: makeResumableRun({
        id: '11111111-1111-4111-8111-111111111111',
        status: 'completed',
      }),
      lane: { kind: 'fresh-worktree' },
    });

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      actor: operator,
      workflowAdoptRunId: '11111111-1111-4111-8111-111111111111',
    });

    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('disables worktrees')
    );
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('failed_resume_user_prompted: failed runs are not auto-resumed', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun()])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Found a prior failed run of **test-workflow**')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow resume resumable-run-1')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow abandon resumable-run-1')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow run test-workflow --force "test message"')
    );
  });

  test('failed_resume_user_prompted: stale running orphan gates with status-accurate copy', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    // listResumableRunsByParentConversation also surfaces stale 'running' orphans,
    // not just 'failed' runs — the prompt must not mislabel them as "failed".
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun({ status: 'running' })])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    // Gate still fires (no silent auto-resume) ...
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow resume resumable-run-1')
    );
    // ... but the copy reflects the real status, not "failed".
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Found a prior interrupted run of **test-workflow**')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Discard the interrupted run')
    );
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('leave the interrupted run as-is')
    );
    expect(platform.sendMessage).not.toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('failed run')
    );
  });

  test('failed_resume_user_prompted: prompt includes normalized truncated prior prompt preview', async () => {
    const priorMessage = `line one\n${'x'.repeat(220)}`;
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'resumable-run-preview',
          user_message: priorMessage,
        }),
      ])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    const prompt = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.at(-1)?.[1] as
      | string
      | undefined;
    expect(prompt).toContain(`> line one ${'x'.repeat(151)}…`);
    expect(prompt).not.toContain('\nline one\n');
  });

  test('failed_resume_user_prompted: escapes backslash, double quote, and backtick in suggested commands', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ args: 'fix \\ path "quoted" `tick`' }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'resumable-run-escape',
        }),
      ])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    const prompt = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.at(-1)?.[1] as
      | string
      | undefined;
    expect(prompt).toContain('/workflow run test-workflow "fix \\\\ path \\"quoted\\" \\`tick\\`"');
    expect(prompt).toContain(
      '/workflow run test-workflow --force "fix \\\\ path \\"quoted\\" \\`tick\\`"'
    );
  });

  test('--force flag: skips resume detection and dispatches a fresh run', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ force: true }))
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow --force', {
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    expect(callArgs[3]).toBe('/test/cwd');
  });

  test('resume request hydrates the requested run without latest-run lookup', async () => {
    mockAdoptionMetadata.mockClear();
    mockResumedEnvironment.mockResolvedValueOnce(makeIsolationEnvironment());
    const requestedRun = makeResumableRun({
      id: 'old-run',
      user_message: 'requested prompt',
      working_path: '/repos/test-repo/worktrees/old',
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ resumeRun: requestedRun }))
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow resume old-run', { actor: operator });

    expect(mockAdoptionMetadata.mock.calls).toEqual([
      [
        'env-1',
        {
          adopted: true,
          worktree_registration_id: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
          ),
        },
        expect.objectContaining({ id: 'env-1' }),
      ],
    ]);
    expect(mockListResumableRunsByParentConversation).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: 'old-run' }),
      undefined,
      // The engine records the path in canonical form (`resolveCheckoutPath`).
      expect.objectContaining({
        mutatesCheckout: true,
        workingPath: resolve('/repos/test-repo/worktrees/old'),
      })
    );
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    expect(callArgs[3]).toBe('/repos/test-repo/worktrees/old');
    expect(platform.sendMessage).not.toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('Found a prior failed run')
    );
  });

  test('resume request for a run whose checkout another run holds names that run and starts nothing', async () => {
    const { ResumeCheckoutHeldError } = await import('@archon/workflows/store');
    const failed = makeResumableRun({ id: 'failed-run', status: 'failed' });
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult({ resumeRun: failed }));
    mockHydrateResumableRun.mockRejectedValueOnce(
      new ResumeCheckoutHeldError(failed.id, 'failed', 'holder-run')
    );
    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow resume failed-run', { actor: operator });
    const sent = platform.sendMessage.mock.calls.map(call => String(call[1])).join('\n');
    expect(sent).toContain('**test-workflow** cannot resume yet.');
    expect(sent).toContain('holder-run');
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
  });

  test('resume request reports requested run with missing working path', async () => {
    const requestedRun = makeResumableRun({
      id: 'old-run-missing-path',
      user_message: 'requested prompt',
      working_path: null,
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ resumeRun: requestedRun }))
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow resume old-run-missing-path', {
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      'Cannot resume old-run-missing-path: missing working path.'
    );
  });

  for (const entry of ['slash command', 'batch invocation', 'stream invocation'] as const) {
    for (const [label, actor, starter, role, allowed] of [
      ['other member', { kind: 'user', userId: 'member-b' }, 'starter-a', 'member', false],
      ['unidentified', { kind: 'unidentified' }, 'starter-a', undefined, false],
      ['null starter', { kind: 'user', userId: 'member-b' }, null, 'member', false],
      ['starter', { kind: 'user', userId: 'starter-a' }, 'starter-a', 'member', true],
      ['admin', { kind: 'user', userId: 'admin-b' }, 'starter-a', 'admin', true],
      ['operator', { kind: 'operator' }, null, undefined, true],
    ] as const) {
      test(`implicit continuation authorization: ${entry}, ${label}`, async () => {
        const users = await import('../../db/users');
        const lookup = spyOn(users, 'getUserById').mockResolvedValue(
          role
            ? {
                id: actor.kind === 'user' ? actor.userId : 'unused',
                role,
                display_name: null,
                email: null,
                created_at: new Date(),
                updated_at: new Date(),
              }
            : null
        );
        const run = makeResumableRun({ status: 'paused', user_id: starter });
        mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
        mockGetCodebase.mockResolvedValueOnce(makeCodebase());
        mockListResumableRunsByParentConversation.mockResolvedValueOnce([run]);
        mockValidateAndResolveIsolation.mockClear();
        const providers = await import('@archon/providers');
        const caps = providers.getProviderCapabilities as ReturnType<typeof mock>;
        caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS, nativeTools: true });
        const platform = makeForegroundPlatform();
        if (entry === 'slash command')
          mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
        else {
          mockListCodebases.mockResolvedValue([makeCodebase()]);
          platform.getStreamingMode.mockReturnValue(
            entry === 'stream invocation' ? 'stream' : 'batch'
          );
          mockSendQuery.mockImplementationOnce(async function* (_prompt, _cwd, _session, options) {
            const tool = options?.nativeTools?.find(t => t.name === 'invoke_workflow');
            if (!tool) throw new Error('Missing workflow launch tool');
            const result = await tool.handler({
              workflow: 'test-workflow',
              project: 'test-repo',
              prompt: 'Continue the workflow',
            });
            expect(result).toContain('Queued');
            yield { type: 'agent_message_chunk', text: 'Continuing.' };
            yield { type: 'result', sessionId: 'session-1' };
          });
        }
        try {
          await handleMessage(
            platform,
            'conv-1',
            entry === 'slash command' ? '/workflow run test-workflow' : 'Continue the workflow',
            { actor }
          );
          if (allowed) {
            expect(mockStartRunLiveOwner).toHaveBeenCalledWith(run.id);
            expect(mockHydrateResumableRun).toHaveBeenCalled();
            expect(mockExecuteWorkflow).toHaveBeenCalled();
          } else {
            expect(platform.sendMessage).toHaveBeenCalledWith(
              'conv-1',
              expect.stringContaining(
                starter
                  ? 'Only the user who started this run or an admin'
                  : 'This run has no recorded starter'
              )
            );
            expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
            expect(mockHydrateResumableRun).not.toHaveBeenCalled();
            expect(mockExecuteWorkflow).not.toHaveBeenCalled();
            expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
          }
        } finally {
          lookup.mockRestore();
          caps.mockReturnValue({ ...DEFAULT_PROVIDER_CAPS });
        }
      });
    }
  }

  test('foreground_resume_detected: preserves origin when a paused run exists', async () => {
    // Regression for the foreground-resume branch: when
    // listResumableRunsByParentConversation returns a paused run, the
    // orchestrator must hydrate it (single DB roundtrip — no second
    // lookup) and hand the resumed run + priorCompletedNodes to
    // executeWorkflow via opts.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(
      Promise.resolve(makeCodebase({ default_branch: 'develop' }))
    );
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          status: 'paused',
        }),
      ])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    expect(mockHydrateResumableRun).toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    // cwd (position 3) should come from the resumable run's working_path.
    expect(callArgs[3]).toBe('/repos/test-repo/worktrees/feature');
    // Resume payload lives on the opts bag (the trailing arg).
    const opts = callArgs[callArgs.length - 1] as {
      baseBranch?: string;
      preCreatedRun?: { id: string };
      priorCompletedNodes?: Map<string, string>;
    };
    expect(callArgs[6]).toMatchObject({
      conversationId: 'conv-1',
      parentConversationId: 'conv-1',
    });
    // Resume dispatch carries the codebase default as the $BASE_BRANCH fallback too.
    expect(opts.baseBranch).toBe('develop');
    expect(opts.preCreatedRun?.id).toBe('resumable-run-1');
    expect(opts.priorCompletedNodes?.size).toBeGreaterThan(0);
  });

  test('a plain workflow run offers an operator-paused run instead of continuing it', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          status: 'paused',
          metadata: {
            pause_cause: 'operator',
            operator_pause: {
              requested: { by: null, via: 'cli', at: '2026-10-05T12:00:00.000Z' },
              pausedAt: '2026-10-05T12:01:00.000Z',
            },
          },
        }),
      ])
    );

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    expect(platform.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      expect.stringContaining('/workflow resume resumable-run-1')
    );
  });

  test('a plain workflow run does not consume an attention pause', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          status: 'paused',
          metadata: {
            wait: {
              owner: 'node',
              nodeId: 'rerun-ci',
              kind: 'attention',
              waitingSince: '2026-09-01T10:00:00.000Z',
              message: 'Re-run the failing check, then resume.',
            },
          },
        }),
      ])
    );

    await handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });

  test.each([
    { label: 'two paused runs', second: 'paused' as const },
    { label: 'a paused and a failed run', second: 'failed' as const },
  ])('a plain workflow run with $label continues neither and lists both', async ({ second }) => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockListResumableRunsByParentConversation.mockResolvedValueOnce([
      makeResumableRun({ id: 'run-a', status: 'paused' }),
      makeResumableRun({ id: 'run-b', status: second }),
    ]);

    const platform = makeForegroundPlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', { actor: operator });

    expect(mockStartRunLiveOwner).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    expect(mockDispatchBackgroundWorkflow).not.toHaveBeenCalled();
    const replies = (platform.sendMessage as ReturnType<typeof mock>).mock.calls.map(
      call => call[1] as string
    );
    const listing = replies.find(reply => reply.includes('Found 2 open runs of **test-workflow**'));
    expect(listing).toContain('/workflow resume run-a');
    expect(listing).toContain('/workflow resume run-b');
    expect(listing).toContain('/workflow run test-workflow --force "test message"');
    expect(replies.some(reply => reply.includes('Found a prior'))).toBe(false);
  });

  test.each([
    {
      label: 'an attention pause',
      excluded: makeResumableRun({
        id: 'attention-run',
        status: 'paused',
        metadata: {
          wait: {
            owner: 'node',
            nodeId: 'rerun-ci',
            kind: 'attention',
            waitingSince: '2026-09-01T10:00:00.000Z',
            message: 'Re-run the failing check, then resume.',
          },
        },
      }),
    },
    {
      label: 'a run with no working path',
      excluded: makeResumableRun({ id: 'pathless-run', status: 'failed', working_path: null }),
    },
  ])('$label does not make a single continuable run ambiguous', async ({ excluded }) => {
    mockGetOrCreateConversation.mockResolvedValueOnce(makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
    mockListResumableRunsByParentConversation.mockResolvedValueOnce([
      excluded,
      makeResumableRun({ id: 'gate-run', status: 'paused' }),
    ]);

    await handleMessage(makeForegroundPlatform(), 'conv-1', '/workflow run test-workflow', {
      actor: operator,
    });

    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('gate-run');
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    const opts = callArgs[callArgs.length - 1] as { preCreatedRun?: { id: string } };
    expect(opts.preCreatedRun?.id).toBe('gate-run');
  });

  test('an explicit workflow resume consumes an attention pause', async () => {
    const requestedRun = makeResumableRun({
      status: 'paused',
      metadata: {
        wait: {
          owner: 'node',
          nodeId: 'rerun-ci',
          kind: 'attention',
          waitingSince: '2026-09-01T10:00:00.000Z',
          message: 'Re-run the failing check, then resume.',
        },
      },
    });
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ resumeRun: requestedRun }))
    );

    await handleMessage(makeForegroundPlatform(), 'conv-1', `/workflow resume ${requestedRun.id}`, {
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).not.toHaveBeenCalled();
    expect(mockHydrateResumableRun).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ id: requestedRun.id }),
      undefined,
      // The engine records the path in canonical form (`resolveCheckoutPath`).
      expect.objectContaining({
        mutatesCheckout: true,
        workingPath: resolve('/repos/test-repo/worktrees/feature'),
      })
    );
  });
}
