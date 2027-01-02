/**
 * The attention operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { askIdOfRef, askItemRef, undrainedStartRef } from '@archon/workflows/attention-item-refs';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { CONTAINER_ISOLATION_MARKER } from '@archon/workflows/schemas/run-metadata';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import type { AttentionRefusal } from './attention-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';
import { startRunLiveOwner } from '../services/run-live-owner';
import { RunActionForbiddenError } from './run-authorization';
import { StalePauseAnswerError } from './workflow-operations';

const ASK: ItemAsk = {
  question: 'Keep the flag?',
  context: 'The plan can go two ways.',
  options: [
    { id: 'keep', does: 'Keep the flag.', cost: 'One more flag to maintain.' },
    { id: 'drop', does: 'Drop the flag.', cost: 'Older configs break.' },
  ],
  recommendation: { option: 'keep', why: 'Nothing depends on dropping it yet.' },
  artifacts: [],
};

/** The attention operations' fixtures, over the install `host` opens. */
export function attentionConformance(host: ConformanceHost): void {
  describe('attention operations', () => {
    const { call } = host;

    let items = 0;
    /** A run on a fresh item, claimed so it can pause or complete. */
    async function runningRun(workflow: string): Promise<string> {
      items += 1;
      const run = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: `issue-${String(items)}`,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /** The ref of the one ask a completed run left. */
    async function openAsk(asked: ItemAsk = ASK): Promise<string> {
      const runId = await runningRun('plan');
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 }, undefined, { asks: [asked] });
      const ask = (await host.store.listOpenItemAsks()).find(
        entry => !isAttentionDegraded(entry) && entry.runId === runId
      );
      if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
      return askItemRef(ask.id);
    }

    /** Pause `runId` at an approval-form attention wait and return the ref the queue lists it under. */
    async function pauseAtWait(runId: string, pauseId: string): Promise<string> {
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'review',
          kind: 'attention',
          form: 'approval',
          pauseId,
          waitingSince: new Date().toISOString(),
          message: 'Ship it?',
        },
        { kind: 'started', stepName: 'review' }
      );
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the wait is not in the queue');
      return item.ref;
    }

    /**
     * Pause `runId` at a `wait: attention` and return the ref the queue lists it under. With
     * no `pauseId` it is a pause from before pause identities.
     */
    async function pauseAtAttentionWait(runId: string, pauseId: string | undefined) {
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'decide',
          kind: 'attention',
          form: 'select',
          options: [{ id: 'apply' }, { id: 'discard' }],
          ...(pauseId === undefined ? {} : { pauseId }),
          waitingSince: new Date().toISOString(),
          message: 'Apply the changes?',
        },
        { kind: 'started', stepName: 'decide' }
      );
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the wait is not in the queue');
      return item.ref;
    }

    /**
     * The ref of a start that a fire wrote and its preparation refused: an item on its own,
     * with no run behind it.
     */
    async function refusedStart(): Promise<string> {
      items += 1;
      const receiptId = crypto.randomUUID();
      await host.store.acceptStartReceipt({
        receipt: {
          id: receiptId,
          sourceInstanceId: 'source',
          deliveryId: null,
          contentDigest: receiptId,
          receivedAt: new Date().toISOString(),
          occurredAt: null,
          sourceActor: null,
          itemKey: `issue-${String(items)}`,
        },
        outcome: 'matched',
        bindings: [
          {
            bindingId: 'build',
            bindingRevision: null,
            hostId: 'host',
            runAsUserId: 'operator',
            resource: 'pool',
            capacity: 1,
            overlap: 'queue',
            launch: {
              cwd: host.home,
              workflowName: 'build',
              inputs: {},
              isolation: { kind: 'in-place' },
            },
          },
        ],
      });
      const identity = { receiptId, bindingId: 'build', ownerId: crypto.randomUUID() };
      if (!(await host.store.claimStartBindingPreparation(identity)))
        throw new Error('the start was not claimed');
      await host.store.failStartBindingPreparation({
        ...identity,
        error: 'launch_preparation_failed',
        refusal: 'no_default_provider',
      });
      return `refused:${receiptId}:build`;
    }

    const asked = (ref: string) => expect.objectContaining({ ref, message: ASK.question });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (code: AttentionRefusal['code'], fields: object = {}): SurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as AttentionRefusal,
    });

    test('an open ask reads, takes an answer once, and then refuses another or a withdrawal', async () => {
      const ref = await openAsk();
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: {
          item: expect.objectContaining({ ref, kind: 'ask', message: ASK.question }),
        },
      });
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual({
        ok: true,
        result: {
          ref,
          answered: 'ask',
          action: 'answer',
          unchanged: false,
          item: expect.objectContaining({ ref, message: ASK.question }),
          settled: true,
          nothingStarted: true,
          starts: [],
        },
      });
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual({
        ok: true,
        result: {
          ref,
          answered: 'ask',
          action: 'answer',
          unchanged: true,
          item: asked(ref),
          starts: [],
        },
      });
      expect(await call('attentionAnswer', { ref, choose: ['drop'] })).toEqual(
        refused('already_answered')
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(
        refused('item_closed', { closedAs: 'answered' })
      );
      expect(await call('attentionGet', { ref })).toEqual(
        refused('item_closed', { closedAs: 'answered' })
      );
    });

    /**
     * Start a step on the item of the ask `ref` names. Another workflow than the asking run's,
     * whose next run would replace the ask.
     */
    async function startStep(ref: string) {
      const ask = await host.store.getItemAsk(askIdOfRef(ref) ?? '');
      const run = await host.store.createWorkflowRun({
        workflow_name: 'deliver',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: (await host.store.getItem(ask?.itemId ?? ''))?.key,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run;
    }

    /** Complete a step with an outcome that ends its item. */
    const endItem = (step: { id: string }) =>
      host.store.completeWorkflowRun(step.id, { duration_ms: 1 }, undefined, {
        outcome: { kind: 'enum', value: 'close' },
        end: { reason: 'Nothing left to do', node: 'decide' },
      });

    test('an open ask whose item has an unreadable end reads as open and says the end did not read', async () => {
      const ref = await openAsk();
      const step = await startStep(ref);
      await endItem(step);
      const { getDatabase } = await import('../db/connection');
      const blank = "UPDATE remote_agent_item_ends SET reason = '' WHERE item_id = $1";
      await getDatabase().query(blank, [step.item_id]);
      const end = { type: 'degraded', reason: 'end_unreadable', endId: expect.any(String) };
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: { item: asked(ref), degraded: [end] },
      });
    });

    test('an open ask its item end hides reads as hidden, reads again once the item is opened, and takes an answer while hidden', async () => {
      const ref = await openAsk();
      const ending = await startStep(ref);
      await endItem(ending);
      expect(await call('attentionGet', { ref })).toEqual(
        refused('hidden_by_item_end', {
          end: expect.objectContaining({
            reason: 'Nothing left to do',
            via: 'engine',
            fromRun: { runId: ending.id, nodePath: 'decide' },
          }),
          item: asked(ref),
        })
      );

      const reopening = await startStep(ref);
      const result = { item: asked(ref) };
      expect(await call('attentionGet', { ref })).toEqual({ ok: true, result });

      await endItem(reopening);
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toMatchObject({ ok: true });
      expect(await call('attentionGet', { ref })).toEqual(
        refused('item_closed', { closedAs: 'answered' })
      );
    });

    test('an answer that does not fit the ask is refused and records nothing', async () => {
      const ref = await openAsk();
      expect(await call('attentionAnswer', { ref, choose: ['nope'] })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('attentionAnswer', { ref, choose: ['other'] })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('attentionGet', { ref })).toMatchObject({ ok: true });
    });

    test('an ask whose workflow closed `other` neither offers nor takes it, and can be withdrawn', async () => {
      const ref = await openAsk({ ...ASK, other: false });
      const read = await call('attentionGet', { ref });
      if (!read.ok) throw new Error('the ask did not read');
      const { item } = read.result as { item: { options: { id: string }[] } };
      expect(item.options.map(option => option.id)).toEqual(['keep', 'drop']);
      expect(item).not.toHaveProperty('other');
      const answer = await call('attentionAnswer', { ref, choose: ['other'], text: 'Split it' });
      expect(answer).toEqual(refused('answer_invalid'));
      // The refusal names what may be chosen instead.
      expect(answer).toMatchObject({
        refusal: { message: expect.stringMatching(/Declared options: keep, drop\./) },
      });
      expect(await call('attentionWithdraw', { ref })).toMatchObject({
        ok: true,
        result: { unchanged: false, settled: true },
      });
    });

    test('a withdrawn ask is closed to an answer, and a second withdrawal changes nothing', async () => {
      const ref = await openAsk();
      expect(await call('attentionWithdraw', { ref })).toEqual({
        ok: true,
        result: {
          ref,
          action: 'withdraw',
          unchanged: false,
          item: asked(ref),
          settled: true,
          nothingStarted: true,
          starts: [],
        },
      });
      expect(await call('attentionWithdraw', { ref })).toEqual({
        ok: true,
        result: { ref, action: 'withdraw', unchanged: true, item: asked(ref), starts: [] },
      });
      expect(await call('attentionAnswer', { ref, recommended: true })).toEqual(
        refused('item_closed', { closedAs: 'withdrawn' })
      );
      expect(await call('attentionGet', { ref })).toEqual(
        refused('item_closed', { closedAs: 'withdrawn' })
      );
    });

    test('a paused approval wait takes one option, is not withdrawn, and closes once answered', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtWait(runId, 'first');
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref, kind: 'ask' }) },
      });
      expect(await call('attentionAnswer', { ref, recommended: true })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('attentionAnswer', { ref, choose: ['approve', 'reject'] })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('attentionAnswer', { ref, choose: ['merge'] })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(refused('not_withdrawable'));
      expect(await call('attentionAnswer', { ref, choose: ['approve'] })).toEqual({
        ok: true,
        result: {
          ref,
          answered: 'run',
          action: 'answer',
          item: expect.objectContaining({ ref, kind: 'ask' }),
          runId,
          continuation: { kind: 'scheduled' },
        },
      });
      expect(await call('attentionGet', { ref })).toEqual(refused('item_closed'));
    });

    test('an attention wait records an answer by ref; one no host continues names the command that does', async () => {
      // A container run: no continuation host can restart its container.
      const runId = await runningRun('build');
      await host.store.updateWorkflowRun(runId, {
        metadata: { [CONTAINER_ISOLATION_MARKER.key]: CONTAINER_ISOLATION_MARKER.value },
      });
      const ref = await pauseAtAttentionWait(runId, 'decide-1');
      expect(await call('attentionAnswer', { ref, choose: ['apply'] })).toEqual({
        ok: true,
        result: {
          ref,
          answered: 'run',
          action: 'answer',
          item: expect.objectContaining({ ref, kind: 'ask' }),
          runId,
          continuation: {
            kind: 'not_continuable',
            resumeCommand: `archon workflow resume --run ${runId}`,
          },
        },
      });
      // The wait records the answer in its form, for the next node to read.
      expect((await host.store.getWorkflowRun(runId))?.metadata.wait).toMatchObject({
        answer: { decision: 'apply' },
      });
    });

    test('a pause that is over points to what its run asks now', async () => {
      const runId = await runningRun('ship');
      const first = await pauseAtWait(runId, 'first');
      await host.store.resumeWorkflowRun(runId);
      const second = await pauseAtWait(runId, 'second');
      expect(second).not.toBe(first);
      expect(await call('attentionGet', { ref: first })).toEqual(
        refused('item_moved', { movedTo: second })
      );
      expect(await call('attentionAnswer', { ref: first, choose: ['approve'] })).toEqual(
        refused('item_moved', { movedTo: second })
      );
      expect(await call('attentionWithdraw', { ref: first })).toEqual(
        refused('item_moved', { movedTo: second })
      );
      expect(await call('attentionLabel', { ref: first, set: { class: 'ci' } })).toEqual(
        refused('item_moved', { movedTo: second })
      );
    });

    // On the CLI the input is a `--data-file`: a ref in the JSON is the only way to name what is
    // answered, so a JSON answer without one is refused before anything is read or written.
    test('an answer that names no ref is refused and records nothing', async () => {
      const ref = await openAsk();
      expect(await call('attentionAnswer', { choose: ['keep'] })).toEqual(refused('input_invalid'));
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toMatchObject({
        ok: true,
        result: { answered: 'ask', unchanged: false },
      });
    });

    test('an input the operation schema refuses is input_invalid and records nothing', async () => {
      const ref = await openAsk();
      expect(await call('attentionAnswer', { ref, choose: ['keep'], recommended: true })).toEqual(
        refused('input_invalid')
      );
      expect(await call('attentionWithdraw', { ref: '' })).toEqual(refused('input_invalid'));
      // A misspelt key is refused, not dropped: the answer would lose its text.
      expect(await call('attentionAnswer', { ref, choose: ['keep'], txt: 'why' })).toEqual(
        refused('input_invalid')
      );
      expect(await call('attentionGet', { ref, extra: true })).toEqual(refused('input_invalid'));
      expect(await call('attentionGet', { ref })).toMatchObject({ ok: true });
    });

    /**
     * Run `move` inside the wait's answer, before it is recorded, then refuse the answer as
     * stale: the run left the pause between the read by ref and the write.
     */
    async function withWaitMovedDuringAnswer(
      move: () => Promise<void>,
      act: () => Promise<void>
    ): Promise<void> {
      const operations = host.deps.operations;
      const answer = operations.answerWorkflow;
      operations.answerWorkflow = async () => {
        await move();
        throw new StalePauseAnswerError('The run is no longer paused at the expected pause.');
      };
      try {
        await act();
      } finally {
        operations.answerWorkflow = answer;
      }
    }

    test('a wait that moves on while it is answered is reported where it went', async () => {
      const runId = await runningRun('ship');
      const first = await pauseAtWait(runId, 'first');
      let second = '';
      await withWaitMovedDuringAnswer(
        async () => {
          await host.store.resumeWorkflowRun(runId);
          second = await pauseAtWait(runId, 'second');
        },
        async () => {
          expect(await call('attentionAnswer', { ref: first, choose: ['approve'] })).toEqual(
            refused('item_moved', { movedTo: second })
          );
        }
      );
    });

    test('a question whose run was cancelled takes no answer, and the refusal names what works', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtAttentionWait(runId, 'first');
      const request = { at: '2026-12-07T04:00:00.000Z', by: null };
      const answer = async (command: string, kind: 'stopping' | 'owner_lost') =>
        expect(await call('attentionAnswer', { ref, choose: ['apply'] })).toEqual(
          refused('takes_no_answer', {
            message: expect.stringContaining(command),
            item: expect.objectContaining({ kind, ref: runId, stopRequested: request }),
          })
        );
      const owner = await startRunLiveOwner(runId);
      try {
        // The cancel lands between the read by ref and the write.
        await withWaitMovedDuringAnswer(
          async () => {
            await host.store.requestRunStop(runId, request);
          },
          () => answer(`archon workflow wait ${runId}`, 'stopping')
        );
        await answer(`archon workflow wait ${runId}`, 'stopping');
      } finally {
        await owner.close();
      }
      await answer(`archon workflow abandon --run ${runId}`, 'owner_lost');
      expect(await host.store.getWorkflowRun(runId)).toMatchObject({
        status: 'paused',
        metadata: { stop_requested: request },
      });
    });

    test('every ref on a run an older version paused at a removed gate reads its item, with the reason, and changes nothing', async () => {
      const runId = await runningRun('ship');
      const metadata = {
        approval: { nodeId: 'review', message: 'Ship it?', type: 'approval', pauseId: 'old-1' },
      };
      // Only an older binary writes this shape, so the row is written directly.
      const { getDatabase } = await import('../db/connection');
      const stored = async (): Promise<unknown> => {
        const run = await host.store.getWorkflowRun(runId);
        return { status: run?.status, metadata: run?.metadata };
      };
      await getDatabase().query(
        `UPDATE remote_agent_workflow_runs SET status = 'paused', metadata = $2 WHERE id = $1`,
        [runId, JSON.stringify(metadata)]
      );
      const before = await stored();
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      expect(item).toMatchObject({ kind: 'unreadable', reason: 'removed_approval_gate' });
      if (item === null || item === undefined) throw new Error('the run is not in the queue');
      // The ref a 0.19 notice handed out reads the same item: never as moved.
      for (const ref of [item.ref, `${runId}:legacy:review`, `${runId}:old-1`]) {
        expect(await call('attentionGet', { ref })).toEqual({ ok: true, result: { item } });
        expect(await call('attentionAnswer', { ref, choose: ['approve'] })).toEqual(
          refused('takes_no_answer', { item })
        );
        expect(await call('attentionWithdraw', { ref })).toEqual(
          refused('takes_no_answer', { item })
        );
        expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
          refused('takes_no_answer', { item })
        );
        expect(await call('waitSignal', { ref })).toEqual(
          refused('not_event_wait', {
            message: expect.stringContaining(
              `takes only abandon: it was paused by an older version at an approval gate`
            ),
          })
        );
      }
      expect(await stored()).toEqual(before);
    });

    test('a wait whose run ends while it is answered is closed', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtWait(runId, 'first');
      await withWaitMovedDuringAnswer(
        async () => {
          await host.store.resumeWorkflowRun(runId);
          await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
        },
        async () => {
          expect(await call('attentionAnswer', { ref, choose: ['approve'] })).toEqual(
            refused('item_closed')
          );
        }
      );
    });

    test('a refused start no run holds reads, and refuses an answer or a withdrawal', async () => {
      const ref = await refusedStart();
      const item = expect.objectContaining({ ref, kind: 'refused_start' });
      expect(await call('attentionGet', { ref })).toEqual({ ok: true, result: { item } });
      expect(await call('attentionAnswer', { ref, recommended: true })).toEqual(
        refused('takes_no_answer', { item })
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(
        refused('takes_no_answer', { item })
      );
      expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
        refused('takes_no_answer', { item })
      );
    });

    test("an actor the run's rule refuses reads the item, and is refused an answer or a withdrawal", async () => {
      const ref = await openAsk();
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      // Every surface's caller is the operator; this run's rule refuses whoever asks.
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('answer', 'someone-else');
      };
      try {
        expect(await call('attentionGet', { ref })).toEqual({
          ok: true,
          result: { item: asked(ref) },
        });
        expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual(
          refused('not_permitted')
        );
        expect(await call('attentionWithdraw', { ref })).toEqual(refused('not_permitted'));
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await call('attentionGet', { ref })).toMatchObject({ ok: true });
    });

    test('an ask whose run was deleted reads, and is refused an answer or a withdrawal', async () => {
      const ref = await openAsk();
      const ask = await host.store.getItemAsk(askIdOfRef(ref) ?? '');
      // Deleting a run that left open asks is refused, so the row goes directly.
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [
        ask?.runId,
      ]);
      expect(await call('attentionGet', { ref })).toMatchObject({ ok: true });
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual(
        refused('run_deleted')
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(refused('run_deleted'));
    });

    test('a ref that names nothing is unknown to every operation', async () => {
      const ref = askItemRef('00000000-0000-4000-8000-000000000000');
      expect(await call('attentionGet', { ref })).toEqual(refused('unknown_ref'));
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual(
        refused('unknown_ref')
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(refused('unknown_ref'));
      const wait = 'no-such-run:pause-1';
      expect(await call('attentionLabel', { ref: wait, set: { class: 'ci' } })).toEqual(
        refused('unknown_ref')
      );
    });

    test('a closed undrained_start ref is refused as item_closed, not unknown_ref', async () => {
      const ref = undrainedStartRef('0a63be1c-4c53-44d3-9126-e6db59d126fd');
      expect(await call('attentionGet', { ref })).toEqual(refused('item_closed'));
      expect(await call('attentionAnswer', { ref, choose: ['keep'] })).toEqual(
        refused('item_closed')
      );
      expect(await call('attentionWithdraw', { ref })).toEqual(refused('item_closed'));
      expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
        refused('item_closed')
      );
    });

    test('an attention wait takes labels by its ref, and every read sees the same revision', async () => {
      const runId = await runningRun('build');
      const ref = await pauseAtAttentionWait(runId, 'decide-1');
      expect(await call('attentionLabel', { ref, set: { class: 'ci', urgency: 'high' } })).toEqual({
        ok: true,
        result: {
          ref,
          action: 'label',
          runId,
          revision: 2,
          labels: { class: 'ci', urgency: 'high' },
        },
      });
      expect(await call('attentionLabel', { ref, unset: ['urgency'] })).toEqual({
        ok: true,
        result: { ref, action: 'label', runId, revision: 3, labels: { class: 'ci' } },
      });
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref, revision: 3, labels: { class: 'ci' } }) },
      });
    });

    test('a label write the input schema refuses is input_invalid and writes nothing', async () => {
      const runId = await runningRun('build');
      const ref = await pauseAtAttentionWait(runId, 'decide-1');
      expect(await call('attentionLabel', { ref })).toEqual(refused('input_invalid'));
      expect(await call('attentionLabel', { ref, set: {}, unset: [] })).toEqual(
        refused('input_invalid')
      );
      expect(await call('attentionLabel', { ref, set: { ci: 'x' }, unset: ['ci'] })).toEqual(
        refused('input_invalid')
      );
      expect(await call('attentionLabel', { ref, set: { 'bad key': 'x' } })).toEqual(
        refused('input_invalid')
      );
      expect(await call('attentionLabel', { ref, unset: ['a=b'] })).toEqual(
        refused('input_invalid')
      );
      // An own `__proto__` key, as JSON carries it, refuses the whole write.
      const proto = JSON.parse('{"class":"ci","__proto__":"bad"}') as Record<string, string>;
      expect(await call('attentionLabel', { ref, set: proto })).toEqual(refused('input_invalid'));
      expect(
        await call('attentionLabel', { ref, set: { ci: 'x' }, occurrence: 'decide-1' })
      ).toEqual(refused('input_invalid'));
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref, revision: 1, labels: {} }) },
      });
    });

    test('only an open attention wait a run holds takes labels', async () => {
      const ask = await openAsk();
      expect(await call('attentionLabel', { ref: ask, set: { class: 'ci' } })).toEqual(
        refused('not_labelable')
      );
      // A wait an older version paused without a pause identity reads as its unreadable item.
      const legacy = await pauseAtAttentionWait(await runningRun('build'), undefined);
      expect(await call('attentionLabel', { ref: legacy, set: { class: 'ci' } })).toEqual(
        refused('takes_no_answer', {
          item: expect.objectContaining({ kind: 'unreadable', reason: 'wait_without_pause_id' }),
        })
      );

      const answered = await pauseAtAttentionWait(await runningRun('build'), 'decide-1');
      expect(await call('attentionAnswer', { ref: answered, choose: ['apply'] })).toMatchObject({
        ok: true,
      });
      expect(await call('attentionLabel', { ref: answered, set: { class: 'ci' } })).toEqual(
        refused('item_closed')
      );
    });

    test("an actor the run's rule refuses is refused a label write, and nothing is written", async () => {
      const ref = await pauseAtAttentionWait(await runningRun('build'), 'decide-1');
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('answer', 'someone-else');
      };
      try {
        expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
          refused('not_permitted')
        );
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await call('attentionGet', { ref })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref, revision: 1 }) },
      });
    });

    test("a blocked parent's ref takes no labels, and its sub-run's wait is unchanged", async () => {
      const parentId = await runningRun('fan');
      const child = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        parent_run_id: parentId,
      });
      await host.store.claimPendingWorkflowRun(child.id);
      const childRef = await pauseAtAttentionWait(child.id, 'decide-1');
      await host.store.pauseWorkflowRunForWait(
        parentId,
        {
          owner: 'node',
          nodeId: 'each',
          kind: 'children',
          pauseId: 'each-1',
          waitingSince: new Date().toISOString(),
          childRunIds: [child.id],
          unspawnedItems: 0,
        },
        { kind: 'started', stepName: 'each' }
      );
      const parentRef = `${parentId}:each-1`;
      expect(await call('attentionLabel', { ref: parentRef, set: { class: 'ci' } })).toEqual(
        refused('item_moved', { movedTo: childRef })
      );
      expect(await call('attentionGet', { ref: childRef })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref: childRef, revision: 1, labels: {} }) },
      });
    });

    test('a label write whose run is deleted before its permission is read is run_deleted', async () => {
      const runId = await runningRun('build');
      const ref = await pauseAtAttentionWait(runId, 'decide-1');
      const store = host.deps.queue.store;
      const read = store.getWorkflowRun;
      // Resolving the ref reads this run once; it goes before the permission check reads it.
      let reads = 0;
      store.getWorkflowRun = async id => {
        if (id === runId) reads += 1;
        if (id === runId && reads === 2) {
          const { getDatabase } = await import('../db/connection');
          await getDatabase().query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [id]);
        }
        return read.call(store, id);
      };
      try {
        expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
          refused('run_deleted')
        );
      } finally {
        store.getWorkflowRun = read;
      }
    });

    test('a label write whose run ends between the read and the write is closed', async () => {
      const runId = await runningRun('build');
      const ref = await pauseAtAttentionWait(runId, 'decide-1');
      const store = host.deps.queue.store;
      const write = store.labelAttentionWait;
      // The store's commit-time check finds no open wait, and the ref is read again.
      store.labelAttentionWait = async (id, labels) => {
        await host.store.resumeWorkflowRun(runId);
        await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
        return write.call(store, id, labels);
      };
      try {
        expect(await call('attentionLabel', { ref, set: { class: 'ci' } })).toEqual(
          refused('item_closed')
        );
      } finally {
        store.labelAttentionWait = write;
      }
    });
  });
}
