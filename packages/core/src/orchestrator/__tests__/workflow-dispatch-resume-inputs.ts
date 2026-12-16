import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, test } from 'bun:test';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockCloseRunLiveOwner,
  mockLaunchRun,
  mockExecuteWorkflow,
  mockListResumableRunsByParentConversation,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockHydrateResumableRun,
  mockStartRunLiveOwner,
  operator,
  detachedRuns,
} from '../../test/orchestrator-agent-harness';
import { handleMessage } from '../orchestrator-agent';
import type { setupRoutingTests } from './workflow-dispatch-routing';
export function registerResumeInputTests(fixture: ReturnType<typeof setupRoutingTests>) {
  test('an IMPLICIT auto-resume of a required-input workflow is not re-gated', async () => {
    // The dangerous case: a plain `/workflow run <name>` (a start request) on a
    // workflow with a paused run. `dispatchOrchestratorWorkflow` auto-detects that run
    // for every platform, so gating only against an EXPLICIT resume refused a legitimate
    // continuation — the run row already holds its validated inputs, and a user saying
    // "run it" again supplies nothing.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'implicit-resume-1',
          working_path: '/repos/test-repo/worktrees/paused',
          status: 'paused',
        }),
      ])
    );

    const platform = makePlatform();
    const runs = detachedRuns();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      onRunDetached: runs.onRunDetached,
    });
    await runs.settled();

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).not.toContain("requires input 'diff'");
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockStartRunLiveOwner).toHaveBeenCalledWith('implicit-resume-1');
    expect(mockCloseRunLiveOwner).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0][3]).toBe('/repos/test-repo/worktrees/paused');
  });

  test('tells the caller when supplied inputs could not be applied to an auto-resumed run', async () => {
    // The resume replays its own row's inputs; values supplied on this call cannot
    // reach it. Accepting them and silently running something else is the failure this
    // guards — the caller gets no way to tell their values were dropped.
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'implicit-resume-2',
          working_path: '/repos/test-repo/worktrees/paused',
          status: 'paused',
        }),
      ])
    );

    const platform = makePlatform();
    await fixture.dispatchWithInputs(
      platform,
      { diff: 'D-new' },
      fixture.makeWorkflowResult({ inputs: { diff: { required: true } } })
    );

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('not applied');
    expect(sent).toContain('diff');
    expect(sent).toContain('implicit-resume-2');
    // Names only — a supplied value is user content and must never be echoed back.
    expect(sent).not.toContain('D-new');
    // The resume still proceeds; the run holds real work and a worktree.
    expect(mockExecuteWorkflow).toHaveBeenCalled();
  });

  test('reports a deferred input error on a lost resume race when values were supplied', async () => {
    // The last exit that can abandon the dispatch after the gate deferred. The caller
    // supplied an undeclared key, so the violation is about something they actually did
    // and is worth surfacing — it is never re-raised anywhere else on this path.
    const platform = makePlatform();
    await fixture.dispatchLosingResumeRace(platform, { stlye: 'terse' });

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('raced-run-1');
    expect(sent).toContain('stlye');
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('stays quiet about the deferred error on a lost race when nothing was supplied', async () => {
    // With nothing supplied the deferred violation is just "you must supply X", which is
    // moot when nothing will run. Appending it unconditionally produced nonsense on chat:
    // a demand to pass `--input`, immediately followed by a note that chat cannot, tacked
    // onto a message whose first line is already "No action taken".
    const platform = makePlatform();
    await fixture.dispatchLosingResumeRace(platform);

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('raced-run-1');
    expect(sent).not.toContain('--input');
    expect(sent).not.toContain("requires input 'diff'");
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('a run whose live-owner endpoint another process holds is reported as a refusal', async () => {
    const { RunLiveOwnerAlreadyOwnedError } = await import('../../services/run-live-owner');
    const platform = makePlatform();
    await fixture.dispatchLosingResumeRace(
      platform,
      undefined,
      new RunLiveOwnerAlreadyOwnedError('raced-run-1', '/tmp/raced-run-1.sock'),
      'owner'
    );

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('raced-run-1');
    expect(sent).not.toContain('Error:');
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('a resume refused for capacity says so and starts no fresh run', async () => {
    const { WorkflowResourceBusyError } = await import('../../db/workflows');
    const platform = makePlatform();
    await fixture.dispatchLosingResumeRace(
      platform,
      undefined,
      new WorkflowResourceBusyError('raced-run-1', { kind: 'run', id: 'holder-1' }, 'paused')
    );

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('**test-workflow** cannot resume yet.');
    expect(sent).toContain("resource owner 'holder-1' has priority. It stays paused");
    expect(sent).not.toContain('Error:');
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
  });

  test('refuses immediately when the resumable run is not a continuation candidate', async () => {
    // A FAILED (non-paused) prior run is not continued — the user gets a
    // resume/abandon/force menu. Deferring the gate for that case swallowed the input
    // error entirely: the caller saw a generic menu and was never told which input was
    // wrong. Such an invocation must be refused up front, before isolation resolution.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }))
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'failed-prior-1',
          working_path: '/repos/test-repo/worktrees/failed',
          status: 'failed',
        }),
      ])
    );

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain("requires input 'diff'");
    expect(mockExecuteWorkflow).not.toHaveBeenCalled();
    // Refused at the gate, so the resume menu never rendered and no isolation ran.
    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
  });

  test('a resume of a required-input workflow is not re-gated', async () => {
    // The row already carries inputs validated at creation; re-gating with nothing
    // supplied would make every such resume impossible — a regression this feature
    // would otherwise introduce.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(
      Promise.resolve(
        fixture.makeWorkflowResult({
          inputs: { diff: { required: true } },
        })
      )
    );
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([makeResumableRun({ status: 'paused' })])
    );

    const platform = makePlatform();
    const runs = detachedRuns();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
      onRunDetached: runs.onRunDetached,
    });
    await runs.settled();

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).not.toContain("requires input 'diff'");
    expect(mockExecuteWorkflow).toHaveBeenCalled();
  });

  test('a start with a resumable run resumes it instead of launching a fresh run', async () => {
    // Pins the priority order: resume detection comes before the launch. A resumable run
    // must resume in its worktree rather than a fresh run starting, or it would lose the
    // paused run's worktree state.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'web-noninteractive-resume-1',
          working_path: '/repos/test-repo/worktrees/web-feature',
          status: 'paused',
        }),
      ])
    );

    const platform = { ...makePlatform(), getPlatformType: mock(() => 'matrix-chat') };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockHydrateResumableRun).toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockLaunchRun).not.toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    expect(callArgs[3]).toBe('/repos/test-repo/worktrees/web-feature');
  });

  test('a start on another chat platform launches in its thread', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'slack' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockExecuteWorkflow).toHaveBeenCalled();
    expect(mockLaunchRun).toHaveBeenCalledTimes(1);
    expect(mockExecuteWorkflow.mock.calls[0]?.[2]).toBe('conv-1');
  });

  test('chat resume: resumes a paused run on chat platform when one exists', async () => {
    // Regression for #1741: chat platforms (slack/telegram/discord/github) used
    // to skip the resume lookup entirely and always start a fresh run, losing
    // the prior worktree and re-asking approval questions indefinitely. The
    // resume lookup must now run for ALL platforms; if a prior run is paused
    // or failed-by-approval, executeWorkflow runs on the prior worktree with
    // hydrated state.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    mockListResumableRunsByParentConversation.mockReturnValueOnce(
      Promise.resolve([
        makeResumableRun({
          id: 'chat-resume-run-1',
          working_path: '/repos/test-repo/worktrees/chat-feature',
          status: 'paused',
        }),
      ])
    );

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'telegram' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockHydrateResumableRun).toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    // cwd (position 3) is the prior run's working_path, not a fresh resolution
    expect(callArgs[3]).toBe('/repos/test-repo/worktrees/chat-feature');
    const opts = callArgs[callArgs.length - 1] as {
      preCreatedRun?: { id: string };
      priorCompletedNodes?: Map<string, string>;
    };
    expect(opts.preCreatedRun?.id).toBe('chat-resume-run-1');
    expect(opts.priorCompletedNodes?.size).toBeGreaterThan(0);
  });

  test('scopes resume query to (workflow, conversation, codebase)', async () => {
    // Persistent chat conversation IDs (Telegram chat_id, Slack thread) can
    // accumulate runs from multiple projects. The resume lookup must include
    // codebase_id so a fresh invocation for project A never resumes a stale
    // run from project B.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'slack' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockListResumableRunsByParentConversation).toHaveBeenCalledWith(
      'test-workflow',
      'conv-1-db',
      'codebase-1'
    );
  });

  test('starts fresh run when no resumable run exists on chat platform', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    // Default mock returns null — no resumable run

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'discord' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: unusedOperatorDeps,
      actor: operator,
    });

    expect(mockHydrateResumableRun).not.toHaveBeenCalled();
    expect(mockExecuteWorkflow).toHaveBeenCalled();
    const callArgs = mockExecuteWorkflow.mock.calls[0] as unknown[];
    // cwd comes from validateAndResolveIsolation (default '/test/cwd'), not a prior worktree
    expect(callArgs[3]).toBe('/test/cwd');
    const opts = callArgs[callArgs.length - 1] as {
      preCreatedRun?: unknown;
      priorCompletedNodes?: unknown;
    };
    expect(opts.preCreatedRun).toMatchObject({
      id: 'prepared-run-id',
      status: 'pending',
      working_path: null,
    });
    expect(opts.priorCompletedNodes).toBeUndefined();
  });
}
