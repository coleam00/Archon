import { beforeEach, describe, expect, test } from 'bun:test';
import {
  executionClaim,
  ownerlessResumeCursor,
  WorkflowNotResumableError,
  type IWorkflowStore,
  type OwnerlessResumeCursor,
} from '../store';
import { TERMINAL_WORKFLOW_STATUSES, readSourceRelease } from '../schemas/workflow-run';
import { preparedWorkflowLaunchSchema } from '../schemas/resource-start';
import type { WorkflowStoreHarness } from '../store-conformance';
import {
  CONFORMANCE_CONVERSATION_ID,
  pauseAtAttention,
  wait,
  schedule,
  failWithSchedule,
  eight,
  create,
  running,
  types,
  rejection,
  testRunOwnerLease,
} from './fixtures';
import { assertWorkflowClaimRace } from './races';
import { describeResumeTransitionConformance } from './resume-transition';

export function describeRunsAndClaimsConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('runs and claims', () => {
    let harness: WorkflowStoreHarness;
    let store: IWorkflowStore;
    beforeEach(() => {
      harness = getHarness();
      store = harness.store;
    });

    test.each(['paused', 'completed', 'failed', 'cancelled'] as const)(
      'running metadata write refuses a run that became %s after observation',
      async status => {
        const run = await running(store, { metadata: { preserved: true } });
        expect((await store.getWorkflowRun(run.id))?.status).toBe('running');
        if (status === 'paused') await store.updateWorkflowRun(run.id, { status });
        else if (status === 'completed')
          await store.completeWorkflowRun(run.id, { duration_ms: 1 });
        else if (status === 'failed') await store.failWorkflowRun(run.id, 'failure');
        else await store.cancelWorkflowRun(run.id);
        const before = await store.getWorkflowRun(run.id);
        expect(
          await store.updateWorkflowRunMetadataIfRunning(run.id, { end_turn_request: {} })
        ).toBe(false);
        expect(await store.getWorkflowRun(run.id)).toEqual(before);
      }
    );

    test('a run created without a reserved id carries an id resource admission accepts', async () => {
      // A start may create its row without reserving an id, then queue it for admission. A
      // store that fell back to another id shape produced runs no admission could accept,
      // and their owner cancelled them a second later.
      const run = await create(store);
      expect(run.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      const launch = {
        version: 2 as const,
        run: {
          id: run.id,
          workflow_name: run.workflow_name,
          origin: { userId: run.origin?.userId ?? undefined },
          codebase_id: 'codebase-1',
          user_message: run.user_message,
          metadata: {},
        },
        execution: {
          cwd: '/tmp/checkout',
          conversationId: 'conformance',
          isolation: { kind: 'in-place' as const },
        },
      };
      expect(preparedWorkflowLaunchSchema.safeParse(launch).success).toBe(true);
      const reserved = crypto.randomUUID();
      expect((await create(store, { id: reserved })).id).toBe(reserved);
    });

    test('running metadata write merges only into a running run', async () => {
      const pending = await create(store);
      expect(await store.updateWorkflowRunMetadataIfRunning(pending.id, { request: true })).toBe(
        false
      );
      expect(
        await store.updateWorkflowRunMetadataIfRunning(crypto.randomUUID(), { request: true })
      ).toBe(false);
      const run = await running(store, { metadata: { preserved: true } });
      expect(await store.updateWorkflowRunMetadataIfRunning(run.id, { request: true })).toBe(true);
      expect((await store.getWorkflowRun(run.id))?.metadata).toMatchObject({
        preserved: true,
        request: true,
      });
    });

    test('pending metadata write merges only into a pending run', async () => {
      const pending = await create(store, { metadata: { preserved: true } });
      expect(await store.updateWorkflowRunMetadataIfPending(pending.id, { request: true })).toBe(
        true
      );
      expect((await store.getWorkflowRun(pending.id))?.metadata).toMatchObject({
        preserved: true,
        request: true,
      });
      const run = await running(store);
      const before = await store.getWorkflowRun(run.id);
      expect(await store.updateWorkflowRunMetadataIfPending(run.id, { request: true })).toBe(false);
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
    });

    test("a pending run's conversations are recorded with its origin, and only while pending", async () => {
      // One conversation as both: the conformance targets hold one, and both columns start null.
      const conversations = {
        conversationId: CONFORMANCE_CONVERSATION_ID,
        parentConversationId: CONFORMANCE_CONVERSATION_ID,
      };
      const pending = await create(store);
      expect(await store.recordPendingRunConversation(pending.id, conversations)).toBe(true);
      expect(await store.getWorkflowRun(pending.id)).toMatchObject({
        conversation_id: CONFORMANCE_CONVERSATION_ID,
        parent_conversation_id: CONFORMANCE_CONVERSATION_ID,
        origin: conversations,
      });
      const run = await running(store);
      const before = await store.getWorkflowRun(run.id);
      expect(await store.recordPendingRunConversation(run.id, conversations)).toBe(false);
      expect(await store.getWorkflowRun(run.id)).toEqual(before);
    });

    test('a metadata write merges top-level keys and keeps the nulls inside a value', async () => {
      // A run's `$INPUTS` live in metadata, and an input can resolve to null, alone or
      // inside an object: a resume must read the same null back (#5939).
      const run = await create(store, {
        metadata: { preserved: true, replaced: { stale: 1 } },
      });
      const inputs = { before: null, held: { commit: 'abc', result: null }, list: [null] };
      await store.updateWorkflowRun(run.id, {
        metadata: { inputs_values: inputs, replaced: { fresh: 2 } },
      });
      expect((await store.getWorkflowRun(run.id))?.metadata).toEqual({
        preserved: true,
        replaced: { fresh: 2 },
        inputs_values: { before: null, held: { commit: 'abc', result: null }, list: [null] },
      });
    });

    test.each(['update', 'running-update', 'pending-update', 'complete'] as const)(
      '%s removes a key its patch sets to null and keeps the nulls inside a value',
      async writer => {
        const metadata = { cleared: 'set', kept: 'set' };
        const run =
          writer === 'pending-update'
            ? await create(store, { metadata })
            : await running(store, { metadata });
        const patch = { cleared: null, kept: { inner: null } };
        if (writer === 'update') await store.updateWorkflowRun(run.id, { metadata: patch });
        else if (writer === 'running-update')
          expect(await store.updateWorkflowRunMetadataIfRunning(run.id, patch)).toBe(true);
        else if (writer === 'pending-update')
          expect(await store.updateWorkflowRunMetadataIfPending(run.id, patch)).toBe(true);
        else await store.completeWorkflowRun(run.id, { duration_ms: 1 }, patch);
        const stored = (await store.getWorkflowRun(run.id))?.metadata;
        expect(stored).not.toHaveProperty('cleared');
        expect(stored?.kept).toEqual({ inner: null });
      }
    );

    test.each(['spawn', null, 42, undefined])(
      'top-level creation strips caller-supplied child provenance: %s',
      async marker => {
        const metadata = { parent_node_id: marker, unrelated: 'preserved' };
        const run = await create(store, { metadata });
        expect(run.parent_run_id).toBeNull();
        expect(run.metadata).toEqual({ unrelated: 'preserved' });
        expect((await store.getWorkflowRun(run.id))?.metadata).toEqual({ unrelated: 'preserved' });
        expect(metadata).toHaveProperty('parent_node_id', marker);
      }
    );

    test.each(['update', 'running-update', 'complete'] as const)(
      '%s cannot erase or replace creation-only child provenance',
      async writer => {
        const parent = await create(store);
        for (const marker of ['spawn', null]) {
          for (const replacement of [null, 'another-node', undefined]) {
            const child = await running(store, {
              parent_run_id: parent.id,
              metadata: marker === null ? {} : { parent_node_id: marker },
            });
            expect(child.metadata.parent_node_id).toBe(marker);
            const metadata = { parent_node_id: replacement, unrelated: 'updated' };
            if (writer === 'update') await store.updateWorkflowRun(child.id, { metadata });
            else if (writer === 'running-update')
              expect(await store.updateWorkflowRunMetadataIfRunning(child.id, metadata)).toBe(true);
            else await store.completeWorkflowRun(child.id, { duration_ms: 1 }, metadata);
            expect((await store.getWorkflowRun(child.id))?.metadata).toMatchObject({
              parent_node_id: marker,
              unrelated: 'updated',
            });
          }
        }
      }
    );

    test('pending claim has exactly one winner and stamps the checkout', async () => {
      await assertWorkflowClaimRace(store);
    });
    describeResumeTransitionConformance(getHarness);
    test('resume audits a legacy metadata-only error and ignores empty errors', async () => {
      for (const error of ['legacy failure', '', null]) {
        const run = await running(store, { metadata: { error } });
        await pauseAtAttention(store, run.id);
        await store.resumeWorkflowRun(run.id);
        const events = await store.listWorkflowEvents(run.id);
        expect(events.map(event => event.event_type)).toEqual([
          'wait_started',
          ...(error ? ['workflow_resumed'] : []),
          'workflow_unpaused',
        ]);
        if (error) expect(events[1]?.data).toEqual({ error });
        expect((await store.getWorkflowRun(run.id))?.metadata).not.toHaveProperty('error');
      }
    });
    test('resume refuses stale cursors and consumes a quota schedule once', async () => {
      const run = await running(store);
      await store.pauseWorkflowRunForWait(run.id, wait, { kind: 'started', stepName: 'wait' });
      expect(
        await rejection(
          store.resumeWorkflowRun(run.id, {
            kind: 'wait',
            nodeId: 'other',
            resumeAt: wait.resumeAt,
          })
        )
      ).toBeInstanceOf(WorkflowNotResumableError);
      expect(
        await rejection(
          store.resumeWorkflowRun(run.id, {
            kind: 'wait',
            nodeId: wait.nodeId,
            resumeAt: schedule.deadlineAt,
          })
        )
      ).toBeInstanceOf(WorkflowNotResumableError);
      await store.resumeWorkflowRun(run.id, {
        kind: 'wait',
        nodeId: wait.nodeId,
        resumeAt: wait.resumeAt,
      });
      await failWithSchedule(store, run.id);
      expect(
        await rejection(
          store.resumeWorkflowRun(run.id, {
            kind: 'quota',
            attempt: 2,
            resumeAt: schedule.resumeAt,
          })
        )
      ).toBeInstanceOf(WorkflowNotResumableError);
      const result = await store.resumeWorkflowRun(run.id, {
        kind: 'quota',
        attempt: 1,
        resumeAt: schedule.resumeAt,
      });
      expect(result.metadata.scheduled_resume).toMatchObject({
        ...schedule,
        triggeredAt: expect.any(String),
      });
      expect(await types(store, run.id)).toEqual([
        'wait_started',
        'workflow_unpaused',
        'workflow_failed',
        'workflow_resumed',
        'quota_resume_triggered',
      ]);
    });
    test('a quota continuation released for an unreadable source stays due as a source continuation', async () => {
      const due = async (now: Date): Promise<boolean> =>
        (await store.listDueWorkflowContinuations(now, 50)).some(due => due.id === run.id);
      const run = await running(store);
      await failWithSchedule(store, run.id);
      const now = new Date();
      expect(await due(now)).toBe(true);
      await store.resumeWorkflowRun(run.id, {
        kind: 'quota',
        attempt: schedule.attempt,
        resumeAt: schedule.resumeAt,
      });
      expect(await due(now)).toBe(false);

      const retryAt = new Date(now.getTime() + 60_000).toISOString();
      const afterRetry = new Date(Date.parse(retryAt) + 1000);
      expect(
        await store.releaseRunForUnreadableSource(run.id, {
          claimId: executionClaim((await store.getWorkflowRun(run.id))?.metadata ?? {}),
          nodeId: 'check',
          path: '/capture/project/.archon/scripts',
          error: 'EACCES',
          retryAt,
        })
      ).toEqual({ released: true });
      const released = await store.getWorkflowRun(run.id);
      expect(released?.status).toBe('paused');
      const release = readSourceRelease(released?.metadata);
      expect(release).toMatchObject({ nodeId: 'check', path: '/capture/project/.archon/scripts' });
      if (release === undefined) throw new Error('source release not recorded');
      expect(await due(now)).toBe(false);
      expect(await due(afterRetry)).toBe(true);

      const cursor = { kind: 'source' as const, ...release };
      const laterRetry = new Date(afterRetry.getTime() + 3_600_000).toISOString();
      await store.deferWorkflowContinuation(run.id, laterRetry, {
        ...cursor,
        releasedAt: '2000-01-01T00:00:00.000Z',
      });
      expect(await due(afterRetry)).toBe(true);
      await store.deferWorkflowContinuation(run.id, laterRetry, cursor);
      expect(await due(afterRetry)).toBe(false);

      const resumed = await store.resumeWorkflowRun(run.id, cursor);
      expect(resumed.status).toBe('running');
      expect(readSourceRelease(resumed.metadata)).toBeUndefined();
      expect(await rejection(store.resumeWorkflowRun(run.id, cursor))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      expect(await types(store, run.id)).toContain('source_released');
    });
    test('a running run resumes only with an ownerless cursor on its current claim', async () => {
      const run = await running(store);
      await harness.backdate(run.id, { last_activity_at: new Date(Date.now() - 2 * 86_400_000) });
      // Old activity is not evidence that the owner is gone.
      expect(await rejection(store.resumeWorkflowRun(run.id))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      const read = await store.getWorkflowRun(run.id);
      if (!read) throw new Error('run missing');
      const cursor = ownerlessResumeCursor(read, testRunOwnerLease(read.id));
      const resumed = await store.resumeWorkflowRun(run.id, cursor);
      expect(resumed.status).toBe('running');
      expect(executionClaim(resumed.metadata)).not.toBe(cursor.executionClaim);
      // The cursor was read before that resume, so it no longer matches.
      expect(await rejection(store.resumeWorkflowRun(run.id, cursor))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      expect(
        (
          await store.resumeWorkflowRun(
            run.id,
            ownerlessResumeCursor(resumed, testRunOwnerLease(resumed.id))
          )
        ).status
      ).toBe('running');
      await store.failWorkflowRun(run.id, 'failed');
      expect(
        await rejection(
          store.resumeWorkflowRun(
            run.id,
            ownerlessResumeCursor(resumed, testRunOwnerLease(resumed.id))
          )
        )
      ).toBeInstanceOf(WorkflowNotResumableError);
    });
    test('an ownerless resume needs a held live-owner lease for that run', async () => {
      const run = await running(store);
      const check = { kind: 'ownerless' as const, executionClaim: executionClaim(run.metadata) };
      const refused: OwnerlessResumeCursor[] = [
        // A careless caller that bypasses the type and never opened the endpoint.
        check as OwnerlessResumeCursor,
        { ...check, lease: testRunOwnerLease('another-run') },
        { ...check, lease: testRunOwnerLease(run.id, { held: false }) },
      ];
      for (const cursor of refused) {
        const error = await rejection(store.resumeWorkflowRun(run.id, cursor));
        // A programming error, not a lost race a caller would quietly accept.
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(WorkflowNotResumableError);
        const after = await store.getWorkflowRun(run.id);
        expect(after?.status).toBe('running');
        expect(executionClaim(after?.metadata ?? {})).toBe(check.executionClaim);
      }
      const resumed = await store.resumeWorkflowRun(run.id, {
        ...check,
        lease: testRunOwnerLease(run.id),
      });
      expect(executionClaim(resumed.metadata)).not.toBe(check.executionClaim);
    });
    test('one of concurrent ownerless resumes of a running run wins', async () => {
      const run = await running(store);
      const cursor = ownerlessResumeCursor(run, testRunOwnerLease(run.id));
      const results = await eight(() =>
        store.resumeWorkflowRun(run.id, cursor).then(
          () => 'resumed',
          (error: unknown) => error
        )
      );
      expect(results.filter(result => result === 'resumed')).toHaveLength(1);
      for (const result of results)
        if (result !== 'resumed') expect(result).toBeInstanceOf(WorkflowNotResumableError);
    });
    test('completed and cancelled runs refuse resume', async () => {
      const run = await running(store);
      await store.completeWorkflowRun(run.id, { duration_ms: 1 });
      expect(await rejection(store.resumeWorkflowRun(run.id))).toBeInstanceOf(
        WorkflowNotResumableError
      );
      const cancelled = await create(store);
      await store.cancelWorkflowRun(cancelled.id);
      expect(await rejection(store.resumeWorkflowRun(cancelled.id))).toBeInstanceOf(
        WorkflowNotResumableError
      );
    });
    test('running-only event writes explicitly allow paused runs and refuse terminal runs', async () => {
      const run = await create(store);
      const event = {
        workflow_run_id: run.id,
        event_type: 'node_completed' as const,
        step_name: 'build',
        data: { node_output: 'ok' },
      };
      expect(await store.persistWorkflowEventIfRunning(event)).toEqual({ persisted: false });
      await store.claimPendingWorkflowRun(run.id);
      expect(await store.persistWorkflowEventIfRunning(event)).toEqual({ persisted: true });
      await pauseAtAttention(store, run.id);
      expect(await store.persistWorkflowEventIfRunning(event)).toEqual({ persisted: false });
      expect(await store.persistWorkflowEventIfRunning(event, { allowPaused: true })).toEqual({
        persisted: true,
      });
      await store.cancelWorkflowRun(run.id);
      expect(await store.persistWorkflowEventIfRunning(event, { allowPaused: true })).toEqual({
        persisted: false,
      });
      expect((await types(store, run.id)).filter(type => type === 'node_completed')).toHaveLength(
        2
      );
    });
    test('a write bound to a live attempt is refused once a newer row ends or resets that attempt', async () => {
      const run = await running(store);
      const node = (event_type: 'node_started' | 'node_failed', step_name = 'build') =>
        store.persistWorkflowEvent({ workflow_run_id: run.id, event_type, step_name, data: {} });
      const newestId = async (): Promise<string> =>
        (await store.listEventsForRuns([run.id], ['node_started'])).get(run.id)?.at(-1)?.id ?? '';
      const write = (liveAttemptEventId: string) =>
        store.persistWorkflowEventIfRunning(
          { workflow_run_id: run.id, event_type: 'operator_message', step_name: 'build', data: {} },
          { liveAttemptEventId }
        );
      await node('node_started');
      const first = await newestId();
      // Another step's rows, and a loop iteration's retry, leave the attempt live.
      await node('node_started', 'other');
      await store.persistWorkflowEvent({
        workflow_run_id: run.id,
        event_type: 'node_retry_scheduled',
        step_name: 'build',
        data: {},
      });
      expect(await write(first)).toEqual({ persisted: true });
      await node('node_failed');
      expect(await write(first)).toEqual({ persisted: false });
      await node('node_started');
      expect(await write(first)).toEqual({ persisted: false });
      const second = await newestId();
      await store.cancelWorkflowRun(run.id);
      expect(await write(second)).toEqual({ persisted: false });
      expect((await types(store, run.id)).filter(type => type === 'operator_message')).toHaveLength(
        1
      );
    });
    test('write-once checkout fields keep their first value and generic updates refuse terminal status', async () => {
      const run = await create(store);
      const baseline = { kind: 'not_git' as const, sampledAt: wait.waitingSince };
      expect(await store.recordWorkflowRunCheckoutBaseline(run.id, baseline)).toEqual(baseline);
      expect(
        await store.recordWorkflowRunCheckoutBaseline(run.id, {
          ...baseline,
          sampledAt: wait.resumeAt,
        })
      ).toEqual(baseline);
      await store.updateWorkflowRun(run.id, {
        status: 'running',
        output_root: '/first/output',
        working_path: '/first/checkout',
        metadata: { keep: true },
      });
      await store.updateWorkflowRun(run.id, {
        output_root: '/second/output',
        working_path: '/second/checkout',
        metadata: { extra: true },
      });
      const updated = await store.getWorkflowRun(run.id);
      expect(updated).toMatchObject({
        status: 'running',
        completed_at: null,
        output_root: '/first/output',
        working_path: '/first/checkout',
        metadata: { keep: true, extra: true },
      });
      await store.updateWorkflowRun(run.id, {});
      expect(await store.getWorkflowRun(run.id)).toEqual(updated);
      // Exercise the runtime boundary used by untyped SDK consumers.
      for (const status of TERMINAL_WORKFLOW_STATUSES) {
        const terminalUpdate = JSON.parse(JSON.stringify({ status })) as Parameters<
          IWorkflowStore['updateWorkflowRun']
        >[1];
        expect(await rejection(store.updateWorkflowRun(run.id, terminalUpdate))).toMatchObject({
          message: expect.stringContaining('lifecycle writer'),
        });
      }
      expect(await store.getWorkflowRunStatus(run.id)).toBe('running');
    });
    test("an activity stamp moves the run's last activity to now", async () => {
      const run = await running(store);
      await harness.backdate(run.id, { last_activity_at: new Date(Date.now() - 2 * 86_400_000) });
      const before = Date.now();
      await store.updateWorkflowActivity(run.id);
      const stamped = (await store.getWorkflowRun(run.id))?.last_activity_at;
      // SQLite stores whole seconds.
      expect(stamped?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    });
    test('write-back has one winner and release permits another claim', async () => {
      const run = await running(store);
      const results = await eight(() => store.claimWriteback(run.id));
      expect(results.filter(result => result.claimed)).toHaveLength(1);
      await store.releaseWritebackClaim(run.id);
      expect((await store.getWorkflowRun(run.id))?.metadata).not.toHaveProperty(
        'writeback_apply_claimed'
      );
      expect(await store.claimWriteback(run.id)).toEqual({ claimed: true });
    });
  });
}
