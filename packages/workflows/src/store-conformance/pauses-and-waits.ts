import { splitAttentionRead } from '../schemas/attention-degraded';
import { beforeEach, describe, expect, test } from 'bun:test';
import {
  executionClaim,
  WorkflowNotResumableError,
  WorkflowRunPauseConflictError,
  continuablePauseCursor,
  deadlineWaitCursor,
  type IWorkflowStore,
} from '../store';
import {
  continuablePause,
  pausedAttentionWait,
  pendingWorkflowWaitDeadline,
  workflowWaitContextSchema,
  type WorkflowWaitContext,
  type WorkflowRun,
} from '../schemas/workflow-run';
import { PAUSE_CAUSE_METADATA_KEY } from '../schemas/pause-cause';
import { CONTINUATION_GIVEN_UP_METADATA_KEY } from '../schemas/continuation-give-up';
import {
  CONTINUATION_REFUSED_METADATA_KEY,
  continuationRefusal,
} from '../schemas/continuation-refusal';
import { heldRunOf, listAttentionQueue } from '../attention-queue';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  blockOnChildren,
  pauseAtAttention,
  wait,
  attentionWait,
  answeredAttention,
  questionDue,
  attentionAnswer,
  schedule,
  failWithSchedule,
  eight,
  create,
  running,
  types,
  rejection,
} from './fixtures';

/** `minutes` after `wait` is due. */
const at = (minutes: number): string =>
  new Date(Date.parse(wait.resumeAt) + minutes * 60_000).toISOString();

export function describePausesAndWaitsConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('pauses and waits', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });
    /** A run paused on a wait due `minutes` after `wait` is. */
    const waiting = async (kind: 'time' | 'event' | 'quota', minutes: number) => {
      const { id } = await running(store);
      const timed = {
        owner: 'node' as const,
        nodeId: wait.nodeId,
        pauseId: `${kind}-1`,
        waitingSince: wait.waitingSince,
        resumeAt: at(minutes),
      };
      await store.pauseWorkflowRunForWait(
        id,
        kind === 'event' ? { ...timed, kind, event: 'ready' } : { ...timed, kind },
        { kind: 'started', stepName: wait.nodeId }
      );
      return id;
    };

    test('preserves private loop owner cursors through durable pause storage', async () => {
      const bodySessionCursors = { owner: { sessionId: 'O', provider: 'codex' } };
      const bodySessionCursorAncestry = {
        '["outer",[]]': { owner: { sessionId: 'A', provider: 'codex' } },
        '["outer.inner",[{"groupId":"outer","iteration":2}]]': bodySessionCursors,
      };
      const waitRun = await running(store);
      await store.pauseWorkflowRunForWait(
        waitRun.id,
        {
          ...wait,
          owner: 'loop_group',
          nodeId: 'group',
          bodyWaitId: 'wait',
          iteration: 2,
          sessionId: 'review-session',
          sessionProvider: 'codex',
          bodySessionCursors,
          bodySessionCursorAncestry,
        },
        { kind: 'started', stepName: 'group.wait' }
      );
      const storedWait = workflowWaitContextSchema.parse(
        (await store.getWorkflowRun(waitRun.id))?.metadata?.wait
      );
      expect(storedWait.owner).toBe('loop_group');
      if (storedWait.owner !== 'loop_group') throw new Error('wrong wait owner');
      expect(storedWait.bodySessionCursors).toEqual(bodySessionCursors);
      expect(storedWait.bodySessionCursorAncestry).toEqual(bodySessionCursorAncestry);
    });

    test('a children wait pauses blocked on sub-runs with its node row, waits on no clock, and ends at admission', async () => {
      const run = await running(store);
      const children: WorkflowWaitContext = {
        owner: 'node',
        nodeId: 'sub',
        kind: 'children',
        pauseId: 'children-1',
        waitingSince: '2026-01-01T00:00:00.000Z',
        childRunIds: ['kid-1', 'kid-2'],
        unspawnedItems: 1,
      };
      await store.pauseWorkflowRunForWait(run.id, children, {
        kind: 'started',
        stepName: 'sub',
        nodeEvent: {
          workflow_run_id: run.id,
          event_type: 'node_suspended',
          step_name: 'sub',
          data: {},
        },
      });
      const paused = await store.getWorkflowRun(run.id);
      if (!paused) throw new Error('Expected the paused run');
      expect(paused.status).toBe('paused');
      expect(paused.metadata.wait).toEqual(children);
      expect(paused.metadata[PAUSE_CAUSE_METADATA_KEY]).toBe('child');
      const events = await store.listWorkflowEvents(run.id);
      expect(events.map(event => event.event_type)).toEqual(['wait_started', 'node_suspended']);
      expect(events[0]?.data).toEqual({ kind: 'children', child_run_ids: ['kid-1', 'kid-2'] });
      // Nothing continues it on a clock or an answer: its children's hooks do.
      expect(pendingWorkflowWaitDeadline(paused)).toBeUndefined();
      expect(continuablePauseCursor(paused)).toBeUndefined();
      expect(
        (await store.listDueWorkflowContinuations(new Date('2100-01-01T00:00:00.000Z'), 10)).map(
          row => row.id
        )
      ).not.toContain(run.id);
      const resumed = await store.resumeWorkflowRun(run.id);
      expect(resumed.metadata.wait).toBeUndefined();
      expect((await store.getWorkflowRun(run.id))?.metadata.wait).toBeUndefined();
    });

    test('refuses to pause a run that is no longer running, changing nothing', async () => {
      const run = await running(store);
      await store.cancelWorkflowRun(run.id);
      const before = await store.getWorkflowRun(run.id);
      const events = await store.listWorkflowEvents(run.id);
      const refusal = await rejection(pauseAtAttention(store, run.id));
      expect(refusal).toBeInstanceOf(WorkflowRunPauseConflictError);
      expect(refusal).toMatchObject({
        runId: run.id,
        message: `Workflow run not found or not in running state (id: ${run.id})`,
      });
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
      expect(await store.listWorkflowEvents(run.id)).toEqual(events);
    });

    test('refuses unknown wait fields without changing the run or events', async () => {
      const run = await running(store);
      const before = await store.getWorkflowRun(run.id);
      const events = await store.listWorkflowEvents(run.id);
      const future = { ...wait, futureField: true };
      const mixed = { ...wait, event: 'checks.complete' };
      for (const refused of [future, mixed])
        await expect(
          store.pauseWorkflowRunForWait(run.id, refused, { kind: 'started', stepName: 'wait' })
        ).rejects.toThrow();
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
      expect(await store.listWorkflowEvents(run.id)).toEqual(events);
    });

    test.each(['create', 'update', 'complete'] as const)(
      '%s validates waits in generic metadata before changing rows or events',
      async operation => {
        const run = await running(store);
        if (operation === 'update')
          await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
        const id = operation === 'create' ? crypto.randomUUID() : run.id;
        const write = (value: unknown): Promise<unknown> => {
          const metadata = { wait: value, extra: true };
          switch (operation) {
            case 'create':
              return create(store, { id, metadata });
            case 'update':
              return store.updateWorkflowRun(id, { metadata });
            case 'complete':
              return store.completeWorkflowRun(id, { duration_ms: 1 }, metadata);
          }
        };
        const before = await store.getWorkflowRun(id);
        const events = await store.listWorkflowEvents(id);
        for (const invalid of [
          { ...wait, futureField: true },
          { ...wait, resumeAt: 42 },
        ]) {
          await expect(write(invalid)).rejects.toThrow();
          expect(await store.getWorkflowRun(id)).toEqual(before);
          expect(await store.listWorkflowEvents(id)).toEqual(events);
        }
        await write(wait);
        expect((await store.getWorkflowRun(id))?.metadata).toMatchObject({ wait, extra: true });
      }
    );

    test('future wait fields preserve attention actions, continuations and event signals', async () => {
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, attentionWait, {
        kind: 'started',
        stepName: 'ask',
      });
      const currentRun = async (): Promise<WorkflowRun> => {
        const current = await store.getWorkflowRun(run.id);
        if (!current) throw new Error('Expected paused run');
        return current;
      };
      const seedFuture = (context: WorkflowWaitContext): Promise<void> =>
        harness.seedPersistedWait(run.id, { ...context, futureField: true });
      await seedFuture(attentionWait);
      expect(pausedAttentionWait(await currentRun())).toEqual(attentionWait);
      expect(
        splitAttentionRead(
          await listAttentionQueue({ store, branchOf: async () => null })
        ).values.map(item => heldRunOf(item)?.id)
      ).toContain(run.id);
      const labeled = await store.labelAttentionWait(run.id, {
        pauseId: 'ask-1',
        set: { ci: 'pr' },
        unset: [],
        via: 'cli',
      });
      expect(labeled).toMatchObject({ labeled: true, wait: { revision: 2, labels: { ci: 'pr' } } });
      const stored = workflowWaitContextSchema.parse(
        (await store.getWorkflowRun(run.id))?.metadata.wait
      );
      expect(stored).not.toHaveProperty('futureField');
      await seedFuture(stored);
      expect(await store.answerAttentionWait(run.id, attentionAnswer('use-main'))).toEqual({
        answered: true,
      });
      const answered = workflowWaitContextSchema.parse(
        (await store.getWorkflowRun(run.id))?.metadata.wait
      );
      expect(answered).toMatchObject({
        answer: { decision: 'use-main' },
        revision: 2,
        labels: { ci: 'pr' },
      });
      expect((await store.listDueWorkflowContinuations(new Date())).map(row => row.id)).toContain(
        run.id
      );
      await store.resumeWorkflowRun(run.id);
      const event = {
        ...wait,
        kind: 'event' as const,
        event: 'ready',
        pauseId: 'event-1',
        resumeAt: '2099-01-01T00:00:00.000Z',
      };
      await store.pauseWorkflowRunForWait(run.id, event, { kind: 'started', stepName: 'wait' });
      await seedFuture(event);
      const deadline = pendingWorkflowWaitDeadline(await currentRun());
      expect(deadline).toEqual(event);
      if (!deadline || deadline.kind !== 'event') throw new Error('Expected event wait');
      await store.resumeWorkflowRun(run.id);
      await store.pauseWorkflowRunForWait(run.id, deadline, { kind: 'continued' });
      expect((await store.getWorkflowRun(run.id))?.metadata.wait).toEqual(event);
      await seedFuture(event);
      expect(await store.signalWorkflowWait(run.id, deadline, { ready: true })).toEqual({
        signaled: true,
      });
      const signaled = pendingWorkflowWaitDeadline(await currentRun());
      expect(workflowWaitContextSchema.safeParse(signaled).success).toBe(true);
      expect(signaled).toMatchObject({
        ...event,
        signaledAt: expect.any(String),
        payload: { ready: true },
      });
    });

    test('continued waits do not duplicate the start; consumption matches the exact running cursor', async () => {
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
      const completion = {
        stepName: 'wait',
        result: { status: 'satisfied' as const, waited_ms: 12 },
      };
      expect(await store.clearWorkflowWaitContext(run.id, wait, completion)).toEqual({
        cleared: false,
      });
      await store.resumeWorkflowRun(run.id);
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'continued' });
      expect(await types(store, run.id)).toEqual([
        'wait_started',
        'workflow_unpaused',
        'wait_continued',
      ]);
      await store.resumeWorkflowRun(run.id);
      for (const older of [
        { ...wait, resumeAt: schedule.deadlineAt },
        { ...wait, pauseId: 'older' },
      ]) {
        expect(await store.clearWorkflowWaitContext(run.id, older, completion)).toEqual({
          cleared: false,
        });
      }
      const results = await eight(() => store.clearWorkflowWaitContext(run.id, wait, completion));
      expect(results.filter(result => result.cleared)).toHaveLength(1);
      const winner = results.find(result => result.cleared);
      const rows = await store.listWorkflowEvents(run.id);
      expect(rows.map(row => row.event_type)).toEqual([
        'wait_started',
        'workflow_unpaused',
        'wait_continued',
        'workflow_unpaused',
        'wait_completed',
        'node_completed',
      ]);
      if (!winner?.cleared) throw new Error('No wait winner');
      expect(rows[5]).toMatchObject(winner.nodeEvent);
      expect((await store.getWorkflowRun(run.id))?.metadata).not.toHaveProperty('wait');
    });
    test.each([undefined, { value: 'signal' }])(
      'a stale signal cannot satisfy a later event occurrence with the same deadline (payload %j)',
      async payload => {
        const first: Extract<WorkflowWaitContext, { kind: 'event' }> = {
          owner: 'node',
          nodeId: 'gate',
          kind: 'event',
          event: 'ready',
          waitingSince: new Date().toISOString(),
          resumeAt: new Date(Date.now() + 86_400_000).toISOString(),
          pauseId: 'first',
        };
        const run = await running(store);
        await store.pauseWorkflowRunForWait(run.id, first, { kind: 'started', stepName: 'gate' });
        expect(await store.signalWorkflowWait(run.id, first, payload)).toEqual({ signaled: true });
        await store.resumeWorkflowRun(run.id);
        await store.clearWorkflowWaitContext(run.id, first, {
          stepName: 'gate',
          result: { status: 'satisfied', waited_ms: 0 },
        });
        const second = { ...first, pauseId: 'second' };
        await store.pauseWorkflowRunForWait(run.id, second, { kind: 'started', stepName: 'gate' });
        const before = await store.getWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        expect(
          await store.signalWorkflowWait(run.id, { ...first, pauseId: undefined }, payload)
        ).toEqual({ signaled: false });
        expect(await store.signalWorkflowWait(run.id, first, payload)).toEqual({ signaled: false });
        expect(await store.getWorkflowRun(run.id)).toEqual(before);
        expect(await store.listWorkflowEvents(run.id)).toEqual(events);
        expect(
          (await store.listDueWorkflowContinuations(new Date(), 10)).map(row => row.id)
        ).not.toContain(run.id);
        expect(await store.signalWorkflowWait(run.id, second, payload)).toEqual({ signaled: true });
        expect((await store.getWorkflowRun(run.id))?.metadata.wait).toMatchObject({
          pauseId: 'second',
          ...(payload === undefined ? {} : { payload }),
        });
      }
    );
    test('continuation scans honor exact-cursor deferral and an event signal has one winner', async () => {
      const due = async (now: Date): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(now, 10)).map(run => run.id);
      const afterWait = new Date(Date.parse(wait.resumeAt) + 1000);
      const timed = await running(store);
      await store.pauseWorkflowRunForWait(timed.id, wait, { kind: 'started', stepName: 'wait' });
      expect(await due(new Date(Date.parse(wait.resumeAt) - 1000))).not.toContain(timed.id);
      expect(await due(afterWait)).toContain(timed.id);
      const retryAt = schedule.deadlineAt;
      await store.deferWorkflowContinuation(timed.id, retryAt, {
        kind: 'wait',
        nodeId: 'other',
        resumeAt: wait.resumeAt,
      });
      expect(await due(afterWait)).toContain(timed.id);
      await store.deferWorkflowContinuation(timed.id, retryAt, {
        kind: 'wait',
        nodeId: wait.nodeId,
        resumeAt: wait.resumeAt,
      });
      expect(await due(afterWait)).not.toContain(timed.id);
      expect(await due(new Date(Date.parse(retryAt) + 1000))).toContain(timed.id);

      const event: Extract<WorkflowWaitContext, { kind: 'event' }> = {
        owner: 'node',
        nodeId: 'gate',
        kind: 'event',
        event: 'ready',
        pauseId: 'ready-1',
        waitingSince: new Date().toISOString(),
        resumeAt: new Date(Date.now() + 86_400_000).toISOString(),
      };
      const signaled = await running(store);
      await store.pauseWorkflowRunForWait(signaled.id, event, {
        kind: 'started',
        stepName: 'gate',
      });
      expect(await due(new Date())).not.toContain(signaled.id);
      expect(
        await store.signalWorkflowWait(signaled.id, { ...event, event: 'other' }, { n: -1 })
      ).toEqual({ signaled: false });
      expect(await store.signalWorkflowWait(signaled.id, { ...event, pauseId: 'other' })).toEqual({
        signaled: false,
      });
      const results = await eight(index =>
        store.signalWorkflowWait(signaled.id, event, { n: index })
      );
      expect(results.filter(result => result.signaled)).toHaveLength(1);
      const winner = results.findIndex(result => result.signaled);
      expect((await store.getWorkflowRun(signaled.id))?.metadata.wait).toMatchObject({
        signaledAt: expect.any(String),
        payload: { n: winner },
      });
      expect(await types(store, signaled.id)).toEqual(['wait_started', 'wait_signaled']);
      expect(await due(new Date())).toContain(signaled.id);
    });
    test('a usage-limit wait is due at its reset, and its claim clears it', async () => {
      const limit: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince: wait.waitingSince,
        resumeAt: wait.resumeAt,
      };
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, limit, {
        kind: 'started',
        stepName: limit.nodeId,
      });
      await harness.seedPersistedWait(run.id, { ...limit, futureField: true });
      const paused = await store.getWorkflowRun(run.id);
      expect(paused?.status).toBe('paused');
      expect(paused && continuablePauseCursor(paused)).toEqual(deadlineWaitCursor(limit));
      const due = async (now: Date): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(now, 10)).map(row => row.id);
      expect(await due(new Date(Date.parse(limit.resumeAt) - 1000))).not.toContain(run.id);
      expect(await due(new Date(Date.parse(limit.resumeAt) + 1000))).toContain(run.id);
      const resumed = await store.resumeWorkflowRun(run.id, deadlineWaitCursor(limit));
      expect(resumed.status).toBe('running');
      expect(resumed.metadata.wait).toBeUndefined();
      expect((await store.getWorkflowRun(run.id))?.metadata.wait).toBeUndefined();
      expect(await types(store, run.id)).toEqual(['wait_started', 'workflow_unpaused']);

      const cancelled = await running(store);
      await store.pauseWorkflowRunForWait(cancelled.id, limit, {
        kind: 'started',
        stepName: limit.nodeId,
      });
      expect(await store.cancelWorkflowRun(cancelled.id)).toEqual({ cancelled: true });
      expect(await due(new Date(Date.parse(limit.resumeAt) + 1000))).not.toContain(cancelled.id);
    });
    test('due time, event and quota waits and older quota schedules come in due order, and no other run does', async () => {
      const released = async (metadata: Record<string, unknown>) => {
        const { id } = await running(store, { metadata });
        expect(
          await store.releaseRunForUnreadableSource(id, {
            claimId: executionClaim((await store.getWorkflowRun(id))?.metadata ?? {}),
            nodeId: 'check',
            path: '/capture/project/.archon/scripts',
            error: 'EACCES',
            retryAt: at(4),
          })
        ).toEqual({ released: true });
        return id;
      };
      // Created in another order than they are due.
      const source = await released({});
      const quota = await waiting('quota', 3);
      const event = await waiting('event', 2);
      const time = await waiting('time', 1);
      const scheduled = await running(store);
      await failWithSchedule(store, scheduled.id);

      for (const kind of ['time', 'event', 'quota'] as const) await waiting(kind, 60);
      const triggered = await running(store);
      await failWithSchedule(store, triggered.id);
      await store.updateWorkflowRun(triggered.id, {
        metadata: { scheduled_resume: { ...schedule, triggeredAt: schedule.resumeAt } },
      });
      await released({ isolation: 'container' });

      const due = async (...page: [number, ((run: { id: string }) => Promise<boolean>)?]) =>
        (await store.listDueWorkflowContinuations(new Date(at(10)), ...page)).map(run => run.id);
      expect(await due(50)).toEqual([scheduled.id, time, event, quota, source]);
      // A limit keeps the most overdue.
      expect(await due(1)).toEqual([scheduled.id]);
      // What a host leaves alone does not fill its page.
      const takes = async ({ id }: { id: string }) => id === source;
      expect(await due(1, takes)).toEqual([source]);
    });
    test('a run whose checkout is gone is due no more, while a source give-up stays due', async () => {
      const giveUp = (reason?: 'checkout_gone') => ({
        ...(reason === undefined ? {} : { reason }),
        at: wait.resumeAt,
        attempts: 1,
        path: '/worktrees/gone',
        cursor: deadlineWaitCursor(wait),
      });
      const gone = await running(store);
      await store.pauseWorkflowRunForWait(gone.id, wait, { kind: 'started', stepName: 'wait' });
      await store.updateWorkflowRun(gone.id, {
        metadata: { [CONTINUATION_GIVEN_UP_METADATA_KEY]: giveUp('checkout_gone') },
      });
      const unreadable = await running(store);
      await store.pauseWorkflowRunForWait(unreadable.id, wait, {
        kind: 'started',
        stepName: 'wait',
      });
      await store.updateWorkflowRun(unreadable.id, {
        metadata: { [CONTINUATION_GIVEN_UP_METADATA_KEY]: giveUp() },
      });
      const now = new Date(Date.parse(wait.resumeAt) + 1000);
      const due = (await store.listDueWorkflowContinuations(now, 10)).map(run => run.id);
      expect(due).toContain(unreadable.id);
      expect(due).not.toContain(gone.id);
    });
    test('an answered attention wait is due once, at its exact occurrence, and an open one never is', async () => {
      const due = async (): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(new Date(), 10)).map(run => run.id);
      const cursor = {
        kind: 'answered' as const,
        nodeId: attentionWait.nodeId,
        pauseId: attentionWait.pauseId ?? '',
      };
      const run = await running(store);
      await pauseAtAttention(store, run.id);
      expect(await due()).not.toContain(run.id);
      expect(await store.answerAttentionWait(run.id, attentionAnswer('use-main'))).toEqual({
        answered: true,
      });
      expect(await due()).toContain(run.id);

      const retryAt = new Date(Date.now() + 3_600_000).toISOString();
      await store.deferWorkflowContinuation(run.id, retryAt, { ...cursor, pauseId: 'other' });
      expect(await due()).toContain(run.id);
      await store.deferWorkflowContinuation(run.id, retryAt, cursor);
      expect(await due()).not.toContain(run.id);
      const afterRetry = new Date(Date.parse(retryAt) + 1000);
      expect(
        (await store.listDueWorkflowContinuations(afterRetry, 10)).map(due => due.id)
      ).toContain(run.id);

      expect(
        await rejection(store.resumeWorkflowRun(run.id, { ...cursor, pauseId: 'other' }))
      ).toBeInstanceOf(WorkflowNotResumableError);
      expect((await store.resumeWorkflowRun(run.id, cursor)).status).toBe('running');
      expect(await rejection(store.resumeWorkflowRun(run.id, cursor))).toBeInstanceOf(
        WorkflowNotResumableError
      );
    });
    test('a deferral records why the run was refused, and the next one or a resume clears it', async () => {
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
      const paused = await store.getWorkflowRun(run.id);
      const cursor = { kind: 'wait' as const, nodeId: wait.nodeId, resumeAt: wait.resumeAt };
      const refusal = continuationRefusal(paused?.metadata ?? {}, {
        kind: 'requirement_unmet',
        message: 'not connected',
      });
      const recorded = async () => {
        const row = await store.getWorkflowRun(run.id);
        return row === null ? undefined : row.metadata[CONTINUATION_REFUSED_METADATA_KEY];
      };
      const defer = (at: typeof cursor, refused?: typeof refusal) =>
        store.deferWorkflowContinuation(run.id, schedule.deadlineAt, at, refused);

      await defer({ ...cursor, nodeId: 'other' }, refusal);
      expect(await recorded()).toBeUndefined();
      await defer(cursor, refusal);
      expect(await recorded()).toEqual(refusal);
      await defer(cursor);
      expect(await recorded()).toBeUndefined();
      await defer(cursor, refusal);
      await store.resumeWorkflowRun(run.id, cursor);
      expect(await recorded()).toBeUndefined();
    });
    test('a question with a deadline is due from then on, among the timed rows until it is answered', async () => {
      const due = async (now: Date): Promise<string[]> =>
        (await store.listDueWorkflowContinuations(now, 10)).map(run => run.id);
      const question = await running(store);
      await pauseAtAttention(store, question.id, questionDue(at(1)));
      const [earlier, later] = [await waiting('time', 0), await waiting('time', 2)];
      expect(await due(new Date(Date.parse(at(1)) - 1))).toEqual([earlier]);
      const now = new Date(at(3));
      expect(await due(now)).toEqual([earlier, question.id, later]);
      expect(await store.expireAttentionWait(question.id, 'ask-1', now)).toEqual({ expired: true });
      expect(await due(now)).toEqual([earlier, later, question.id]);
    });
    test('a pause an older version recorded is never due, and listing attention leaves it unchanged', async () => {
      // An answered approval gate and an event wait from before pause ids: shapes 0.20 no
      // longer reads. Nothing continues them; attention reports them for the operator.
      const gate = await running(store);
      await store.updateWorkflowRun(gate.id, {
        status: 'paused',
        metadata: {
          approval: {
            nodeId: 'review',
            message: 'Approve?',
            pauseId: 'first',
            resolved: 'approved',
          },
        },
      });
      const event = await running(store);
      await store.pauseWorkflowRunForWait(
        event.id,
        {
          owner: 'node',
          nodeId: 'ready',
          kind: 'event',
          event: 'ready',
          waitingSince: '2026-01-01T00:00:00.000Z',
          resumeAt: '2026-01-02T00:00:00.000Z',
        },
        { kind: 'started', stepName: 'ready' }
      );
      const before = await Promise.all([gate.id, event.id].map(id => store.getWorkflowRun(id)));
      const due = (
        await store.listDueWorkflowContinuations(new Date('2100-01-01T00:00:00.000Z'), 50)
      ).map(run => run.id);
      expect(due).not.toContain(gate.id);
      expect(due).not.toContain(event.id);

      const listed = new Map(
        splitAttentionRead(
          await listAttentionQueue({ store, branchOf: async () => null })
        ).values.flatMap(item => {
          const run = heldRunOf(item);
          return run === undefined ? [] : [[run.id, item] as const];
        })
      );
      expect(listed.get(gate.id)).toMatchObject({
        kind: 'unreadable',
        reason: 'removed_approval_gate',
      });
      expect(listed.get(event.id)).toMatchObject({
        kind: 'unreadable',
        reason: 'wait_without_pause_id',
      });
      expect(await Promise.all([gate.id, event.id].map(id => store.getWorkflowRun(id)))).toEqual(
        before
      );
    });
    test('answered attention waits are listed after every timed continuation', async () => {
      // This run was resumed from a quota schedule first; the triggered schedule it keeps
      // must not sort it among the timed rows.
      const asked = await running(store);
      await failWithSchedule(store, asked.id);
      await store.resumeWorkflowRun(asked.id, {
        kind: 'quota',
        attempt: schedule.attempt,
        resumeAt: schedule.resumeAt,
      });
      await pauseAtAttention(store, asked.id);
      await store.answerAttentionWait(asked.id, attentionAnswer('use-dev'));
      // Due later than that stale schedule, so only the answered-pause rule puts it first.
      const timed = await waiting('time', 1);
      const due = await store.listDueWorkflowContinuations(new Date(at(2)), 10);
      expect(due.map(run => run.id)).toEqual([timed, asked.id]);
    });
    test('a pause is due and gives back its slot exactly when the host continues it', async () => {
      const eventWait: WorkflowWaitContext = {
        owner: 'node',
        nodeId: 'ready',
        kind: 'event',
        event: 'ready',
        pauseId: 'ready-1',
        waitingSince: '2026-01-01T00:00:00.000Z',
        resumeAt: '2026-01-02T00:00:00.000Z',
      };
      const shapes: {
        name: string;
        metadata?: Record<string, unknown>;
        pause: (id: string) => Promise<unknown>;
      }[] = [
        {
          name: 'time wait',
          pause: id =>
            store.pauseWorkflowRunForWait(id, wait, { kind: 'started', stepName: 'wait' }),
        },
        {
          name: 'event wait',
          pause: id =>
            store.pauseWorkflowRunForWait(id, eventWait, { kind: 'started', stepName: 'ready' }),
        },
        {
          name: 'event wait from before pause identities',
          pause: id =>
            store.pauseWorkflowRunForWait(
              id,
              { ...eventWait, pauseId: undefined },
              { kind: 'started', stepName: 'ready' }
            ),
        },
        {
          name: 'children wait',
          pause: id => blockOnChildren(store, id, ['child']),
        },
        {
          name: 'attention wait',
          pause: id =>
            store.pauseWorkflowRunForWait(id, answeredAttention('use-main'), {
              kind: 'started',
              stepName: 'ask',
            }),
        },
        {
          name: 'attention wait from before pause identities',
          pause: id =>
            store.pauseWorkflowRunForWait(
              id,
              { ...answeredAttention('use-main'), pauseId: undefined },
              { kind: 'started', stepName: 'ask' }
            ),
        },
        {
          name: 'container attention wait',
          metadata: { isolation: 'container' },
          pause: id =>
            store.pauseWorkflowRunForWait(id, answeredAttention('use-main'), {
              kind: 'started',
              stepName: 'ask',
            }),
        },
      ];
      const now = new Date(Date.parse(wait.resumeAt) + 1000);
      for (const shape of shapes) {
        const run = await running(store, { metadata: shape.metadata ?? {} });
        await shape.pause(run.id);
        const stored = await store.getWorkflowRun(run.id);
        if (!stored) throw new Error(`missing run for ${shape.name}`);
        const listed = (await store.listDueWorkflowContinuations(now, 50)).some(
          due => due.id === run.id
        );
        // A pause gives back its slot exactly when the host continues it by itself; a
        // released pause the host never continues would strand its run.
        expect({
          shape: shape.name,
          listed,
          releases: continuablePauseCursor(stored) !== undefined,
        }).toEqual({
          shape: shape.name,
          listed:
            continuablePause(stored) !== undefined ||
            pendingWorkflowWaitDeadline(stored) !== undefined,
          releases: listed,
        });
      }
    });
    test('every pause records its cause, and failing the run removes it', async () => {
      const since = new Date().toISOString();
      const later = new Date(Date.now() + 3_600_000).toISOString();
      const cause = async (id: string): Promise<unknown> =>
        (await store.getWorkflowRun(id))?.metadata[PAUSE_CAUSE_METADATA_KEY];
      const parent = await running(store);
      await blockOnChildren(store, parent.id, ['child-1']);
      expect(await cause(parent.id)).toBe('child');
      const waiting = await running(store);
      await store.pauseWorkflowRunForWait(
        waiting.id,
        { owner: 'node', nodeId: 'ask', kind: 'attention', waitingSince: since, message: 'Ok?' },
        { kind: 'started', stepName: 'ask' }
      );
      expect(await cause(waiting.id)).toBe('wait');
      const released = await running(store);
      await store.releaseRunForUnreadableSource(released.id, {
        claimId: executionClaim((await store.getWorkflowRun(released.id))?.metadata ?? {}),
        nodeId: 'check',
        error: 'EACCES',
        retryAt: later,
      });
      expect(await cause(released.id)).toBe('source_release');
      const limited = await running(store);
      const limit: Extract<WorkflowWaitContext, { kind: 'quota' }> = {
        owner: 'node',
        nodeId: 'implement',
        kind: 'quota',
        pauseId: 'limit-1',
        waitingSince: since,
        resumeAt: later,
      };
      await store.pauseWorkflowRunForWait(limited.id, limit, {
        kind: 'started',
        stepName: 'implement',
      });
      expect(await cause(limited.id)).toBe('quota');
      // The cause survives the resume that consumes it, and a failure clears it.
      const resumed = await store.resumeWorkflowRun(limited.id, deadlineWaitCursor(limit));
      expect(resumed.metadata[PAUSE_CAUSE_METADATA_KEY]).toBe('quota');
      await store.failWorkflowRun(limited.id, 'boom');
      expect(await cause(limited.id)).toBeUndefined();
    });
  });
}
