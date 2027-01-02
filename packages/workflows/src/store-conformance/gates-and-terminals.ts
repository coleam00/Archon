import { beforeEach, describe, expect, test } from 'bun:test';
import {
  FAN_OUT_CANCEL_REASONS,
  executionClaim,
  type IWorkflowStore,
  type NodeStateEventInput,
  type RunEndUsage,
  WorkflowNotResumableError,
  WorkflowRunStateError,
} from '../store';
import { TERMINAL_WORKFLOW_STATUSES, isTerminalRunStatus } from '../schemas/workflow-run';
import { terminalRecordSchema } from '../schemas/terminal-record';
import { parseRunUsage } from '../schemas/run-usage';
import { subrunSummaryMetadata } from '../schemas/run-metadata';
import { childOutcomeFromRun } from '../dag/child-run';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  CONFORMANCE_CONVERSATION_ID,
  create,
  pauseAtAttention,
  running,
  types,
  rejection,
} from './fixtures';
import { describeExecutionFailureConformance } from './failure';

export function describeGatesAndTerminalsConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('terminal writes', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    test.each([
      ['a boolean', { kind: 'boolean', value: 'failed' }, undefined, 'failed', 'failed'],
      ['an enum', { kind: 'enum', value: 'built' }, { node_counts: { total: 1 } }, null, 'built'],
      ['no', undefined, { node_counts: { total: 1 } }, null, null],
    ] as const)(
      'completion writes %s outcome in the write that completes the run, and its terminal record (#5660)',
      async (_label, outcome, metadata, legacy, completed) => {
        const run = await running(store);
        await store.completeWorkflowRun(
          run.id,
          { duration_ms: 1 },
          metadata,
          outcome === undefined ? undefined : { outcome }
        );
        expect(await store.getWorkflowRun(run.id)).toMatchObject({
          status: 'completed',
          outcome: legacy,
          completed_outcome: completed,
        });
        const [event] = await store.listWorkflowEvents(run.id);
        expect(terminalRecordSchema.parse(event?.data.terminal_record)).toMatchObject({
          outcome: legacy,
          completed_outcome: completed,
        });
      }
    );
    test.each([
      ['null', null],
      ['false', false],
      ['0', 0],
      ['an object with a null field', { a: null }],
      ['a string', 'x'],
    ] as const)("a child's %s result reads back as the same typed value", async (_label, value) => {
      const parent = await running(store);
      const child = await running(store, { parent_run_id: parent.id });
      await store.completeWorkflowRun(
        child.id,
        { duration_ms: 1 },
        { summary: JSON.stringify(value), ...subrunSummaryMetadata(value) }
      );
      const read = await store.getWorkflowRun(child.id);
      if (!read) throw new Error('child run not found');
      expect(childOutcomeFromRun(read).structuredOutput).toStrictEqual(value);
    });
    test.each(['complete', 'fail', 'cancel', 'fan-out'] as const)(
      '%s writes one terminal record and reports only a winning commit',
      async mode => {
        const run = await running(store);
        const write = (): ReturnType<
          IWorkflowStore['completeWorkflowRun' | 'failWorkflowRun' | 'cancelWorkflowRun']
        > =>
          mode === 'complete'
            ? store.completeWorkflowRun(run.id, { duration_ms: 5 })
            : mode === 'fail'
              ? store.failWorkflowRun(run.id, 'failed')
              : mode === 'cancel'
                ? store.cancelWorkflowRun(run.id)
                : store.cancelFanOutRun(run.id, 'fan_out_sibling');
        const results = await Promise.allSettled(Array.from({ length: 8 }, write));
        if (mode === 'complete') {
          expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
          expect(results.filter(result => result.status === 'rejected')).toHaveLength(7);
        } else {
          for (const result of results) expect(result.status).toBe('fulfilled');
          const won = results.filter(
            result =>
              result.status === 'fulfilled' &&
              ('failed' in result.value
                ? result.value.failed
                : 'cancelled' in result.value && result.value.cancelled)
          );
          expect(won).toHaveLength(1);
        }
        const events = await store.listWorkflowEvents(run.id);
        expect(events).toHaveLength(1);
        const status = mode === 'complete' ? 'completed' : mode === 'fail' ? 'failed' : 'cancelled';
        expect(events[0]?.event_type).toBe(`workflow_${status}`);
        expect(terminalRecordSchema.parse(events[0]?.data.terminal_record)).toMatchObject({
          run_id: run.id,
          status,
        });
        expect(harness.terminalReports()).toEqual([run.id]);
      }
    );
    test.each(['complete', 'fail', 'cancel', 'fan-out', 'reset'] as const)(
      '%s publishes terminal status together with its event, and records when the run ended',
      async mode => {
        const run = await running(store, {
          origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
        });
        if (mode === 'reset') await pauseAtAttention(store, run.id);
        const writers: Record<typeof mode, () => Promise<unknown>> = {
          complete: () => store.completeWorkflowRun(run.id, { duration_ms: 1 }),
          fail: () => store.failWorkflowRun(run.id, 'failed'),
          cancel: () => store.cancelWorkflowRun(run.id),
          'fan-out': () => store.cancelFanOutRun(run.id, 'fan_out_sibling'),
          reset: () => store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID),
        };
        let settled = false;
        const pending = writers[mode]().finally(() => {
          settled = true;
        });
        try {
          do {
            // Bracket the row read so a commit between port reads cannot look non-atomic.
            const priorEvents = await store.listWorkflowEvents(run.id);
            const observed = await store.getWorkflowRun(run.id);
            const events = await store.listWorkflowEvents(run.id);
            for (const status of TERMINAL_WORKFLOW_STATUSES) {
              if (priorEvents.some(event => event.event_type === `workflow_${status}`))
                expect(observed?.status).toBe(status);
            }
            if (observed && isTerminalRunStatus(observed.status)) {
              const terminal = events.find(
                event => event.event_type === `workflow_${observed.status}`
              );
              expect(terminal).toBeDefined();
              expect(terminalRecordSchema.parse(terminal?.data.terminal_record).status).toBe(
                observed.status
              );
            }
            if (!settled) await new Promise<void>(resolve => setImmediate(resolve));
          } while (!settled);
        } finally {
          await pending;
        }
        // Cleanup and run-file retention age an ended run by `completed_at`.
        expect((await store.getWorkflowRun(run.id))?.completed_at).toBeInstanceOf(Date);
        expect(
          (await types(store, run.id)).filter(type =>
            TERMINAL_WORKFLOW_STATUSES.some(status => type === `workflow_${status}`)
          )
        ).toHaveLength(1);
      }
    );
    test('a racing resume follows the failure event when it succeeds', async () => {
      const run = await running(store);
      const pending = store.failWorkflowRun(run.id, 'failed');
      try {
        await store.getWorkflowRun(run.id);
        await store.listWorkflowEvents(run.id);
        const resumed = await Promise.allSettled([store.resumeWorkflowRun(run.id)]);
        if (resumed[0]?.status === 'fulfilled') {
          const ordered = await types(store, run.id);
          expect(ordered.indexOf('workflow_failed')).toBeGreaterThanOrEqual(0);
          expect(ordered.indexOf('workflow_resumed')).toBeGreaterThan(
            ordered.indexOf('workflow_failed')
          );
        }
      } finally {
        await pending;
      }
    });
    test.each([...TERMINAL_WORKFLOW_STATUSES])(
      'failure acknowledges an already %s run without another terminal write',
      async status => {
        const run = await running(store);
        if (status === 'completed') await store.completeWorkflowRun(run.id, { duration_ms: 1 });
        else if (status === 'failed') await store.failWorkflowRun(run.id, 'first failure');
        else await store.cancelWorkflowRun(run.id);
        const before = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        const reports = harness.terminalReports();

        expect(
          await store.failWorkflowRun(run.id, 'late failure', { exitReason: 'node_error' })
        ).toEqual({ failed: false });

        expect(await store.getWorkflowRun(run.id)).toEqual(before);
        expect(await store.listWorkflowEvents(run.id)).toEqual(events);
        expect(harness.terminalReports()).toEqual(reports);
      }
    );
    describeExecutionFailureConformance(getHarness);
    test.each([
      ['complete', id => store.completeWorkflowRun(id, { duration_ms: 0 })],
      ['fail', id => store.failWorkflowRun(id, 'failure')],
      ['update', id => store.updateWorkflowRun(id, { metadata: { a: 1 } })],
      ['resume', id => store.resumeWorkflowRun(id)],
      ['recover', id => store.recoverCancelledFanOutRun(id)],
      ['pause', id => pauseAtAttention(store, id)],
    ] satisfies [string, (id: string) => Promise<unknown>][])(
      '%s refuses a missing run by type',
      async (_name, write) => {
        const missing = crypto.randomUUID();
        const refusal = await rejection(write(missing));
        expect(refusal).toBeInstanceOf(WorkflowRunStateError);
        expect(refusal).toMatchObject({ runId: missing });
      }
    );
    test('terminal writer start-state predicates preserve losers', async () => {
      const pending = await create(store);
      expect(
        await rejection(store.completeWorkflowRun(pending.id, { duration_ms: 0 }))
      ).toBeInstanceOf(WorkflowRunStateError);
      expect(await types(store, pending.id)).toEqual([]);
      expect(await store.failWorkflowRun(pending.id, 'setup failed')).toEqual({ failed: true });
      expect(await store.cancelWorkflowRun(pending.id)).toEqual({ cancelled: true });
      const paused = await running(store);
      await pauseAtAttention(store, paused.id);
      expect(await rejection(store.failWorkflowRun(paused.id, 'bad'))).toBeInstanceOf(
        WorkflowRunStateError
      );
      expect(await types(store, paused.id)).toEqual(['wait_started']);
      expect(await store.cancelWorkflowRun(paused.id)).toEqual({ cancelled: true });
      const completed = await running(store);
      await store.completeWorkflowRun(completed.id, { duration_ms: 1 });
      expect(await store.cancelWorkflowRun(completed.id)).toEqual({ cancelled: false });
      expect(await store.cancelFanOutRun(completed.id, 'fan_out_orphan')).toEqual({
        cancelled: false,
      });
      expect(harness.terminalReports()).toEqual([pending.id, pending.id, paused.id, completed.id]);
    });
    test('a cancel under a claim ends only the execution that was read', async () => {
      const run = await running(store);
      await store.failWorkflowRun(run.id, 'interrupted');
      const { metadata } = await store.resumeWorkflowRun(run.id);
      const before = await store.getWorkflowRun(run.id);
      const events = await store.listWorkflowEvents(run.id);
      const cancel = (expectedExecutionClaim: string | null, id = run.id) =>
        store.cancelWorkflowRun(id, { cancel_reason: 'operator' }, { expectedExecutionClaim });
      for (const stale of [null, 'stale'])
        expect(await cancel(stale)).toEqual({ cancelled: false });
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
      expect(await store.listWorkflowEvents(run.id)).toEqual(events);

      expect(await cancel(executionClaim(metadata))).toEqual({ cancelled: true });
      expect(await cancel(null, (await running(store)).id)).toEqual({ cancelled: true });
    });
    const haltNode = { step_name: 'review.stop', reason: 'rejected on purpose' } as const;
    const cancelledByNode = async (id: string) =>
      (await store.getWorkflowRun(id))?.metadata.cancelled_by_node;
    const stopCompleted = (id: string): NodeStateEventInput => ({
      workflow_run_id: id,
      event_type: 'node_completed',
      step_name: 'review.stop',
      data: { node_output: '' },
    });
    test('a winning cancel node records which node ended the run and why, and keeps the rest of its metadata', async () => {
      const run = await running(store, { metadata: { seeded: 'kept' } });
      await store.cancelWorkflowRun(run.id, { ...haltNode, cancel_reason: 'halt_node' });
      expect(await cancelledByNode(run.id)).toEqual({
        node_id: 'review.stop',
        reason: 'rejected on purpose',
      });
      expect((await store.getWorkflowRun(run.id))?.metadata.seeded).toBe('kept');
    });
    test('a winning cancel node commits its completion before the terminal event, records when the run ended, and the terminal record shows it finished', async () => {
      const run = await running(store);
      const nodeEvent = stopCompleted(run.id);
      expect(
        await store.cancelWorkflowRun(
          run.id,
          { ...haltNode, cancel_reason: 'halt_node' },
          { nodeEvent }
        )
      ).toEqual({ cancelled: true, nodeEvent });
      expect((await store.getWorkflowRun(run.id))?.completed_at).toBeInstanceOf(Date);
      const events = await store.listWorkflowEvents(run.id);
      expect(events.map(event => event.event_type)).toEqual([
        'node_completed',
        'workflow_cancelled',
      ]);
      expect(events[1]).toMatchObject({
        step_name: 'review.stop',
        data: { reason: 'rejected on purpose', cancel_reason: 'halt_node' },
      });
      const { nodes } = terminalRecordSchema.parse(events[1]?.data.terminal_record);
      expect(nodes.find(node => node.node_id === 'review.stop')?.state).toBe('completed');
    });
    test('an operator cancel records no cancelling node', async () => {
      const run = await running(store);
      await store.cancelWorkflowRun(run.id, {
        reason: 'stopped by hand',
        cancel_reason: 'operator',
      });
      expect(await cancelledByNode(run.id)).toBeUndefined();
    });
    test('a reject an older version wrote at an approval gate records no cancelling node', async () => {
      const run = await running(store);
      await store.cancelWorkflowRun(run.id, {
        step_name: 'review',
        reason: 'max_attempts (3) exhausted',
        cancel_reason: 'approval_rejected',
      });
      expect(await cancelledByNode(run.id)).toBeUndefined();
    });
    test('a cancel node on a run another writer failed records no cancelling node and no completion', async () => {
      const run = await running(store);
      await store.failWorkflowRun(run.id, 'outcome unknown', { exitReason: 'outcome_unknown' });
      expect(
        await store.cancelWorkflowRun(
          run.id,
          { ...haltNode, cancel_reason: 'halt_node' },
          { nodeEvent: stopCompleted(run.id) }
        )
      ).toEqual({ cancelled: true });
      expect((await store.getWorkflowRun(run.id))?.status).toBe('cancelled');
      expect(await cancelledByNode(run.id)).toBeUndefined();
      expect(await types(store, run.id)).not.toContain('node_completed');
    });
    test('a cancel node on a run already cancelled records nothing', async () => {
      const run = await running(store);
      await store.cancelWorkflowRun(run.id);
      expect(
        await store.cancelWorkflowRun(
          run.id,
          { ...haltNode, cancel_reason: 'halt_node' },
          { nodeEvent: stopCompleted(run.id) }
        )
      ).toEqual({ cancelled: false });
      expect(await cancelledByNode(run.id)).toBeUndefined();
      expect(await types(store, run.id)).toEqual(['workflow_cancelled']);
    });
    test.each(['operator', 'fan_out'] as const)(
      '%s cancellation preserves settled runs and cancels eligible runs',
      async mode => {
        const cancel = (id: string) =>
          mode === 'operator'
            ? store.cancelWorkflowRun(id)
            : store.cancelFanOutRun(id, 'fan_out_orphan');
        for (const status of [
          'pending',
          'running',
          'paused',
          'failed',
          'completed',
          'cancelled',
        ] as const) {
          const run = await create(store);
          if (status === 'completed') {
            await store.updateWorkflowRun(run.id, { status: 'running' });
            await store.completeWorkflowRun(run.id, { duration_ms: 1 });
          } else if (status === 'failed') await store.failWorkflowRun(run.id, 'failure');
          else if (status === 'cancelled') await store.cancelWorkflowRun(run.id);
          else if (status !== 'pending') await store.updateWorkflowRun(run.id, { status });
          const before = await store.getWorkflowRun(run.id);
          const events = await store.listWorkflowEvents(run.id);
          const reports = harness.terminalReports();
          const settled = status === 'completed' || status === 'cancelled';
          expect(await cancel(run.id)).toEqual({ cancelled: !settled });
          if (settled) {
            expect(await store.getWorkflowRun(run.id)).toEqual(before);
            expect(await store.listWorkflowEvents(run.id)).toEqual(events);
            expect(harness.terminalReports()).toEqual(reports);
          } else {
            expect((await store.getWorkflowRun(run.id))?.status).toBe('cancelled');
            expect((await store.listWorkflowEvents(run.id)).at(-1)?.event_type).toBe(
              'workflow_cancelled'
            );
          }
        }
        expect(await cancel(crypto.randomUUID())).toEqual({ cancelled: false });
      }
    );
    test('fan-out recovery retracts only engine cancellations', async () => {
      for (const reason of FAN_OUT_CANCEL_REASONS) {
        const recovered = await running(store);
        const release = {
          claimId: executionClaim((await store.getWorkflowRun(recovered.id))?.metadata ?? {}),
          nodeId: 'check',
          error: 'EACCES',
          retryAt: new Date().toISOString(),
        };
        const creation = new Date('2020-01-01');
        await harness.backdate(recovered.id, { started_at: creation });
        await store.cancelFanOutRun(recovered.id, reason);
        const results = await Promise.allSettled(
          Array.from({ length: 8 }, () => store.recoverCancelledFanOutRun(recovered.id))
        );
        expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
        expect(await store.releaseRunForUnreadableSource(recovered.id, release)).toEqual({
          released: false,
        });
        const resumed = await store.getWorkflowRun(recovered.id);
        expect(resumed?.status).toBe('running');
        expect(resumed?.started_at).toEqual(creation);
        expect(resumed?.active_phase_started_at?.getTime()).toBeGreaterThan(creation.getTime());
        expect(await types(store, recovered.id)).toEqual(['workflow_resumed']);
        expect(
          await store.releaseRunForUnreadableSource(recovered.id, {
            ...release,
            claimId: executionClaim(resumed?.metadata ?? {}),
          })
        ).toEqual({ released: true });
        expect(await types(store, recovered.id)).toEqual(['workflow_resumed', 'source_released']);
      }
      const run = await running(store);
      await store.cancelFanOutRun(run.id, 'fan_out_orphan');
      expect((await store.recoverCancelledFanOutRun(run.id)).status).toBe('running');
      await store.cancelWorkflowRun(run.id);
      expect(await rejection(store.recoverCancelledFanOutRun(run.id))).toBeInstanceOf(
        WorkflowRunStateError
      );
      expect(await types(store, run.id)).toEqual(['workflow_resumed', 'workflow_cancelled']);
    });
    const spent = (id: string, figures: RunEndUsage['figures']): RunEndUsage => ({
      figures,
      rows: [
        {
          workflow_run_id: id,
          step_name: 'sub',
          event_type: 'node_deferred_usage',
          data: { child_usage: [{ childRunId: 'child', costUsd: 0.02 }], cost_usd: 0.02 },
        },
      ],
    });
    test.each(['operator', 'fan_out', 'reset'] as const)(
      "%s cancellation commits the run's spend only when it wins, and a failed run keeps a total its rows do not exceed",
      async mode => {
        const cancel = async (id: string, usage: RunEndUsage): Promise<void> => {
          if (mode === 'operator') await store.cancelWorkflowRun(id, undefined, { usage });
          else if (mode === 'fan_out') await store.cancelFanOutRun(id, 'fan_out_orphan', { usage });
          else
            await store.cancelResumableRunsForConversation(
              CONFORMANCE_CONVERSATION_ID,
              undefined,
              new Map([[id, usage]])
            );
        };
        const stale = { total_cost_usd: 0.01, total_tokens_in: 1, total_tokens_out: 1 };
        const start = async (metadata: Record<string, unknown>): Promise<string> => {
          const origin = { conversationId: CONFORMANCE_CONVERSATION_ID };
          const { id } = await running(store, { origin });
          await store.updateWorkflowRun(id, { metadata });
          return id;
        };
        const totals = async (id: string) =>
          parseRunUsage((await store.getWorkflowRun(id))?.metadata ?? {});

        const paused = await start(stale);
        await pauseAtAttention(store, paused);
        await cancel(paused, spent(paused, { costUsd: 0.03 }));
        // The tokens the last pause stored do not survive beside the new total.
        expect(await totals(paused)).toEqual({ costUsd: 0.03, tokens: undefined });
        expect((await types(store, paused)).slice(-2)).toEqual([
          'node_deferred_usage',
          'workflow_cancelled',
        ]);

        const unread = await start(stale);
        await pauseAtAttention(store, unread);
        await cancel(unread, { rows: [] });
        expect(await totals(unread)).toEqual({ costUsd: undefined, tokensUnknown: true });

        // The rows hold less than the total this end stored, or could not be read.
        for (const usage of [{ figures: { costUsd: 0.005 }, rows: [] }, { rows: [] }]) {
          const total = await start(stale);
          await store.failWorkflowRun(total, 'failed');
          await cancel(total, usage);
          expect(await totals(total)).toEqual({ costUsd: 0.01, tokens: { input: 1, output: 1 } });
          expect(await types(store, total)).toEqual(['workflow_failed', 'workflow_cancelled']);
        }

        // The total is left from an earlier stop: the rows hold more.
        const resumed = await start(stale);
        await store.failWorkflowRun(resumed, 'failed');
        await cancel(resumed, spent(resumed, { costUsd: 0.03 }));
        expect((await totals(resumed)).costUsd).toBe(0.03);

        const none = await start({});
        await store.failWorkflowRun(none, 'failed');
        await cancel(none, spent(none, { costUsd: 0.03 }));
        expect((await totals(none)).costUsd).toBe(0.03);

        const completed = await start(stale);
        await store.completeWorkflowRun(completed, { duration_ms: 1 });
        await cancel(completed, spent(completed, { costUsd: 0.03 }));
        expect((await totals(completed)).costUsd).toBe(0.01);
        expect(await types(store, completed)).toEqual(['workflow_completed']);
      }
    );
    test("a won failure commits the run's spend, and an older total stands only over rows that were read", async () => {
      const stale = { total_cost_usd: 0.01, total_tokens_in: 1, total_tokens_out: 1 };
      const fail = async (
        usage: (id: string) => RunEndUsage,
        expectedExecutionClaim: string | null = null
      ) => {
        const { id } = await running(store);
        await store.updateWorkflowRun(id, { metadata: stale });
        const options = { usage: usage(id), expectedExecutionClaim };
        const { failed } = await store.failWorkflowRun(id, 'stopped', options);
        const metadata = (await store.getWorkflowRun(id))?.metadata ?? {};
        return { failed, totals: parseRunUsage(metadata), types: await types(store, id) };
      };
      expect(await fail(id => spent(id, { costUsd: 0.03 }))).toEqual({
        failed: true,
        totals: { costUsd: 0.03, tokens: undefined },
        types: ['node_deferred_usage', 'workflow_failed'],
      });
      const kept = { costUsd: 0.01, tokens: { input: 1, output: 1 } };
      expect(await fail(() => ({ figures: { costUsd: 0.005 }, rows: [] }))).toEqual({
        failed: true,
        totals: kept,
        types: ['workflow_failed'],
      });
      expect(await fail(() => ({ rows: [] }))).toEqual({
        failed: true,
        totals: { costUsd: undefined, tokensUnknown: true },
        types: ['workflow_failed'],
      });
      // Another execution holds the run.
      expect(await fail(id => spent(id, { costUsd: 0.03 }), 'other-claim')).toEqual({
        failed: false,
        totals: kept,
        types: [],
      });
    });
    // `pending` is outside the schema's resumable set: neither backend may widen it locally.
    test('a pending run is neither resumed nor cancelled by conversation reset', async () => {
      const pending = await create(store, {
        origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
      });
      expect(await rejection(store.resumeWorkflowRun(pending.id))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      expect(await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID)).toEqual(
        []
      );
      expect(await store.getWorkflowRunStatus(pending.id)).toBe('pending');
    });
    test('conversation cancellation includes parent-conversation matches, leaves live and unrelated descendants alone', async () => {
      const origin = { conversationId: CONFORMANCE_CONVERSATION_ID };
      const paused = await running(store, { origin });
      await pauseAtAttention(store, paused.id);
      const failed = await create(store, {
        origin: { parentConversationId: CONFORMANCE_CONVERSATION_ID },
      });
      await store.failWorkflowRun(failed.id, 'failed');
      const live = await running(store, { origin });
      const child = await running(store, { parent_run_id: paused.id });
      await pauseAtAttention(store, child.id);
      const listed = await store.listResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
      const results = await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
      expect(results.map(run => run.id).sort()).toEqual([paused.id, failed.id].sort());
      expect(listed.map(run => run.id).sort()).toEqual(results.map(run => run.id).sort());
      for (const id of [paused.id, failed.id]) {
        expect(await store.getWorkflowRunStatus(id)).toBe('cancelled');
        expect((await types(store, id)).filter(type => type === 'workflow_cancelled')).toHaveLength(
          1
        );
      }
      expect(await store.getWorkflowRunStatus(live.id)).toBe('running');
      expect(await store.getWorkflowRunStatus(child.id)).toBe('paused');
      expect(await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID)).toEqual(
        []
      );
    });
    test('every resumable run of a conversation is listed and cancelled, without a cap', async () => {
      const expected: string[] = [];
      for (let index = 0; index < 51; index++) {
        const run = await running(store, {
          origin:
            index % 3 === 0
              ? { parentConversationId: CONFORMANCE_CONVERSATION_ID }
              : { conversationId: CONFORMANCE_CONVERSATION_ID },
        });
        if (index % 2 === 0) await store.failWorkflowRun(run.id, 'failed');
        else await pauseAtAttention(store, run.id);
        expected.push(run.id);
      }
      expected.sort();
      const listed = await store.listResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
      expect(listed.map(run => run.id).sort()).toEqual(expected);
      const cancelled = await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
      expect(cancelled.map(run => run.id).sort()).toEqual(expected);
    });
    test('a conversation-cancellation refusal sees the resumable snapshot and writes nothing', async () => {
      const paused = await running(store, {
        origin: { conversationId: CONFORMANCE_CONVERSATION_ID },
      });
      await pauseAtAttention(store, paused.id);
      const refusal = new Error('not permitted');
      let seen: string[] = [];
      const outcome = await store
        .cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID, runs => {
          seen = runs.map(run => run.id);
          throw refusal;
        })
        .catch((error: unknown) => error);
      expect(outcome).toBe(refusal);
      expect(seen).toEqual([paused.id]);
      expect(await store.getWorkflowRunStatus(paused.id)).toBe('paused');
      expect(await types(store, paused.id)).not.toContain('workflow_cancelled');
    });
  });
}
