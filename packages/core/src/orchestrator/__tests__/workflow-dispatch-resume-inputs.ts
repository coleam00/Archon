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
    // workflow with a paused run. `dispatchWorkflowRequest` auto-detects that run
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

  test('a refused resume does not ask for the inputs a fresh run would need', async () => {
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
    const resume = await fixture.dispatchRefusedResume(platform, busy);

    // Exactly the sentence every other resume surface shows for this run.
    expect(platform.sendMessage).toHaveBeenLastCalledWith('conv-1', resumeRefusalOf(busy)?.message);
    expect(resume.continueRun).toHaveBeenCalledTimes(1);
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
