import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, test } from 'bun:test';
import {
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
  mockValidateAndResolveIsolation,
  operator,
} from '../../test/orchestrator-agent-harness';
import { resumeOperatorDeps } from '../../test/resume-operator-deps';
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
    const run = makeResumableRun({
      id: 'implicit-resume-1',
      working_path: '/repos/test-repo/worktrees/paused',
      status: 'paused',
    });
    mockListResumableRunsByParentConversation.mockReturnValueOnce(Promise.resolve([run]));
    const resume = resumeOperatorDeps(run);

    const platform = makePlatform();
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: resume.deps,
      actor: operator,
    });

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).not.toContain("requires input 'diff'");
    expect(resume.continueRun).toHaveBeenCalledWith(run, operator);
  });

  test('tells the caller when supplied inputs could not be applied to an auto-resumed run', async () => {
    // The resume replays its own row's inputs; values supplied on this call cannot
    // reach it. Accepting them and silently running something else is the failure this
    // guards — the caller gets no way to tell their values were dropped.
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    const run = makeResumableRun({
      id: 'implicit-resume-2',
      working_path: '/repos/test-repo/worktrees/paused',
      status: 'paused',
    });
    mockListResumableRunsByParentConversation.mockReturnValueOnce(Promise.resolve([run]));
    const resume = resumeOperatorDeps(run);

    const platform = makePlatform();
    await fixture.dispatchWithInputs(
      platform,
      { diff: 'D-new' },
      fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }),
      resume.deps
    );

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('not applied');
    expect(sent).toContain('diff');
    expect(sent).toContain('implicit-resume-2');
    // Names only — a supplied value is user content and must never be echoed back.
    expect(sent).not.toContain('D-new');
    // The resume still proceeds; the run holds real work and a worktree.
    expect(resume.continueRun).toHaveBeenCalledWith(run, operator);
  });

  test('reports a deferred input error on a refused resume when values were supplied', async () => {
    // The last exit that can abandon the dispatch after the gate deferred. The caller
    // supplied an undeclared key, so the violation is about something they actually did
    // and is worth surfacing — it is never re-raised anywhere else on this path.
    const platform = makePlatform();
    await fixture.dispatchRefusedResume(platform, { stlye: 'terse' });

    // The refusal is the last message; the ignored-inputs notice before it also names the key.
    const refusal = String(platform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(refusal).toContain('raced-run-1');
    expect(refusal).toContain('Also note:');
    expect(refusal).toContain("does not declare input 'stlye'");
    expect(mockLaunchRun).not.toHaveBeenCalled();
  });

  test('stays quiet about the deferred error on a refused resume when nothing was supplied', async () => {
    // With nothing supplied the deferred violation is just "you must supply X", which is
    // moot when nothing will run. Appending it unconditionally produced nonsense on chat:
    // a demand to pass `--input`, immediately followed by a note that chat cannot, tacked
    // onto a message whose first line is already "No action taken".
    const platform = makePlatform();
    await fixture.dispatchRefusedResume(platform);

    const sent = platform.sendMessage.mock.calls.map(c => String(c[1])).join('\n');
    expect(sent).toContain('raced-run-1');
    expect(sent).not.toContain('--input');
    expect(sent).not.toContain("requires input 'diff'");
    expect(mockLaunchRun).not.toHaveBeenCalled();
  });

  test("a resume the run's state refuses shows the table's refusal and starts no fresh run", async () => {
    const { WorkflowResourceBusyError } = await import('../../db/workflows');
    const { resumeRefusalOf } = await import('../../operations/workflow-operations');
    const busy = new WorkflowResourceBusyError(
      'raced-run-1',
      { kind: 'run', id: 'holder-1' },
      'paused'
    );
    const platform = makePlatform();
    const resume = await fixture.dispatchRefusedResume(platform, undefined, busy);

    // Exactly the sentence every other resume surface shows for this run.
    expect(platform.sendMessage).toHaveBeenLastCalledWith('conv-1', resumeRefusalOf(busy)?.message);
    expect(resume.continueRun).toHaveBeenCalledTimes(1);
    expect(mockLaunchRun).not.toHaveBeenCalled();
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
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
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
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

  test('chat resume: a start on a chat platform resumes its paused run through runResume instead of launching', async () => {
    // Regression for #1741: chat platforms (slack/telegram/discord/github) used to skip the
    // resume lookup entirely and always start a fresh run, losing the prior worktree. The
    // lookup runs for ALL platforms, and comes before the launch: the run continues under its
    // own id, through the operator table, as the message's actor and on its platform.
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    const run = makeResumableRun({
      id: 'chat-resume-run-1',
      working_path: '/repos/test-repo/worktrees/chat-feature',
      status: 'paused',
    });
    mockListResumableRunsByParentConversation.mockReturnValueOnce(Promise.resolve([run]));
    const resume = resumeOperatorDeps(run);

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'telegram' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: resume.deps,
      actor: operator,
    });

    expect(resume.continueRun).toHaveBeenCalledTimes(1);
    expect(resume.continueRun).toHaveBeenCalledWith(run, operator);
    expect(mockLaunchRun).not.toHaveBeenCalled();
    expect(mockValidateAndResolveIsolation).not.toHaveBeenCalled();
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
