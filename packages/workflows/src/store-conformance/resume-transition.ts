import { expect, test } from 'bun:test';
import {
  currentExecutionOwner,
  executionClaim,
  ownerlessResumeCursor,
  WorkflowNotResumableError,
} from '../store';
import { archonBuild } from '@archon/git/archon-build';
import { readArchonBuilds } from '../schemas/archon-builds';
import { readExecutionOwner } from '../schemas/run-metadata';
import { readRunStopRequest } from '../schemas/run-stop-request';
import { readRerunRequests, type RerunRequest } from '../schemas/run-rerun';
import type { WorkflowStoreHarness } from '../store-conformance';
import { pauseAtAttention, testRunOwnerLease } from './fixtures';
const schedule = {
  reason: 'quota',
  resumeAt: '2026-01-02T00:00:00.000Z',
  deadlineAt: '2026-01-03T00:00:00.000Z',
  attempt: 1,
  maxAttempts: 3,
};

export function describeResumeTransitionConformance(getHarness: () => WorkflowStoreHarness): void {
  // A resumer elsewhere must read the process that now executes the run, never the one
  // before it, or it finds nothing answering and starts a second executor.
  test('the claim and every resume record the calling process as owner in the same update', async () => {
    const { store } = getHarness();
    const gone = { execution_owner: { host: 'gone-host', pid: 1 } };
    const run = await store.createWorkflowRun({
      workflow_name: 'owned',
      user_message: '',
      working_path: '/owned',
    });
    await store.updateWorkflowRun(run.id, { metadata: gone });
    const owner = async () => readExecutionOwner((await store.getWorkflowRun(run.id))?.metadata);
    const claimed = await store.claimPendingWorkflowRun(run.id);
    expect(readExecutionOwner(claimed?.metadata)).toEqual(currentExecutionOwner());
    expect(await owner()).toEqual(currentExecutionOwner());

    await store.updateWorkflowRun(run.id, { metadata: gone });
    const running = await store.getWorkflowRun(run.id);
    if (!running) throw new Error('Missing run');
    const resumed = await store.resumeWorkflowRun(
      run.id,
      ownerlessResumeCursor(running, testRunOwnerLease(running.id))
    );
    expect(readExecutionOwner(resumed.metadata)).toEqual(currentExecutionOwner());
    expect(await owner()).toEqual(currentExecutionOwner());

    await store.updateWorkflowRun(run.id, { metadata: gone });
    await store.failWorkflowRun(run.id, 'failed');
    expect(readExecutionOwner((await store.resumeWorkflowRun(run.id)).metadata)).toEqual(
      currentExecutionOwner()
    );
    expect(await owner()).toEqual(currentExecutionOwner());

    await store.updateWorkflowRun(run.id, { metadata: gone });
    // A cancel asked it to stop as it ended; the re-driven child must not stop for that again.
    await store.requestRunStop(run.id, {
      at: new Date().toISOString(),
      by: null,
    });
    await store.cancelFanOutRun(run.id, 'fan_out_orphan');
    await store.recoverCancelledFanOutRun(run.id);
    expect(await owner()).toEqual(currentExecutionOwner());
    expect(readRunStopRequest((await store.getWorkflowRun(run.id))?.metadata)).toBeUndefined();
  });

  test('a run names each Archon that ran it, in order, and one that resumes its own run once', async () => {
    const { store } = getHarness();
    const { version, commit } = await archonBuild();
    const here = { version, commit: commit?.sha };
    const other = { version: '0.0.1', commit: 'abc1234', at: '2026-01-01T00:00:00.000Z' };
    const { id } = await store.createWorkflowRun({ workflow_name: 'built', user_message: '' });
    const builds = async () =>
      readArchonBuilds((await store.getWorkflowRun(id))?.metadata ?? {}).map(
        ({ version, commit, on }) => ({ version, commit, on })
      );
    const resume = async () => {
      await store.failWorkflowRun(id, 'failed');
      await store.resumeWorkflowRun(id);
    };
    expect(await builds()).toEqual([]);
    await store.claimPendingWorkflowRun(id);
    expect(await builds()).toEqual([{ ...here, on: 'start' }]);

    await store.updateWorkflowRun(id, { metadata: { archon_builds: [{ ...other, on: 'start' }] } });
    await resume();
    await resume();
    expect(await builds()).toEqual([
      { version: other.version, commit: other.commit, on: 'start' },
      { ...here, on: 'resume' },
    ]);

    // As an older Archon, which records nothing, leaves the run it started.
    await store.updateWorkflowRun(id, { metadata: { archon_builds: null } });
    await resume();
    expect(await builds()).toEqual([{ ...here, on: 'resume' }]);
  });

  test('a run that fails before it is claimed names the Archon that failed it', async () => {
    const { store } = getHarness();
    const { version, commit } = await archonBuild();
    const { id } = await store.createWorkflowRun({ workflow_name: 'unclaimed', user_message: '' });
    await store.failWorkflowRun(id, 'no usable login', { pendingOnly: true });
    expect(readArchonBuilds((await store.getWorkflowRun(id))?.metadata ?? {})).toEqual([
      { version, commit: commit?.sha, at: expect.any(String), on: 'start' },
    ]);
  });

  test('a resume starts a new active phase and keeps the creation time that listings order by', async () => {
    const { store, backdate } = getHarness();
    const create = (workflow_name: string) =>
      store.createWorkflowRun({ workflow_name, user_message: '' });
    const old = await create('old');
    await store.claimPendingWorkflowRun(old.id);
    await store.failWorkflowRun(old.id, 'failed');
    const creation = new Date(Date.now() - 4 * 3600_000);
    await backdate(old.id, { started_at: creation });
    const newer = await create('newer');
    const resumed = await store.resumeWorkflowRun(old.id);
    expect(resumed.started_at).toEqual(creation);
    expect(resumed.active_phase_started_at?.getTime()).toBeGreaterThan(creation.getTime());
    expect(
      (await store.listWorkflowRuns()).runs
        .filter(run => [old.id, newer.id].includes(run.id))
        .map(run => run.id)
    ).toEqual([newer.id, old.id]);
  });

  test.each([
    { status: 'failed', error: 'original error' },
    { status: 'failed', error: '' },
    { status: 'failed', error: null },
    { status: 'failed', error: undefined },
    { status: 'failed', error: 42 },
    { status: 'paused', error: undefined },
  ] as const)(
    'resume from %j has one winner and preserves cleared failure evidence',
    async ({ status, error }) => {
      const { store } = getHarness();
      const run = await store.createWorkflowRun({
        workflow_name: 'resume',
        user_message: '',
        metadata: { keep: true },
      });
      await store.claimPendingWorkflowRun(run.id);
      if (status === 'failed')
        await store.failWorkflowRun(run.id, typeof error === 'string' ? error : '', {
          exitReason: 'node_error',
        });
      else await pauseAtAttention(store, run.id);
      await store.updateWorkflowRun(run.id, { metadata: { error } });
      const before = (await store.listWorkflowEvents(run.id)).map(event => event.event_type);
      const results = await Promise.allSettled(
        Array.from({ length: 8 }, () => store.resumeWorkflowRun(run.id))
      );
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      for (const result of results)
        if (result.status === 'rejected')
          expect(result.reason).toBeInstanceOf(WorkflowNotResumableError);
      expect(await store.getWorkflowRun(run.id)).toMatchObject({
        status: 'running',
        completed_at: null,
        metadata: { keep: true },
      });
      const metadata = (await store.getWorkflowRun(run.id))?.metadata;
      expect(metadata).not.toHaveProperty('error');
      expect(metadata).not.toHaveProperty('stop_reason');
      // Only the winning resume writes, and a resumed pause is in the feed.
      expect((await store.listWorkflowEvents(run.id)).map(event => event.event_type)).toEqual([
        ...before,
        ...(status === 'failed' ? ['workflow_resumed'] : ['workflow_unpaused']),
      ]);
      if (status === 'failed') {
        const resumed = (await store.listWorkflowEvents(run.id)).find(
          event => event.event_type === 'workflow_resumed'
        );
        expect(resumed?.data).toEqual(typeof error === 'string' && error !== '' ? { error } : {});
      }
    }
  );
  test.each([
    ['failed', false],
    ['failed', true],
    ['paused', false],
    ['running', false],
  ] as const)(
    'resume clears lifecycle metadata and claims only an untriggered failed schedule (%s, triggered=%j)',
    async (status, triggered) => {
      const harness = getHarness();
      const { store } = harness;
      const run = await store.createWorkflowRun({ workflow_name: 'resume', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      if (status === 'failed') await store.failWorkflowRun(run.id, 'quota');
      else if (status === 'paused') await pauseAtAttention(store, run.id);
      const scheduled = {
        ...schedule,
        ...(triggered ? { triggeredAt: '2026-01-01T00:00:00.000Z' } : {}),
      };
      const cleared = {
        error: 'prior failure',
        stop_reason: { reason: 'node_error' },
        tool_call_attention: { calls: [] },
        continuation_retry_at: '2026-01-02T00:00:00.000Z',
        capacity_wait: { since: '2026-01-01T00:00:00.000Z' },
        source_release: { nodeId: 'check', retryAt: '2026-01-02T00:00:00.000Z' },
      };
      await store.updateWorkflowRun(run.id, {
        metadata: { ...cleared, scheduled_resume: scheduled, keep: { nested: true } },
      });
      const creation = new Date('2000-01-01');
      await harness.backdate(run.id, { started_at: creation, last_activity_at: creation });
      const before = await store.listWorkflowEvents(run.id);
      const current = await store.getWorkflowRun(run.id);
      if (!current) throw new Error('Missing run');
      const resumed =
        status === 'running'
          ? await store.resumeWorkflowRun(
              run.id,
              ownerlessResumeCursor(current, testRunOwnerLease(current.id))
            )
          : await store.resumeWorkflowRun(run.id);
      expect(resumed.started_at).toEqual(creation);
      expect(resumed.active_phase_started_at?.getTime()).toBeGreaterThan(creation.getTime());
      expect(resumed.last_activity_at).toEqual(resumed.active_phase_started_at);
      for (const key of Object.keys(cleared)) expect(resumed.metadata).not.toHaveProperty(key);
      expect(resumed.metadata.keep).toEqual({ nested: true });
      expect(executionClaim(resumed.metadata)).not.toBeNull();
      const claimsSchedule = status === 'failed' && !triggered;
      expect(resumed.metadata.scheduled_resume).toEqual(
        claimsSchedule ? { ...scheduled, triggeredAt: expect.any(String) } : scheduled
      );
      const events = (await store.listWorkflowEvents(run.id)).slice(before.length);
      expect(events.map(event => event.event_type)).toEqual([
        'workflow_resumed',
        ...(status === 'paused' ? ['workflow_unpaused'] : []),
        ...(claimsSchedule ? ['quota_resume_triggered'] : []),
      ]);
      expect(events[0]?.data).toEqual({ error: 'prior failure' });
      if (claimsSchedule)
        expect(events.at(-1)?.data).toEqual({
          attempt: schedule.attempt,
          resume_at: schedule.resumeAt,
        });
    }
  );

  test.each([
    ['a step that runs again', true],
    ['another step', false],
  ])(
    'a resume with a rerun records it in the claim, and drops the wait of %s only',
    async (_case, dropped) => {
      const { store } = getHarness();
      const run = await store.createWorkflowRun({ workflow_name: 'rerun', user_message: '' });
      await store.claimPendingWorkflowRun(run.id);
      for (const step_name of ['before', 'checks'])
        await store.persistWorkflowEvent({
          workflow_run_id: run.id,
          event_type: 'node_completed',
          step_name,
          data: { node_output: 'red' },
        });
      await store.persistWorkflowEvent({
        workflow_run_id: run.id,
        event_type: 'node_failed',
        step_name: 'verdict',
        data: { error: 'red' },
      });
      await pauseAtAttention(store, run.id);
      const paused = await store.getWorkflowRun(run.id);
      const request: RerunRequest = {
        steps: ['checks'],
        reason: null,
        requested: {
          at: '2026-01-01T00:00:00.000Z',
          via: 'cli',
          by: null,
          byProof: null,
          fromRun: null,
        },
      };
      const exec = (id: string) => ({ id, kind: 'exec', runtime: 'sh' }) as const;
      const resumed = await store.resumeWorkflowRun(run.id, undefined, undefined, {
        request,
        steps: [
          { node: exec('checks'), invalidatingDeps: [] },
          { node: exec('verdict'), invalidatingDeps: ['checks'] },
          ...(dropped
            ? [{ node: { id: 'ask', kind: 'wait' } as const, invalidatingDeps: ['checks'] }]
            : []),
        ],
      });
      const snapshot = await store.getDagResumeSnapshot(run.id);
      expect([...snapshot.completedNodeOutputs.keys()]).toEqual(['before']);
      expect([...snapshot.failedNodes.keys()]).toEqual([]);
      expect(readRerunRequests(await store.listWorkflowEvents(run.id))).toEqual([request]);
      const staysOpen = Object.assign({}, paused?.metadata.wait, { staysOpen: true });
      expect(resumed.metadata.wait).toEqual(dropped ? undefined : staysOpen);
    }
  );
}
