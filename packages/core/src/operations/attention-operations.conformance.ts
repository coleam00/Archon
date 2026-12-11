/**
 * One conformance suite for every surface of the attention operations. Each surface (core
 * called directly, the CLI, HTTP) runs the same fixtures through its own transport and must
 * return the same result, or the same refusal, for the same input.
 *
 * The suite writes its fixtures to the SQL store of `ARCHON_HOME`, which it points at a
 * scratch home before anything opens the database; a test file that runs it must be
 * `// @archon-test-isolated`, so the process has no other database open.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { askIdOfRef, askItemRef } from '@archon/workflows/attention-item-refs';
import { readAttentionQueueItem } from '@archon/workflows/attention-queue';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import { CONTAINER_ISOLATION_MARKER } from '@archon/workflows/schemas/run-metadata';
import type { ItemAsk } from '@archon/workflows/schemas/item-ask';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { AttentionItemDeps } from './attention-items';
import {
  attentionOperations,
  parseAttentionInput,
  type AttentionOperation,
  type AttentionOperationName,
  type AttentionRefusal,
  type AttentionRefusalCode,
} from './attention-operations';
import { RunActionForbiddenError } from './run-authorization';
import { StaleGateAnswerError } from './workflow-operations';

/** What a surface answered: the operation's result, or its refusal. */
export type AttentionSurfaceOutcome =
  | { ok: true; result: unknown }
  | { ok: false; refusal: AttentionRefusal };

/** A surface under test: it carries `input` to operation `op` through its own transport. */
export interface AttentionSurface {
  call(
    op: AttentionOperationName,
    input: Record<string, unknown>
  ): Promise<AttentionSurfaceOutcome>;
}

/** The install a surface acts on: the deps of the operations, and the store behind them. */
export interface AttentionConformanceHost {
  deps: AttentionItemDeps;
  store: IWorkflowStore;
}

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

/**
 * Run the suite against the surface `connect` builds over each fixture's install. `surface`
 * names it in the test titles.
 */
export function runAttentionConformance(
  surface: string,
  connect: (host: AttentionConformanceHost) => AttentionSurface | Promise<AttentionSurface>
): void {
  describe(`attention operations through ${surface}`, () => {
    let home: string;
    let host: AttentionConformanceHost;
    let codebaseId: string;
    let call: AttentionSurface['call'];

    beforeAll(async () => {
      home = await mkdtemp(join(tmpdir(), 'archon-attention-conformance-'));
      process.env.ARCHON_HOME = home;
      process.env.DATABASE_URL = '';
      // Loaded only now, so the database they open is the scratch home's.
      const { attentionQueueSource } = await import('./attention-queue');
      const { createSqlWorkflowOperations, createWorkflowHostStore } = await import(
        '../workflows/sql-host'
      );
      const { createWorkflowStore } = await import('../workflows/store-adapter');
      const { createCodebase } = await import('../db/codebases');
      const store = createWorkflowStore();
      const records = createWorkflowHostStore();
      codebaseId = (await createCodebase({ name: 'conformance', default_cwd: home })).id;
      host = {
        store,
        deps: {
          queue: attentionQueueSource(store, records.isolation),
          operations: createSqlWorkflowOperations(store, records),
        },
      };
      const connected = await connect(host);
      // Through JSON, so every surface is compared as it would be read on the wire.
      call = async (op, input) =>
        JSON.parse(JSON.stringify(await connected.call(op, input))) as AttentionSurfaceOutcome;
    });

    afterAll(async () => {
      const { closeDatabase } = await import('../db/connection');
      await closeDatabase();
      await removeTempTree(home);
    });

    let items = 0;
    /** A run on a fresh item, claimed so it can pause or complete. */
    async function runningRun(workflow: string): Promise<string> {
      items += 1;
      const run = await host.store.createWorkflowRun({
        workflow_name: workflow,
        user_message: '',
        codebase_id: codebaseId,
        item_key: `issue-${String(items)}`,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }

    /** The ref of the one ask a completed run left. */
    async function openAsk(): Promise<string> {
      const runId = await runningRun('plan');
      await host.store.completeWorkflowRun(runId, { duration_ms: 1 }, undefined, { asks: [ASK] });
      const ask = (await host.store.listOpenItemAsks()).find(
        entry => !isAttentionDegraded(entry) && entry.runId === runId
      );
      if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
      return askItemRef(ask.id);
    }

    /** Pause `runId` at a gate and return the ref the queue lists it under. */
    async function pauseAtGate(runId: string, pauseId: string): Promise<string> {
      await host.store.pauseWorkflowRun(runId, {
        nodeId: 'review',
        message: 'Ship it?',
        type: 'approval',
        pauseId,
      });
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the gate is not in the queue');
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
              cwd: home,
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
        retryable: false,
        refusal: 'no_default_provider',
      });
      return `refused:${receiptId}:build`;
    }

    const asked = (ref: string) => expect.objectContaining({ ref, message: ASK.question });

    // The message is prose for whoever reads it, so only its presence is compared.
    const refused = (
      code: AttentionRefusal['code'],
      fields: object = {}
    ): AttentionSurfaceOutcome => ({
      ok: false,
      refusal: { code, message: expect.any(String), ...fields } as AttentionRefusal,
    });

    test('an open ask reads, takes an answer once, and then refuses another or a withdrawal', async () => {
      const ref = await openAsk();
      expect(await call('get', { ref })).toEqual({
        ok: true,
        result: {
          item: expect.objectContaining({ ref, kind: 'attention', message: ASK.question }),
        },
      });
      expect(await call('answer', { ref, choose: ['keep'] })).toEqual({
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
      expect(await call('answer', { ref, choose: ['keep'] })).toEqual({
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
      expect(await call('answer', { ref, choose: ['drop'] })).toEqual(refused('already_answered'));
      expect(await call('withdraw', { ref })).toEqual(
        refused('item_closed', { closedAs: 'answered' })
      );
      expect(await call('get', { ref })).toEqual(refused('item_closed', { closedAs: 'answered' }));
    });

    test('an answer that does not fit the ask is refused and records nothing', async () => {
      const ref = await openAsk();
      expect(await call('answer', { ref, choose: ['nope'] })).toEqual(refused('answer_invalid'));
      expect(await call('answer', { ref, choose: ['other'] })).toEqual(refused('answer_invalid'));
      expect(await call('get', { ref })).toMatchObject({ ok: true });
    });

    test('a withdrawn ask is closed to an answer, and a second withdrawal changes nothing', async () => {
      const ref = await openAsk();
      expect(await call('withdraw', { ref })).toEqual({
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
      expect(await call('withdraw', { ref })).toEqual({
        ok: true,
        result: { ref, action: 'withdraw', unchanged: true, item: asked(ref), starts: [] },
      });
      expect(await call('answer', { ref, recommended: true })).toEqual(
        refused('item_closed', { closedAs: 'withdrawn' })
      );
      expect(await call('get', { ref })).toEqual(refused('item_closed', { closedAs: 'withdrawn' }));
    });

    test('a paused gate takes one decision, is not withdrawn, and closes once decided', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtGate(runId, 'first');
      expect(await call('get', { ref })).toEqual({
        ok: true,
        result: { item: expect.objectContaining({ ref, kind: 'awaiting_response' }) },
      });
      expect(await call('answer', { ref, recommended: true })).toEqual(refused('answer_invalid'));
      expect(await call('answer', { ref, choose: ['approve', 'reject'] })).toEqual(
        refused('answer_invalid')
      );
      expect(await call('answer', { ref, choose: ['merge'] })).toEqual(refused('answer_invalid'));
      expect(await call('withdraw', { ref })).toEqual(refused('not_withdrawable'));
      expect(await call('answer', { ref, choose: ['approve'] })).toEqual({
        ok: true,
        result: {
          ref,
          answered: 'run',
          action: 'answer',
          item: expect.objectContaining({ ref, kind: 'awaiting_response' }),
          runId,
          continues: expect.any(Boolean),
          cancelled: false,
        },
      });
      expect(await call('get', { ref })).toEqual(refused('item_closed'));
    });

    test('an attention wait records an answer by ref; one no host continues names the command that does', async () => {
      // A container run: no continuation host can restart its container.
      const runId = await runningRun('build');
      await host.store.updateWorkflowRun(runId, {
        metadata: { [CONTAINER_ISOLATION_MARKER.key]: CONTAINER_ISOLATION_MARKER.value },
      });
      await host.store.pauseWorkflowRunForWait(
        runId,
        {
          owner: 'node',
          nodeId: 'decide',
          kind: 'attention',
          form: 'select',
          options: [{ id: 'apply' }, { id: 'discard' }],
          pauseId: 'decide-1',
          waitingSince: new Date().toISOString(),
          message: 'Apply the changes?',
        },
        { kind: 'started', stepName: 'decide' }
      );
      const item = await readAttentionQueueItem(host.deps.queue, runId);
      if (item === null || item === undefined) throw new Error('the wait is not in the queue');
      expect(await call('answer', { ref: item.ref, choose: ['apply'] })).toEqual({
        ok: true,
        result: {
          ref: item.ref,
          answered: 'run',
          action: 'answer',
          item: expect.objectContaining({ ref: item.ref, kind: 'attention' }),
          runId,
          continues: false,
          cancelled: false,
          resumeCommand: `archon workflow resume ${runId}`,
        },
      });
      // The wait records the answer in its form, for the next node to read.
      expect((await host.store.getWorkflowRun(runId))?.metadata.wait).toMatchObject({
        answer: { decision: 'apply' },
      });
    });

    test('a pause that is over points to what its run asks now', async () => {
      const runId = await runningRun('ship');
      const first = await pauseAtGate(runId, 'first');
      await host.store.resumeWorkflowRun(runId);
      const second = await pauseAtGate(runId, 'second');
      expect(second).not.toBe(first);
      expect(await call('get', { ref: first })).toEqual(refused('item_moved', { movedTo: second }));
      expect(await call('answer', { ref: first, choose: ['approve'] })).toEqual(
        refused('item_moved', { movedTo: second })
      );
      expect(await call('withdraw', { ref: first })).toEqual(
        refused('item_moved', { movedTo: second })
      );
    });

    test('an input the operation schema refuses is input_invalid and records nothing', async () => {
      const ref = await openAsk();
      expect(await call('answer', { ref, choose: ['keep'], recommended: true })).toEqual(
        refused('input_invalid')
      );
      expect(await call('answer', { choose: ['keep'] })).toEqual(refused('input_invalid'));
      expect(await call('withdraw', { ref: '' })).toEqual(refused('input_invalid'));
      // A misspelt key is refused, not dropped: the answer would lose its text.
      expect(await call('answer', { ref, choose: ['keep'], txt: 'why' })).toEqual(
        refused('input_invalid')
      );
      expect(await call('get', { ref, extra: true })).toEqual(refused('input_invalid'));
      expect(await call('get', { ref })).toMatchObject({ ok: true });
    });

    /**
     * Run `move` inside the gate's answer, before it is recorded, then refuse the answer as
     * stale: the run left the pause between the read by ref and the write.
     */
    async function withGateMovedDuringAnswer(
      move: () => Promise<void>,
      act: () => Promise<void>
    ): Promise<void> {
      const operations = host.deps.operations;
      const respond = operations.respondToWorkflow;
      operations.respondToWorkflow = async () => {
        await move();
        throw new StaleGateAnswerError('The run is no longer paused at the expected gate.');
      };
      try {
        await act();
      } finally {
        operations.respondToWorkflow = respond;
      }
    }

    test('a gate that moves on while it is answered is reported where it went', async () => {
      const runId = await runningRun('ship');
      const first = await pauseAtGate(runId, 'first');
      let second = '';
      await withGateMovedDuringAnswer(
        async () => {
          await host.store.resumeWorkflowRun(runId);
          second = await pauseAtGate(runId, 'second');
        },
        async () => {
          expect(await call('answer', { ref: first, choose: ['approve'] })).toEqual(
            refused('item_moved', { movedTo: second })
          );
        }
      );
    });

    test('a gate reject whose cleanup fails is cancelled and reports what was left', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtGate(runId, 'first');
      const operations = host.deps.operations;
      const respond = operations.respondToWorkflow;
      // The cancellation's cleanup is the host's; this one reports a leftover it could not remove.
      operations.respondToWorkflow = async (...args) => ({
        ...(await respond(...args)),
        cleanupWarnings: ['container archon-1 was not removed'],
      });
      try {
        expect(await call('answer', { ref, choose: ['reject'] })).toMatchObject({
          ok: true,
          result: { cancelled: true, cleanupWarnings: ['container archon-1 was not removed'] },
        });
      } finally {
        operations.respondToWorkflow = respond;
      }
    });

    test('a gate whose run ends while it is answered is closed', async () => {
      const runId = await runningRun('ship');
      const ref = await pauseAtGate(runId, 'first');
      await withGateMovedDuringAnswer(
        async () => {
          await host.store.resumeWorkflowRun(runId);
          await host.store.completeWorkflowRun(runId, { duration_ms: 1 });
        },
        async () => {
          expect(await call('answer', { ref, choose: ['approve'] })).toEqual(
            refused('item_closed')
          );
        }
      );
    });

    test('a refused start no run holds reads, and refuses an answer or a withdrawal', async () => {
      const ref = await refusedStart();
      const item = expect.objectContaining({ ref, kind: 'refused_start' });
      expect(await call('get', { ref })).toEqual({ ok: true, result: { item } });
      expect(await call('answer', { ref, recommended: true })).toEqual(
        refused('takes_no_answer', { item })
      );
      expect(await call('withdraw', { ref })).toEqual(refused('takes_no_answer', { item }));
    });

    test("an actor the run's rule refuses reads the item, and is refused an answer or a withdrawal", async () => {
      const ref = await openAsk();
      const operations = host.deps.operations;
      const allowed = operations.assertRunActionAllowed;
      // Every surface's caller is the operator; this run's rule refuses whoever asks.
      operations.assertRunActionAllowed = async () => {
        throw new RunActionForbiddenError('respond', 'someone-else');
      };
      try {
        expect(await call('get', { ref })).toEqual({ ok: true, result: { item: asked(ref) } });
        expect(await call('answer', { ref, choose: ['keep'] })).toEqual(refused('not_permitted'));
        expect(await call('withdraw', { ref })).toEqual(refused('not_permitted'));
      } finally {
        operations.assertRunActionAllowed = allowed;
      }
      expect(await call('get', { ref })).toMatchObject({ ok: true });
    });

    test('an ask whose run was deleted reads, and is refused an answer or a withdrawal', async () => {
      const ref = await openAsk();
      const ask = await host.store.getItemAsk(askIdOfRef(ref) ?? '');
      // Deleting a run that left open asks is refused, so the row goes directly.
      const { getDatabase } = await import('../db/connection');
      await getDatabase().query('DELETE FROM remote_agent_workflow_runs WHERE id = $1', [
        ask?.runId,
      ]);
      expect(await call('get', { ref })).toMatchObject({ ok: true });
      expect(await call('answer', { ref, choose: ['keep'] })).toEqual(refused('run_deleted'));
      expect(await call('withdraw', { ref })).toEqual(refused('run_deleted'));
    });

    test('a ref that names nothing is unknown to every operation', async () => {
      const ref = askItemRef('00000000-0000-4000-8000-000000000000');
      expect(await call('get', { ref })).toEqual(refused('unknown_ref'));
      expect(await call('answer', { ref, choose: ['keep'] })).toEqual(refused('unknown_ref'));
      expect(await call('withdraw', { ref })).toEqual(refused('unknown_ref'));
    });
  });
}

/** The core operations called directly: the surface every other one translates. */
export async function callAttentionOperation(
  deps: AttentionItemDeps,
  op: AttentionOperationName,
  raw: Record<string, unknown>
): Promise<AttentionSurfaceOutcome> {
  const actor = { kind: 'operator' } as const;
  const via = 'conformance';
  const run = async <Input, Result, Code extends AttentionRefusalCode>(
    operation: AttentionOperation<string, Input, Result, Code>
  ): Promise<AttentionSurfaceOutcome> => {
    const parsed = parseAttentionInput(operation, raw);
    if (!parsed.ok) return parsed;
    const outcome = await operation.run(deps, parsed.input, actor, via);
    return outcome.ok
      ? { ok: true, result: outcome.result }
      : { ok: false, refusal: outcome.refusal };
  };
  const { get, answer, withdraw } = attentionOperations;
  return op === 'get' ? run(get) : op === 'answer' ? run(answer) : run(withdraw);
}
