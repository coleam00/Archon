import { unusedOperatorDeps } from '../../test/operator-deps';
import { expect, mock, test } from 'bun:test';
import type { WorkflowExecutionResult } from '@archon/workflows/schemas/workflow';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  mockExecuteWorkflow,
  mockGetCodebase,
  mockGetOrCreateConversation,
  mockHandleCommand,
  mockLaunchRun,
  operator,
  realLaunchRun,
} from '../../test/orchestrator-agent-harness';
import { ConversationLockManager } from '../../utils/conversation-lock';
import { handleMessage } from '../orchestrator-agent';
import type { setupRoutingTests } from './workflow-dispatch-adoption';

/**
 * A workflow started from a chat thread leaves the thread, and the conversation slot, free
 * while it runs (#6955). Each conversation's messages go through a real lock, as the chat
 * host and the GitHub adapter take one, and the run never settles until the test ends it.
 */
export function registerThreadTests(fixture: ReturnType<typeof setupRoutingTests>) {
  /** A run that works until `end` is called. */
  function runThatKeepsWorking(): { end: () => void } {
    let end: () => void = () => {};
    mockExecuteWorkflow.mockImplementationOnce(
      () =>
        new Promise<WorkflowExecutionResult>(resolve => {
          end = () => resolve({ success: true, workflowRunId: 'prepared-run-id' });
        })
    );
    return { end: () => end() };
  }

  /** Handle one message under the conversation's lock; resolves once it was handled. */
  function send(
    locks: ConversationLockManager,
    platform: ReturnType<typeof makePlatform>,
    conversationId: string,
    message: string,
    detached: Promise<void>[]
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      locks
        .acquireLock(conversationId, async () => {
          await handleMessage(platform, conversationId, message, {
            operatorDeps: unusedOperatorDeps,
            actor: operator,
            onRunDetached: ({ settled }) => detached.push(settled),
          });
          resolve();
        })
        .catch(reject);
    });
  }

  /** Fails with `what` if `handled` has not resolved within two seconds. */
  async function within(handled: Promise<void>, what: string): Promise<void> {
    const late = Bun.sleep(2_000).then(() => {
      throw new Error(`${what} was not handled while the run works`);
    });
    await Promise.race([handled, late]);
  }

  /** How many messages `conversationId` was sent; what `/status` says is not the subject. */
  function repliesTo(platform: ReturnType<typeof makePlatform>, conversationId: string): number {
    return platform.sendMessage.mock.calls.filter(([to]) => to === conversationId).length;
  }

  /** A start in `thread`, whose conversation is its own (a thread's starts share one). */
  function startsAWorkflow(thread: string): void {
    mockGetOrCreateConversation.mockResolvedValueOnce(
      makeDispatchConversation({ id: `conv-${thread}`, platform_conversation_id: thread })
    );
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    mockHandleCommand.mockResolvedValueOnce(fixture.makeWorkflowResult());
  }

  for (const platformType of ['slack', 'github'] as const) {
    test(`a second message in a ${platformType} thread is handled while the first message's run works`, async () => {
      mockLaunchRun.mockImplementation(realLaunchRun);
      const platform = { ...makePlatform(), getPlatformType: mock(() => platformType) };
      const locks = new ConversationLockManager();
      const detached: Promise<void>[] = [];
      const run = runThatKeepsWorking();

      startsAWorkflow('thread-1');
      await within(
        send(locks, platform, 'thread-1', '/workflow run test-workflow', detached),
        'the start'
      );
      await within(send(locks, platform, 'thread-1', '/status', detached), 'the second message');

      expect(mockExecuteWorkflow).toHaveBeenCalledTimes(1);
      expect(repliesTo(platform, 'thread-1')).toBeGreaterThan(1);
      expect(locks.getStats().active).toBe(0);
      run.end();
      await Promise.all(detached);
    });
  }

  test('more live chat runs than the conversation limit do not stop another chat being answered', async () => {
    mockLaunchRun.mockImplementation(realLaunchRun);
    const platform = { ...makePlatform(), getPlatformType: mock(() => 'slack') };
    const locks = new ConversationLockManager(1);
    const detached: Promise<void>[] = [];
    const runs = [runThatKeepsWorking(), runThatKeepsWorking()];

    for (const thread of ['thread-a', 'thread-b']) {
      startsAWorkflow(thread);
      await within(send(locks, platform, thread, '/workflow run test-workflow', detached), thread);
    }
    await within(send(locks, platform, 'thread-c', '/status', detached), 'another chat');

    expect(mockExecuteWorkflow).toHaveBeenCalledTimes(2);
    expect(repliesTo(platform, 'thread-c')).toBe(1);
    for (const run of runs) run.end();
    await Promise.all(detached);
  });
}
