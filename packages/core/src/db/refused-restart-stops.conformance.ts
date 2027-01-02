/**
 * Conformance for where a refused restart shows (`refusalStopRun` in `item-stops.ts`), run by
 * the SQLite and PostgreSQL integration tests: on the stop of the run it restarts, so
 * attention lists that run once, and on its own only where no stop of its item is listed, until that run's failure ends.
 */
import { expect, test } from 'bun:test';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { readItemStopped } from '@archon/workflows/schemas/run-metadata';
import {
  RESTART_BINDING_ID,
  RESTART_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { itemDeps, type Harness } from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import { starts } from './start-limits.conformance';

export function describeSqlRefusedRestartStopConformance(
  makeHarness: () => Promise<Harness>
): void {
  test('a refused restart of a completed, cancelled or failed step shows once, on its stop', async () => {
    const harness = await makeHarness();
    try {
      const completed = await completeOnItem(harness, 'plan', 'done', undefined, 'pr-r1');
      const cancelled = await createOnItem(harness, 'plan', 'pr-r2');
      await harness.store.cancelWorkflowRun(cancelled);
      const failed = await failOnItem(harness, 'plan', 'pr-r3');
      for (const [runId, key] of [
        [completed, 'pr-r1'],
        [cancelled, 'pr-r2'],
        [failed, 'pr-r3'],
      ] as const) {
        const receiptId = await refuseRestart(harness, runId, key);
        expect(await entriesOn(harness, key)).toEqual([
          expect.objectContaining({
            kind: 'stopped',
            stoppedIn: expect.objectContaining({ runId }),
            // With what failed, as the refused start's own entry carried it.
            refused: [
              expect.objectContaining({
                receiptId,
                bindingId: RESTART_BINDING_ID,
                problem: "workflow 'plan' is not in this project",
              }),
            ],
            restartable: true,
          }),
        ]);
      }
    } finally {
      await harness.close();
    }
  });

  test('a run restarted again shows only its latest refusal, and none once a restart is accepted', async () => {
    const harness = await makeHarness();
    try {
      const runId = await createOnItem(harness, 'plan', 'pr-r4');
      await harness.store.cancelWorkflowRun(runId);
      await refuseRestart(harness, runId, 'pr-r4', 1);
      const second = await refuseRestart(harness, runId, 'pr-r4', 2);
      expect(await entriesOn(harness, 'pr-r4')).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          refused: [expect.objectContaining({ receiptId: second })],
        }),
      ]);
      // A third restart is accepted and waits for preparation: no refusal stands beside it.
      await acceptRestart(harness, runId, 'pr-r4', 3);
      const run = await harness.store.getWorkflowRun(runId);
      expect(readItemStopped(run?.metadata ?? {})?.refused).toBeUndefined();
      const entries = await entriesOn(harness, 'pr-r4');
      expect(entries.some(entry => 'kind' in entry && entry.kind === 'refused_start')).toBe(false);
      expect(entries).not.toContainEqual(expect.objectContaining({ restartable: true }));
    } finally {
      await harness.close();
    }
  });

  test('a refused restart no stop records is listed on its own, or on its item stop while one is listed', async () => {
    const harness = await makeHarness();
    try {
      // A launch failure is a failed-run entry, which shows no refusal.
      const launch = await createOnItem(harness, 'plan', 'pr-r5');
      await harness.store.claimPendingWorkflowRun(launch);
      await harness.store.failWorkflowRun(launch, 'failed', { exitReason: 'launch_failed' });
      const launchRefusal = await refuseRestart(harness, launch, 'pr-r5');
      expect(readItemStopped((await harness.store.getWorkflowRun(launch))?.metadata ?? {})).toBe(
        undefined
      );
      expect(await harness.store.listRefusedStarts()).toContainEqual(
        expect.objectContaining({ receiptId: launchRefusal, restartOf: launch, causedBy: null })
      );

      // A refusal an older binary wrote, which recorded no stop on the restarted run: the
      // run's stop is still listed, so it shows there and the item is one entry.
      const cancelled = await createOnItem(harness, 'plan', 'pr-r6');
      await harness.store.cancelWorkflowRun(cancelled);
      const older = await refuseRestart(harness, cancelled, 'pr-r6');
      await harness.db.query(
        "UPDATE remote_agent_workflow_runs SET metadata = '{}' WHERE id = $1",
        [cancelled]
      );
      const entries = await entriesOn(harness, 'pr-r6');
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: cancelled }),
          refusedStarts: [expect.objectContaining({ receiptId: older, restartOf: cancelled })],
        }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('whatever closes a failure closes its refused restarts, and not another start it caused', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const { claimed } = starts(harness);
      const act = { via: 'cli', by: null, byProof: null, fromRun: null } as const;
      const closedBy: Record<string, (key: string, itemId: string) => Promise<unknown>> = {
        step: async key => completeOnItem(harness, 'quick', 'done', undefined, key),
        'item end': (key, itemId) =>
          store.recordItemEnd({ itemId, key, reason: 'Not needed.', ...act }),
        merge: async (key, itemId) =>
          store.recordItemMerge({
            projectKey: (await store.getItem(itemId))?.projectKey ?? '',
            key,
            change: 'https://example.test/pull/1',
            commit: null,
            at: new Date().toISOString(),
            via: 'cli',
            fromRun: null,
          }),
        abandon: async key => store.cancelWorkflowRun(failures[key] ?? ''),
      };
      const failures: Record<string, string> = {};
      const standingOn = async (key: string) =>
        (await store.listRefusedStarts(key)).map(start => start.receiptId);
      const stopNames = async (runId: string) =>
        (readItemStopped((await store.getWorkflowRun(runId))?.metadata ?? {})?.refused ?? []).map(
          refusal => refusal.receiptId
        );
      for (const [key, close] of Object.entries(closedBy)) {
        const failed = await failOnItem(harness, 'build', key);
        failures[key] = failed;
        const identity = await claimed(key, {}, { source: RUN_FAILED_SOURCE_ACTOR, id: failed });
        await store.failStartBindingPreparation({
          ...identity,
          error: 'workflow_unknown',
          refusal: 'workflow_unknown',
        });
        const restart = await refuseRestart(harness, failed, key);
        expect((await standingOn(key)).sort(), key).toEqual([identity.receiptId, restart].sort());
        expect((await stopNames(failed)).sort(), key).toEqual([identity.receiptId, restart].sort());
        await close(key, (await store.getWorkflowRun(failed))?.item_id ?? '');
        // Its own record, which the run's page and the item read print, names it no longer either.
        expect(await stopNames(failed), key).toEqual([identity.receiptId]);
        // Work opens the item again, so nothing is hidden by its end alone.
        await createOnItem(harness, 'deploy', key);
        expect(await standingOn(key), key).toEqual([identity.receiptId]);
        // A restart refused once the failure had closed was asked for since: it is listed.
        const since = await refuseRestart(harness, failed, key, 1);
        expect(await standingOn(key), key).toContain(since);
      }
    } finally {
      await harness.close();
    }
  });
}

/** The attention entries on item `key`. */
async function entriesOn(harness: Harness, key: string) {
  const { queue } = itemDeps(harness);
  return (await listAttentionQueue(queue)).filter(
    entry => 'kind' in entry && entry.item?.key === key
  );
}

/**
 * Accept a restart of run `runId` on item `key`, or on none, as `runRestart` writes it, received `second`
 * seconds into a fixed minute so restarts keep their order on SQLite. Its binding is left
 * unprepared.
 */
export async function acceptRestart(harness: Harness, runId: string, key?: string, second = 0) {
  const receiptId = crypto.randomUUID();
  await harness.store.acceptStartReceipt({
    receipt: {
      id: receiptId,
      sourceInstanceId: RESTART_SOURCE_ACTOR,
      deliveryId: null,
      contentDigest: receiptId,
      receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
      occurredAt: null,
      sourceActor: { source: RESTART_SOURCE_ACTOR, id: runId },
      ...(key === undefined ? {} : { itemKey: key }),
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: RESTART_BINDING_ID,
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource: 'plan',
        overlap: 'queue',
        launch: { cwd: '/c', workflowName: 'plan', inputs: {}, isolation: { kind: 'in-place' } },
      },
    ],
  });
  return receiptId;
}

/** A restart of run `runId` that preparation refuses: its workflow is gone. */
export async function refuseRestart(harness: Harness, runId: string, key: string, second = 0) {
  const receiptId = await acceptRestart(harness, runId, key, second);
  const identity = { receiptId, bindingId: RESTART_BINDING_ID, ownerId: 'owner' };
  await harness.store.claimStartBindingPreparation(identity);
  await harness.store.failStartBindingPreparation({
    ...identity,
    error: 'workflow_unknown',
    refusal: 'workflow_unknown',
    problem: "workflow 'plan' is not in this project",
  });
  return receiptId;
}
