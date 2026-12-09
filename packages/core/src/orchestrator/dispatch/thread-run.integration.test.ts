// @archon-test-isolated
/**
 * A run started from a chat thread settles detached, in the thread's conversation and
 * checkout: the thread is free while the run works or waits, the run's questions reach the
 * thread, an answer or a cancel typed there acts on the run, and a start on its held checkout
 * waits for it.
 */
import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { findOrCreateUserByPlatformIdentity } from '../../db/users';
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

test("a thread run's questions reach the thread and answers typed there continue it", async () => {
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
  expect((await postedInThread(thread, 'Approve the plan?')).text).toContain(run.id.slice(0, 8));
  await thread.type(`/workflow approve ${run.id} looks good`);
  await paused(run.id, 'ask');
  expect((await postedInThread(thread, 'Anything else?')).text).toContain(run.id.slice(0, 8));
  await thread.type(`/workflow approve ${run.id} nothing else`);
  await thread.settled();

  expect(await status(run.id)).toBe('completed');
  expect(await readFile(join(threadRunPaths().project, 'after-count'), 'utf8')).toBe('after\n');
  const result = thread.sent.find(message => message.metadata?.category === 'workflow_result');
  expect(result).toMatchObject({
    to: THREAD,
    metadata: { workflowResult: { workflowName: 'gated', runId: run.id } },
  });
}, 60_000);

test('a start on the checkout a paused run holds waits, says how to answer it, and runs once it is answered', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');

  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  const notice = (await postedInThread(thread, 'Waiting for this checkout')).text;
  expect(notice).toContain(`held by run ${holder} of workflow 'gated'`);
  expect(notice).toContain(`/workflow approve ${holder.slice(0, 8)}`);
  expect(await status(waiting)).toBe('pending');

  await thread.type(`/workflow approve ${holder} go ahead`);
  await paused(holder, 'ask');
  // Still held: the holder is paused again, at its attention wait.
  expect(await status(waiting)).toBe('pending');
  await thread.type(`/workflow approve ${holder} done`);
  await waitFor(async () => (await status(waiting)) === 'completed', 'the waiting start');
  await thread.settled();

  expect(await status(holder)).toBe('completed');
  expect(await readFile(join(threadRunPaths().project, 'next-count'), 'utf8')).toBe(
    'next-result-7f3a\n'
  );
  // The run's own result, a bash node's output, reaches the thread on its card.
  const result = thread.sent.find(
    message =>
      message.metadata?.category === 'workflow_result' &&
      message.metadata.workflowResult?.runId === waiting
  );
  expect(result?.text).toContain('next-result-7f3a');
}, 60_000);

test('a waiting start and a working run are each cancelled by a cancel typed in the thread', async () => {
  const thread = await openThread();
  await thread.type('/workflow run gated');
  const holder = (await runOf('gated')).id;
  await paused(holder, 'review');
  await thread.type('/workflow run next');
  const waiting = (await runOf('next')).id;
  await postedInThread(thread, 'Waiting for this checkout');

  // Only the member who started it, or an admin, may cancel it.
  const { id: member } = await findOrCreateUserByPlatformIdentity('slack', 'U2');
  await thread.type(`/workflow cancel ${waiting}`, member);
  expect(await status(waiting)).toBe('pending');
  await thread.type(`/workflow cancel ${waiting}`);
  expect(await status(waiting)).toBe('cancelled');
  await thread.type(`/workflow abandon ${holder}`);

  await thread.type('/workflow run slow');
  const slow = (await runOf('slow')).id;
  await waitFor(async () => (await status(slow)) === 'running', 'the slow run to start');
  await thread.type(`/workflow cancel ${slow}`);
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
