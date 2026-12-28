import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, test } from 'bun:test';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  makeResumableRun,
  mockListResumableRunsByParentConversation,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  operator,
} from '../../test/orchestrator-agent-harness';
import { resumeOperatorDeps } from '../../test/resume-operator-deps';
import { startOperatorDeps } from '../../test/start-operator-deps';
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
  });

  test('a refused resume hides server paths on public threads and keeps them on private threads', async () => {
    const { ResumeCheckoutMissingError } = await import('@archon/workflows/store');
    const missing = new ResumeCheckoutMissingError('raced-run-1', '/srv/secret/wt', 'paused', null);

    const privatePlatform = makePlatform();
    await fixture.dispatchRefusedResume(privatePlatform, undefined, missing);
    expect(String(privatePlatform.sendMessage.mock.calls.at(-1)?.[1])).toContain('/srv/secret/wt');

    const publicPlatform = makePlatform();
    Object.assign(publicPlatform, {
      capabilities: { messagePersistence: 'core', publicThreads: true },
    });
    await fixture.dispatchRefusedResume(publicPlatform, undefined, missing);
    const publicText = String(publicPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(publicText).not.toContain('/srv/secret/wt');
    expect(publicText).toContain('abandon');
    expect(publicText).toContain('restart');
  });

  test('public resume refusals keep next steps for checkout_released, held, and not_continuable_here', async () => {
    const { ResumeCheckoutReleasedError, StartHeldError } = await import('@archon/workflows/store');
    const makePublicPlatform = () => {
      const platform = makePlatform();
      Object.assign(platform, {
        capabilities: { messagePersistence: 'core', publicThreads: true },
      });
      return platform;
    };

    const releasedPlatform = makePublicPlatform();
    await fixture.dispatchRefusedResume(
      releasedPlatform,
      undefined,
      new ResumeCheckoutReleasedError('raced-run-1', 'paused', true, null)
    );
    const releasedText = String(releasedPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(releasedText).toContain('abandon');
    expect(releasedText).toContain('restart');

    const heldPlatform = makePublicPlatform();
    await fixture.dispatchRefusedResume(
      heldPlatform,
      undefined,
      new StartHeldError([
        {
          id: 'hold-1',
          target: { scope: 'project', projectKey: '/srv/secret/project', project: null },
          setBy: 'op',
          setAt: new Date().toISOString(),
          reason: 'secret reason',
          setId: null,
        },
      ])
    );
    const heldText = String(heldPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(heldText).not.toContain('/srv/secret/project');
    expect(heldText).not.toContain('secret reason');
    expect(heldText).toContain('holdWithdraw');
    expect(heldText).toContain('holdAllow');

    const { notContinuableHere } = await import('../../operations/run-resume-refusal');
    const hostPlatform = makePublicPlatform();
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    const hostRun = makeResumableRun({
      id: 'host-run-1',
      working_path: '/repos/test-repo/worktrees/paused',
      status: 'paused',
    });
    mockListResumableRunsByParentConversation.mockReturnValueOnce(Promise.resolve([hostRun]));
    const hostResume = resumeOperatorDeps(hostRun);
    hostResume.continueRun.mockImplementationOnce(async () => ({
      ok: false,
      refusal: notContinuableHere('host-run-1', 'secret /srv/host/reason'),
    }));
    await handleMessage(hostPlatform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: hostResume.deps,
      actor: operator,
    });
    const hostText = String(hostPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(hostText).not.toContain('/srv/host/reason');
    expect(hostText).toContain('archon workflow resume --run host-run-1');
  });

  test('a resource-busy refusal on a public thread distinguishes waiting from paused/failed', async () => {
    const { WorkflowResourceBusyError } = await import('../../db/workflows');

    const waitingPlatform = makePlatform();
    Object.assign(waitingPlatform, {
      capabilities: { messagePersistence: 'core', publicThreads: true },
    });
    await fixture.dispatchRefusedResume(
      waitingPlatform,
      undefined,
      new WorkflowResourceBusyError('raced-run-1', { kind: 'run', id: 'holder-1' }, 'waiting')
    );
    const waitingText = String(waitingPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(waitingText).toContain('holder-1');
    expect(waitingText).toContain('a continuation host continues it once capacity frees');

    const failedPlatform = makePlatform();
    Object.assign(failedPlatform, {
      capabilities: { messagePersistence: 'core', publicThreads: true },
    });
    await fixture.dispatchRefusedResume(
      failedPlatform,
      undefined,
      new WorkflowResourceBusyError('raced-run-1', { kind: 'run', id: 'holder-1' }, 'failed')
    );
    const failedText = String(failedPlatform.sendMessage.mock.calls.at(-1)?.[1]);
    expect(failedText).toContain('holder-1');
    expect(failedText).toContain('cannot resume while');
    expect(failedText).not.toContain('a continuation host continues it');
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

  test('starts a fresh run when no resumable run exists on a chat platform', async () => {
    mockGetOrCreateConversation.mockReturnValueOnce(Promise.resolve(makeDispatchConversation()));
    mockGetCodebase.mockReturnValueOnce(Promise.resolve(makeCodebase()));
    mockHandleCommand.mockReturnValueOnce(Promise.resolve(fixture.makeWorkflowResult()));
    // Default mock returns null — no resumable run
    const start = startOperatorDeps(makeCodebase(), makeDispatchConversation());

    const platform = {
      ...makePlatform(),
      capabilities: { messagePersistence: 'core' } as const,
      getPlatformType: mock(() => 'discord' as const),
    };
    await handleMessage(platform, 'conv-1', '/workflow run test-workflow', {
      operatorDeps: start.deps,
      actor: operator,
    });

    expect(start.written).toHaveLength(1);
    expect(start.written[0]?.bindings[0]?.startOverrides?.continuation).toBeUndefined();
  });
}
