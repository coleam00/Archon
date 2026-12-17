import { expect, mock, test } from 'bun:test';
import type { BindingRefusal } from '@archon/workflows/schemas/binding-refusal';
import {
  makeCodebase,
  makeDispatchConversation,
  makePlatform,
  mockGetCodebase,
  operator,
} from '../../test/orchestrator-agent-harness';
import { startOperatorDeps, type StartAnswer } from '../../test/start-operator-deps';
import { invokeOperation } from '../../operations/operation';
import { operatorOperations } from '../../operations/operator-operations';
import type { RunStarted } from '../../operations/run-start-operation';
import type { HandleMessageContext } from '../../types';
import { handleWorkflowRunCommand } from '../workflow-dispatch';
import type { setupRoutingTests } from './workflow-dispatch-routing';

/** A fresh start of `test-workflow` dispatches through `runStart`, which the drain answers. */
export function registerStartTests(fixture: ReturnType<typeof setupRoutingTests>) {
  /** Dispatch `test-workflow` in the routing conversation, over deps that answer `answer`. */
  async function dispatchStart(
    answer: StartAnswer,
    options: Pick<HandleMessageContext, 'pullRequest'> = {}
  ) {
    const start = startOperatorDeps(makeCodebase(), makeDispatchConversation(), answer);
    const onRunStarted = mock((_started: RunStarted) => undefined);
    const platform = makePlatform();
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    await handleWorkflowRunCommand(
      platform,
      'conv-1',
      makeDispatchConversation(),
      fixture.makeWorkflowResult().workflow,
      operator,
      { operatorDeps: start.deps, onRunStarted, ...options }
    );
    return { ...start, platform, onRunStarted };
  }

  test("a /workflow run start writes one runStart receipt for the conversation, carrying the caller's inputs", async () => {
    const start = startOperatorDeps(makeCodebase(), makeDispatchConversation());
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    await fixture.dispatchWithInputs(
      makePlatform(),
      { diff: 'D1' },
      fixture.makeWorkflowResult({ inputs: { diff: { required: true } } }),
      start.deps
    );

    expect(start.written).toHaveLength(1);
    const binding = start.written[0]?.bindings[0];
    expect(binding?.launch.workflowName).toBe('test-workflow');
    expect(binding?.launch.inputs).toEqual({ diff: 'D1' });
    expect(binding?.startOverrides?.conversation).toBe(makeDispatchConversation().id);
    expect(binding?.startOverrides?.message).toBe('test message');
  });

  test('a start for a conversation about a pull request works on its head', async () => {
    const pullRequest = { repo: { host: 'github.com', path: 'acme/widgets' }, number: 42 };
    const { written } = await dispatchStart({ status: 'admitted' }, { pullRequest });

    expect(written[0]?.bindings[0]?.checkoutPr).toEqual(pullRequest);
  });

  const refusals: { label: string; refusal: BindingRefusal }[] = [
    { label: 'a refused start', refusal: { reason: 'checkout_busy' } },
    {
      label: 'a start missing inputs',
      refusal: {
        reason: 'inputs_missing',
        inputs: ['diff'],
        problem: "Workflow 'test-workflow' requires input 'diff'.",
      },
    },
  ];
  test.each(refusals)("$label sends the table's refusal as is", async ({ refusal }) => {
    const answer = { status: 'refused', refusal } as const;
    const { platform, onRunStarted } = await dispatchStart(answer);

    // The same start through the table directly: the dispatch adds nothing to its refusal.
    const table = await invokeOperation(
      operatorOperations.runStart,
      startOperatorDeps(makeCodebase(), makeDispatchConversation(), answer).deps,
      {
        workflow: 'test-workflow',
        project: 'codebase-1',
        message: 'test message',
        conversation: makeDispatchConversation().id,
      },
      operator,
      'web'
    );
    if (table.ok) throw new Error('the table admitted a refused start');
    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    expect(platform.sendMessage).toHaveBeenCalledWith('conv-1', table.refusal.message);
    expect(onRunStarted).not.toHaveBeenCalled();
  });

  test('a queued start says it is queued behind the blocking run and is handed to the host', async () => {
    const { platform, onRunStarted } = await dispatchStart({
      status: 'queued',
      behindRun: 'blocking-run-1',
    });

    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    const notice = String(platform.sendMessage.mock.calls[0]?.[1]);
    expect(notice).toContain('queued');
    expect(notice).toContain('blocking-run-1');
    expect(onRunStarted).toHaveBeenCalledTimes(1);
    expect(onRunStarted.mock.calls[0]?.[0].status).toBe('queued');
  });

  test('an admitted start is announced by its host, not by the dispatch', async () => {
    const { platform, onRunStarted, runId } = await dispatchStart({ status: 'admitted' });

    expect(platform.sendMessage).not.toHaveBeenCalled();
    expect(onRunStarted).toHaveBeenCalledTimes(1);
    expect(onRunStarted.mock.calls[0]?.[0]).toMatchObject({ status: 'admitted', runId });
  });
}
