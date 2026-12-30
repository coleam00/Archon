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
    options: Pick<HandleMessageContext, 'pullRequest'> = {},
    workflow: Parameters<typeof fixture.makeWorkflowResult>[0] = {}
  ) {
    const start = startOperatorDeps(makeCodebase(), makeDispatchConversation(), answer);
    const onRunStarted = mock((_started: RunStarted) => undefined);
    const platform = makePlatform();
    mockGetCodebase.mockResolvedValueOnce(makeCodebase());
    await handleWorkflowRunCommand(
      platform,
      'conv-1',
      makeDispatchConversation(),
      fixture.makeWorkflowResult(workflow).workflow,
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

  /** The table's own refusal of `answer`, through runStart directly. */
  async function tableRefusal(answer: StartAnswer) {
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
    return table.refusal;
  }

  test.each([
    { label: 'a busy checkout', refusal: { reason: 'checkout_busy' } },
    {
      label: 'a pull-request head the forge cannot read',
      refusal: {
        reason: 'checkout_refused',
        problem:
          'Pull request #3 of github.com/o/r: its head cannot be read: GitHub API request failed with HTTP 404 (not_found).',
      },
    },
  ] satisfies { label: string; refusal: BindingRefusal }[])(
    "a start refused for $label shows the table's cause, how to retry in chat, and its receipt",
    async ({ refusal }) => {
      const answer = { status: 'refused', refusal } as const;
      const { platform, onRunStarted, written } = await dispatchStart(answer);

      const table = await tableRefusal(answer);
      if (table.code !== 'refused') throw new Error(`expected refused, got ${table.code}`);
      expect(platform.sendMessage).toHaveBeenCalledTimes(1);
      const [conversationId, text, options] = platform.sendMessage.mock.calls[0] ?? [];
      expect(conversationId).toBe('conv-1');
      expect(text).toContain(table.reason);
      if (refusal.problem !== undefined) expect(text).toContain(refusal.problem);
      expect(text).toContain('start it again here');
      expect(text).not.toContain('runStart');
      expect(text).toContain(`archon trigger inspect ${String(written[0]?.receipt.id)}`);
      expect(options).toEqual({ segment: 'new' });
      expect(onRunStarted).not.toHaveBeenCalled();
    }
  );

  test("a start missing an input sends the table's refusal and how to supply the input in chat", async () => {
    const refusal: BindingRefusal = {
      reason: 'inputs_missing',
      inputs: ['diff'],
      problem: "Workflow 'test-workflow' requires input 'diff'.",
    };
    const answer = { status: 'refused', refusal } as const;
    const { platform, onRunStarted } = await dispatchStart(answer);

    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    const text = String(platform.sendMessage.mock.calls[0]?.[1]);
    expect(text.startsWith((await tableRefusal(answer)).message)).toBe(true);
    expect(text).toContain("start **test-workflow** with a value for 'diff'");
    expect(text).toContain('`invoke_workflow`');
    expect(onRunStarted).not.toHaveBeenCalled();
  });

  test("a start missing its message sends the table's text alone, which says what to type", async () => {
    const problem = "Workflow 'test-workflow' needs a message.";
    const answer = {
      status: 'refused',
      refusal: { reason: 'inputs_missing', inputs: ['task'], problem },
    } as const satisfies StartAnswer;
    const { platform } = await dispatchStart(
      answer,
      {},
      {
        inputs: { task: { required: true, from: 'message' } },
      }
    );

    const text = String(platform.sendMessage.mock.calls[0]?.[1]);
    expect(text).toStartWith(problem);
    expect(text).toContain('archon trigger inspect');
    expect(text).not.toContain('Ask the assistant');
  });

  test('a start no host prepared yet says a hold may keep it and how to inspect it', async () => {
    const { platform, onRunStarted, written } = await dispatchStart({ status: 'pending' });

    const [conversationId, notice, options] = platform.sendMessage.mock.calls[0] ?? [];
    expect(conversationId).toBe('conv-1');
    expect(notice).toContain('a hold may keep it');
    expect(notice).toContain(`archon trigger inspect ${String(written[0]?.receipt.id)}`);
    expect(options).toEqual({ segment: 'new' });
    expect(onRunStarted.mock.calls[0]?.[0].status).toBe('pending');
  });

  test('a start whose binding does not read is not said to wait: the message names why and its receipt', async () => {
    const error = 'Unreadable start binding';
    const { platform, onRunStarted, written } = await dispatchStart({ status: 'damaged', error });

    expect(platform.sendMessage).toHaveBeenCalledTimes(1);
    const text = String(platform.sendMessage.mock.calls[0]?.[1]);
    expect(text).toContain(`receipt ${String(written[0]?.receipt.id)}, but it does not read`);
    expect(text).toContain(error);
    expect(text).not.toContain('starts once one prepares it');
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
    expect(platform.sendMessage.mock.calls[0]?.[2]).toEqual({ segment: 'new' });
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
