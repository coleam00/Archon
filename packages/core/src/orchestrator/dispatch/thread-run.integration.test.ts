// @archon-test-isolated
/**
 * A run started from a chat thread settles detached, in the thread's conversation and
 * checkout: the thread is free while the run works or waits, the run's questions reach the
 * thread, and a start on its held checkout waits for it. Chat has no command that operates a
 * run, so the tests answer, cancel and abandon through the operations every surface calls.
 */
import { expect, spyOn, test } from 'bun:test';
import type { IAgentProvider, NativeTool } from '@archon/providers/types';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findOrCreateUserByPlatformIdentity } from '../../db/users';
import type { RunActor } from '../../operations/run-authorization';
import { createSqlWorkflowOperations } from '../../workflows/sql-host';
import { createWorkflowDeps } from '../../workflows/store-adapter';
import * as providerAdmission from '../../services/provider-admission';
import {
  inThread,
  openThread,
  paused,
  postedInThread,
  runOf,
  status,
  THREAD,
  threadRunPaths,
  useThreadRunFixture,
  waitFor,
} from '../../test/thread-run-harness';

useThreadRunFixture();

const operations = createSqlWorkflowOperations();
const starter = (userId: string): RunActor => ({ kind: 'user', userId });

test("a thread run's questions reach the thread", async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const run = await runOf('gated');
  // The start returned while the run works: the notice names it and links it, and the run
  // records who started it.
  expect(inThread(thread, `run \`${run.id}\``)?.text).toContain(
    `https://archon.example.test/console/r/${run.id}`
  );
  expect(run.user_id).toBe(thread.userId);

  await paused(run.id, 'review');
  const question = (await postedInThread(thread, 'Approve the plan?')).text;
  expect(question).toContain(run.id.slice(0, 8));
  // Chat names the CLI command that answers it, by ref.
  expect(question).toContain(`archon workflow answer --ref ${run.id}:`);
  expect(question).toContain('--choose approve');
  await thread.settled();
  await operations.abandonWorkflow(run.id, starter(thread.userId));
  expect(await status(run.id)).toBe('cancelled');
}, 60_000);

/**
 * The real provider with its turn scripted, standing in for the model: every turn reads the
 * attention queue through the chat's `attentionFeed` tool and approves the first item through
 * `attentionAnswer`, both generated from the operator table.
 */
function agentApprovingFirstItem(replies: string[]): IAgentProvider {
  const provider = providerAdmission.getAgentProvider('claude');
  spyOn(provider, 'sendQuery').mockImplementation(
    async function* (_prompt, _cwd, _session, options) {
      const tool = (name: string): NativeTool => {
        const found = options?.nativeTools?.find((t: NativeTool) => t.name === name);
        if (!found) throw new Error(`the chat turn has no ${name} tool`);
        return found;
      };
      const feed = JSON.parse(await tool('attentionFeed').handler({})) as {
        items: { ref: string }[];
      };
      const ref = feed.items[0]?.ref;
      if (ref === undefined) throw new Error(`no attention item listed: ${JSON.stringify(feed)}`);
      replies.push(await tool('attentionAnswer').handler({ ref, choose: ['approve'] }));
      yield { type: 'agent_message_chunk', text: 'Approved.' };
      yield { type: 'result', sessionId: 'session-1' };
    }
  );
  return provider;
}

test("the run's starter answers its attention wait through the chat's operation tools", async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const run = await runOf('gated');
  await paused(run.id, 'review');

  const replies: string[] = [];
  const provider = spyOn(providerAdmission, 'getAgentProvider').mockReturnValue(
    agentApprovingFirstItem(replies)
  );
  try {
    await thread.type('approve the plan');
  } finally {
    provider.mockRestore();
  }

  // Answered as the thread's user, at the pause the run is on, through the shared operation.
  expect(JSON.parse(replies.at(-1) ?? '')).toMatchObject({ ok: true, runId: run.id });
  const answered = (await createWorkflowDeps().store.listWorkflowEvents(run.id)).find(
    event => event.event_type === 'wait_answered'
  );
  expect(answered).toMatchObject({
    step_name: 'review',
    data: { via: 'chat_tool', answer: { decision: 'approve' } },
  });
  await thread.settled();
  await operations.abandonWorkflow(run.id, starter(thread.userId));
}, 60_000);

test('a start on the checkout a paused run holds waits, says how to answer it, and runs once the holder ends', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');

  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  const notice = (await postedInThread(thread, 'Waiting for this checkout')).text;
  expect(notice).toContain(`held by run ${holder} of workflow 'gated'`);
  expect(notice).toContain(`archon workflow answer --ref ${holder}:`);
  expect(notice).toContain('--choose approve');
  expect(await status(waiting)).toBe('pending');

  await operations.abandonWorkflow(holder, starter(thread.userId));
  await waitFor(async () => (await status(waiting)) === 'completed', 'the waiting start');
  await thread.settled();

  expect(await readFile(join(threadRunPaths().project, 'next-count'), 'utf8')).toBe(
    'next-result-7f3a\n'
  );
  // The run's own result, a bash node's output, reaches the thread on its card.
  const result = thread.sent.find(
    message =>
      message.metadata?.category === 'workflow_result' &&
      message.metadata.workflowResult?.runId === waiting
  );
  expect(result?.to).toBe(THREAD);
  expect(result?.text).toContain('next-result-7f3a');
}, 60_000);

test('a waiting start and a working run of a thread are each cancelled, and say so in the thread', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');
  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  await postedInThread(thread, 'Waiting for this checkout');

  // Only the member who started it, or an admin, may cancel it.
  const { id: member } = await findOrCreateUserByPlatformIdentity('slack', 'U2');
  await expect(operations.cancelWorkflow(waiting, starter(member))).rejects.toThrow();
  expect(await status(waiting)).toBe('pending');
  await operations.cancelWorkflow(waiting, starter(thread.userId));
  expect(await status(waiting)).toBe('cancelled');
  await operations.abandonWorkflow(holder, starter(thread.userId));

  await thread.type('/workflow run slow');
  const slow = (await runOf('slow')).id;
  await waitFor(async () => (await status(slow)) === 'running', 'the slow run to start');
  await operations.cancelWorkflow(slow, starter(thread.userId));
  await thread.settled();

  expect(await status(slow)).toBe('cancelled');
  await expect(readFile(join(threadRunPaths().project, 'next-count'), 'utf8')).rejects.toThrow();
  // A cancel is the end the operator chose, not a failure.
  const cards = thread.sent.filter(message => message.metadata?.category === 'workflow_result');
  for (const runId of [waiting, slow])
    expect(
      cards
        .filter(card => card.metadata?.workflowResult?.runId === runId)
        .map(card => card.text.split('\n')[0])
    ).toEqual([expect.stringContaining('was cancelled')]);
}, 60_000);
