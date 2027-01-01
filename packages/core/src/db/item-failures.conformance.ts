/**
 * Conformance for when a failed run on an item leaves attention, on the SQL stores: a step, a run
 * that observes the item and a run that failed at launch follow one rule. Each stays listed until
 * a later step on the item completes or a person abandons it, and is held back while a restart,
 * a resume or a superseding run repairs it. Runs follow each other at once, so on SQLite they
 * share one second.
 */
import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import {
  listAttentionQueue,
  type AttentionQueueItem,
  type AttentionQueueSource,
} from '@archon/workflows/attention-queue';
import { readItemOfRun } from '@archon/workflows/item-read';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { FAILED_RUN_EVENT_TYPES, readFailedResume } from '@archon/workflows/failed-run-resume';
import {
  failureClosed,
  readFailedRunWayOn,
  refusedResume,
} from '@archon/workflows/failed-run-way-on';
import { failedRunWayOnLines } from '@archon/workflows/run-failed-text';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
  itemStoppedMetadata,
} from '@archon/workflows/schemas/run-metadata';
import {
  RESOURCE_START_METADATA_KEY,
  RESTART_BINDING_ID,
  RUN_ENDED_SOURCE_ACTOR,
  RUN_FAILED_SOURCE_ACTOR,
} from '@archon/workflows/schemas/resource-start';
import { observesItemMetadata } from '@archon/workflows/schemas/item-role';
import type { StoppedItemRunsScope } from '@archon/workflows/store';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import {
  ask,
  completeWithAsks,
  deleteByAge,
  itemDeps,
  type Harness,
} from './item-asks.conformance';
import { completeOnItem, createOnItem, failOnItem } from './item-stops.conformance';
import { checks, completeWithWaits } from './item-waits.conformance';
import { acceptRestart, refuseRestart } from './refused-restart-stops.conformance';
import { starts } from './start-limits.conformance';

/** A failure of each kind on item `key`, and the entry attention lists it as. */
const FAILURES = {
  step: { entry: 'stopped', observes: false },
  observer: { entry: 'run-failed', observes: true },
  launch: { entry: 'run-failed', observes: false },
} as const;
type FailureKind = keyof typeof FAILURES;
const KINDS = Object.keys(FAILURES) as FailureKind[];

async function fail(
  harness: Harness,
  kind: FailureKind,
  key: string,
  path?: string
): Promise<string> {
  const { store } = harness;
  const id = await createOnItem(harness, 'build', key, FAILURES[kind].observes);
  if (kind === 'launch') {
    await store.failWorkflowRun(id, 'no checkout', {
      pendingOnly: true,
      exitReason: 'launch_failed',
    });
    return id;
  }
  await store.claimPendingWorkflowRun(id, path);
  await store.failWorkflowRun(id, 'boom');
  return id;
}

const refOf = (kind: FailureKind, runId: string): string => `${FAILURES[kind].entry}:${runId}`;

async function claimAndFail({ store }: Harness, runId: string): Promise<void> {
  await store.claimPendingWorkflowRun(runId);
  await store.failWorkflowRun(runId, 'boom again');
}

async function claimAndComplete({ store }: Harness, runId: string): Promise<void> {
  await store.claimPendingWorkflowRun(runId);
  await store.completeWorkflowRun(runId, { duration_ms: 1 });
}

type Scope = Parameters<NonNullable<AttentionQueueSource['itemsWithoutRun']>>[0];

/** The entries attention lists on item `key`, or those a watch read of `scope` lists there. */
async function entriesOn(
  harness: Harness,
  key: string,
  scope?: Scope
): Promise<AttentionQueueItem[]> {
  const { queue } = itemDeps(harness);
  const read =
    scope === undefined ? await listAttentionQueue(queue) : await queue.itemsWithoutRun?.(scope);
  return (read ?? []).flatMap(entry => ('kind' in entry && entry.item?.key === key ? [entry] : []));
}

/** The refs of the failures, stops and refused starts listed on item `key`. */
export async function listed(harness: Harness, key: string, scope?: Scope): Promise<string[]> {
  return (await entriesOn(harness, key, scope)).flatMap(entry =>
    ['stopped', 'run_failed', 'refused_start'].includes(entry.kind) ? [entry.ref] : []
  );
}

/** What failed run `runId` says when it is read on its own, and whether its page restarts it. */
export async function saidBy({ store }: Harness, runId: string) {
  const run = await store.getWorkflowRun(runId);
  if (run === null) throw new Error(`no run ${runId}`);
  const events = (await store.listEventsForRuns([runId], FAILED_RUN_EVENT_TYPES)).get(runId) ?? [];
  const wayOn = await readFailedRunWayOn(store, run, await readFailedResume(store, run, events));
  return {
    lines: wayOn === null ? [] : failedRunWayOnLines(runId, wayOn),
    restartable: refusedResume(runId, wayOn, { page: true })?.restartable,
    way: wayOn?.on,
    /** What the console's page says in place of Resume, null while it offers one. */
    closed: failureClosed(wayOn),
  };
}

const standing = async (harness: Harness, runId: string) =>
  (await readItemOfRun(itemDeps(harness).queue, runId))?.standing;

const itemIdOf = async ({ store }: Harness, runId: string): Promise<string> =>
  (await store.getWorkflowRun(runId))?.item_id ?? '';

/**
 * Prepare the accepted restart `receiptId` as run launch: a new run of the failed run's workflow
 * on its item, or on none, recorded as `runRestart` records it. A `continue` hand-off records the run that
 * handed the checkout on as the one it continues; any other restart supersedes the failed run.
 */
export async function prepareRestart(
  harness: Harness,
  receiptId: string,
  key: string | undefined,
  { of, handedOnBy, observes = false }: { of: string; handedOnBy?: string; observes?: boolean }
) {
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const prepared = launch();
  const owned = { receiptId, bindingId: RESTART_BINDING_ID, ownerId: 'owner' };
  await harness.store.claimStartBindingPreparation(owned);
  const result = await harness.store.completeStartBindingPreparation({
    ...owned,
    launch: {
      ...prepared,
      run: {
        ...prepared.run,
        workflow_name: 'build',
        ...(key === undefined ? {} : { item_key: key }),
        adopted_from_run_id: handedOnBy ?? of,
        metadata: {
          ...observesItemMetadata({ observes }),
          [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId: RESTART_BINDING_ID },
          [CONTINUATION_METADATA_KEY]: {
            mode:
              handedOnBy === undefined ? CONTINUATION_MODES.supersede : CONTINUATION_MODES.adopt,
          },
        },
      },
    },
  });
  return { runId: prepared.run.id, status: result?.status };
}

/** Put run `runId` in the conversation a `/reset` closes. */
async function joinConversation({ db }: Harness, runId: string): Promise<void> {
  await db.query(
    'UPDATE remote_agent_workflow_runs SET parent_conversation_id = $1 WHERE id = $2',
    [CONFORMANCE_CONVERSATION_ID, runId]
  );
}

/** A new run on item `key` that supersedes `runId`, as `--supersedes` creates it. */
async function supersede(harness: Harness, runId: string, key: string, observes = false) {
  const run = await harness.store.createWorkflowRun({
    workflow_name: 'other',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    item_key: key,
    adopted_from_run_id: runId,
    metadata: {
      ...observesItemMetadata({ observes }),
      [CONTINUATION_METADATA_KEY]: { mode: CONTINUATION_MODES.supersede },
    },
  });
  return run.id;
}

export function describeSqlItemFailureConformance(makeHarness: () => Promise<Harness>): void {
  const withHarness = (name: string, body: (harness: Harness) => Promise<void>): void => {
    test(`failure on an item: ${name}`, async () => {
      const harness = await makeHarness();
      try {
        await body(harness);
      } finally {
        await harness.close();
      }
    });
  };

  withHarness(
    'a failure is listed beside an open question or an open wait another run left',
    async harness => {
      for (const kind of KINDS) {
        await completeWithAsks(harness, [ask('Keep the flag?')], { item: `asked-${kind}` });
        const beside = await fail(harness, kind, `asked-${kind}`);
        expect(
          (await entriesOn(harness, `asked-${kind}`)).map(entry => String(entry.kind)).sort()
        ).toEqual(['ask', kind === 'step' ? 'stopped' : 'run_failed'].sort());
        expect(await standing(harness, beside)).toMatchObject({ state: 'waiting' });

        await completeWithWaits(harness, [checks('ci')], { item: `waited-${kind}` });
        const waited = await fail(harness, kind, `waited-${kind}`);
        expect(await listed(harness, `waited-${kind}`)).toEqual([refOf(kind, waited)]);
        expect(await standing(harness, waited)).toMatchObject({ state: 'waiting' });
      }
    }
  );

  withHarness(
    'a later step that starts, fails or is cancelled leaves a failure listed; one of any workflow that completes ends it for good',
    async harness => {
      for (const kind of KINDS) {
        const key = `later-${kind}`;
        // Started before the failure and completed after it: "later" is when it completed.
        const overlapping = await createOnItem(harness, 'overlapping', key);
        const failed = await fail(harness, kind, key);
        const ref = refOf(kind, failed);
        const scope = { shown: [], changed: [failed] };
        const live = await createOnItem(harness, 'review', key);
        expect(await listed(harness, key)).toEqual([ref]);
        // A watch read lists it behind the later step as the whole read does.
        expect(await listed(harness, key, { shown: [], changed: [live] })).toEqual([ref]);
        await claimAndFail(harness, live);
        expect((await listed(harness, key)).sort()).toEqual([ref, `stopped:${live}`].sort());
        expect((await listed(harness, key, scope)).sort()).toEqual([ref, `stopped:${live}`].sort());
        // The step that started before the failure still waits, which the item's standing says.
        expect(await standing(harness, failed)).toMatchObject({ state: 'queued' });
        await harness.store.cancelWorkflowRun(await createOnItem(harness, 'review', key));
        expect(await listed(harness, key)).toContain(ref);

        await claimAndComplete(harness, overlapping);
        expect(await listed(harness, key)).not.toContain(ref);
        expect(await listed(harness, key)).not.toContain(`stopped:${live}`);
        await deleteByAge(harness, overlapping);
        expect(await listed(harness, key)).not.toContain(ref);
        expect((await harness.store.getWorkflowRun(failed))?.status).toBe('failed');
      }
    }
  );

  withHarness('a listed failure says of itself what its entry says', async harness => {
    const cases = [
      ...KINDS.map(kind => ({ kind, path: undefined, goesOnBy: 'restart' })),
      { kind: 'step' as const, path: tmpdir(), goesOnBy: 'resume' },
    ];
    for (const { kind, path, goesOnBy } of cases) {
      const key = `said-${kind}-${goesOnBy}`;
      const failed = await fail(harness, kind, key, path);
      const [entry] = await entriesOn(harness, key);
      if (entry?.kind !== 'stopped' && entry?.kind !== 'run_failed')
        throw new Error(`no failure is listed on ${key}`);
      const { lines } = await saidBy(harness, failed);
      expect(lines.join('\n')).toContain(`archon workflow ${goesOnBy} --run ${failed}`);
      expect(lines.join('\n')).toContain(`archon workflow abandon --run ${failed}`);
      expect(attentionItemWithoutRunLines(entry)).toEqual(expect.arrayContaining(lines));
    }
  });

  withHarness('of several failures listed, the item stands at the last started', async harness => {
    const first = await fail(harness, 'step', 'several');
    const second = await failOnItem(harness, 'review', 'several');
    expect(await listed(harness, 'several')).toEqual([`stopped:${first}`, `stopped:${second}`]);
    expect(await standing(harness, first)).toMatchObject({ state: 'failed', runId: second });
  });

  withHarness('a resume holds a failure back, and failing again lists it once', async harness => {
    const { store } = harness;
    for (const kind of ['step', 'observer'] as const) {
      const key = `resumed-${kind}`;
      const failed = await fail(harness, kind, key);
      await store.resumeWorkflowRun(failed);
      expect(await listed(harness, key)).toEqual([]);
      await store.failWorkflowRun(failed, 'boom again');
      expect(await listed(harness, key)).toEqual([refOf(kind, failed)]);
      // A failure that ended, and whose run is resumed and fails again, is a new failure.
      await claimAndComplete(harness, await createOnItem(harness, 'review', key));
      expect(await listed(harness, key)).toEqual([]);
      await store.resumeWorkflowRun(failed);
      await store.failWorkflowRun(failed, 'boom once more');
      expect(await listed(harness, key)).toEqual([refOf(kind, failed)]);
    }
  });

  // One database per case: each walks a restart through every state.
  for (const { kind, continues } of [
    ...KINDS.map(kind => ({ kind, continues: false })),
    { kind: 'step' as const, continues: true },
  ])
    withHarness(
      `a restart of a failed ${kind}${continues ? ' that continues a hand-off' : ''} holds it back while it waits or runs, and leaves one entry when it fails and none when it completes`,
      async harness => {
        const { store } = harness;
        const { start } = resourceStartFixtures(
          CONFORMANCE_CODEBASE_ID,
          CONFORMANCE_CONVERSATION_ID
        );
        for (const end of ['fails', 'completes', 'is cancelled'] as const) {
          const key = `${kind}-${String(continues)}-${end.replace(' ', '-')}`;
          const handedOnBy = continues
            ? await completeOnItem(harness, 'plan', 'planned', undefined, key)
            : undefined;
          const failed = await fail(harness, kind, key);
          const ref = refOf(kind, failed);
          const during = async (state: string) => {
            expect(await listed(harness, key), `${key} ${state}`).toEqual([]);
            expect(await listed(harness, key, { shown: [failed], changed: [] })).toEqual([]);
            const said = await saidBy(harness, failed);
            expect(said.restartable, state).toBe(false);
            expect(said.lines.join('\n'), state).not.toContain('workflow restart');
          };
          const holder = start();
          await store.admitResourceStart({ ...holder, resource: 'plan' });
          const receiptId = await acceptRestart(harness, failed, key);
          await during('pending');
          const { runId, status } = await prepareRestart(harness, receiptId, key, {
            of: failed,
            handedOnBy,
            observes: kind === 'observer',
          });
          expect(status).toBe('queued');
          await during('queued');
          await store.cancelWorkflowRun(holder.launch.run.id);
          await store.drainResourceStarts({ resource: 'plan', hostId: 'host' });
          expect((await store.getWorkflowRun(runId))?.status).toBe('pending');
          await during('admitted');
          await store.claimPendingWorkflowRun(runId);
          await during('running');

          const scope = { shown: [], changed: [runId] };
          if (end === 'completes') {
            await store.completeWorkflowRun(runId, { duration_ms: 1 });
            expect(await listed(harness, key)).toEqual([]);
          } else if (end === 'fails') {
            await store.failWorkflowRun(runId, 'boom again');
            const again = refOf(kind === 'observer' ? 'observer' : 'step', runId);
            expect(await listed(harness, key), key).toEqual([again]);
            expect(await listed(harness, key, scope)).toEqual([again]);
            // Closing the one entry leaves none: the older failure went with the restart's.
            await store.cancelWorkflowRun(runId);
            expect(await listed(harness, key)).toEqual([]);
          } else {
            // A cancelled restart ended nothing, so the failure is listed again.
            await store.cancelWorkflowRun(runId);
            expect(await listed(harness, key), key).toContain(ref);
            expect(await listed(harness, key, scope)).toContain(ref);
            expect(await saidBy(harness, failed)).toMatchObject({ restartable: true });
          }
        }
      }
    );

  withHarness(
    'a run restarted again after its restart failed, or resumed then, is still one failure',
    async harness => {
      const { store } = harness;
      for (const kind of KINDS) {
        const key = `again-${kind}`;
        const failed = await fail(harness, kind, key);
        const observes = kind === 'observer';
        const restart = async (of: string): Promise<string> => {
          const receiptId = await acceptRestart(harness, of, key);
          expect(await listed(harness, key), 'accepted').toEqual([]);
          const { runId } = await prepareRestart(harness, receiptId, key, { of, observes });
          expect(await listed(harness, key), 'prepared').toEqual([]);
          return runId;
        };
        const again = (runId: string) => [refOf(observes ? 'observer' : 'step', runId)];
        // The third restarts a restart, and the fourth the first run again.
        const first = await restart(failed);
        await claimAndFail(harness, first);
        expect(await listed(harness, key)).toEqual(again(first));
        for (const of of [failed, first, failed]) {
          const next = await restart(of);
          await claimAndFail(harness, next);
          expect(await listed(harness, key)).toEqual(again(next));
        }
        if (kind !== 'launch') {
          await store.resumeWorkflowRun(failed);
          expect(await listed(harness, key), 'resumed').toEqual([]);
          await store.failWorkflowRun(failed, 'boom again');
          expect(await listed(harness, key)).toEqual(again(failed));
        }
        await claimAndComplete(harness, await restart(failed));
        expect(await listed(harness, key)).toEqual([]);
      }
    }
  );

  withHarness(
    'a step that completes past a failure started after it shows the stop it recorded',
    async harness => {
      const { store } = harness;
      const { claimed } = starts(harness);
      const key = 'overtaken';
      const older = await fail(harness, 'step', key);
      const newer = await failOnItem(harness, 'review', key);
      await store.resumeWorkflowRun(older);
      await store.completeWorkflowRun(older, { duration_ms: 1 }, itemStoppedMetadata('Replan.'), {
        outcome: { kind: 'enum', value: 'replan' },
      });
      const expectStop = async (): Promise<void> => {
        expect(await listed(harness, key)).toEqual([`stopped:${older}`]);
        expect(await standing(harness, older)).toMatchObject({ state: 'stopped', runId: older });
      };
      await expectStop();
      // A watch read that names only the other run finds the stop through their item.
      expect(await listed(harness, key, { shown: [], changed: [newer] })).toEqual([
        `stopped:${older}`,
      ]);
      // The stop shows a start its run caused that was refused, so that start is not listed too.
      const identity = await claimed(key, {}, { source: RUN_ENDED_SOURCE_ACTOR, id: older });
      await store.failStartBindingPreparation({
        ...identity,
        error: 'workflow_unknown',
        refusal: 'workflow_unknown',
        problem: "workflow 'w' is not in this project",
      });
      await expectStop();
      expect(await store.listRefusedStarts()).toEqual([]);
      // Deleting the run whose failure ended moves the item on no more than the run did.
      await deleteByAge(harness, newer);
      await expectStop();
    }
  );

  // A person can abandon the newer of two failures before or after the older run completes.
  for (const close of ['abandon', '/reset'] as const) {
    const abandon = async (harness: Harness, runId: string): Promise<void> => {
      if (close === 'abandon') {
        await harness.store.cancelWorkflowRun(runId);
        return;
      }
      await joinConversation(harness, runId);
      const cancelled = await harness.store.cancelResumableRunsForConversation(
        CONFORMANCE_CONVERSATION_ID
      );
      expect(cancelled.map(run => run.id)).toEqual([runId]);
    };

    const stopWith = ({ store }: Harness, runId: string) =>
      store.completeWorkflowRun(runId, { duration_ms: 1 }, itemStoppedMetadata('Replan.'));
    const running = async (harness: Harness, workflow: string, key: string): Promise<string> => {
      const runId = await createOnItem(harness, workflow, key);
      await harness.store.claimPendingWorkflowRun(runId);
      return runId;
    };
    /** The whole read and a watch read that names only `changed` list exactly the stop `runId`. */
    const expectStop = async (
      harness: Harness,
      key: string,
      changed: string,
      runId?: string
    ): Promise<void> => {
      const refs = runId === undefined ? [] : [`stopped:${runId}`];
      expect(await listed(harness, key), key).toEqual(refs);
      expect(await listed(harness, key, { shown: [], changed: [changed] }), key).toEqual(refs);
    };

    withHarness(
      `a failure closed by ${close} shows the stop of an earlier step that ended after it started`,
      async harness => {
        const { store } = harness;
        for (const order of ['before', 'after'] as const) {
          const key = `closed-${order}`;
          const older = await fail(harness, 'step', key);
          const newer = await failOnItem(harness, 'review', key);
          if (order === 'before') await abandon(harness, newer);
          await store.resumeWorkflowRun(older);
          await stopWith(harness, older);
          if (order === 'after') await abandon(harness, newer);
          await expectStop(harness, key, newer, older);
          expect(await standing(harness, older)).toMatchObject({ state: 'stopped', runId: older });
          await deleteByAge(harness, newer);
          await expectStop(harness, key, older, older);
        }

        // The newer step still runs when the older one ends.
        const older = await running(harness, 'plan', 'live');
        const newer = await running(harness, 'build', 'live');
        await stopWith(harness, older);
        await store.failWorkflowRun(newer, 'boom');
        await expectStop(harness, 'live', older, newer);
        await abandon(harness, newer);
        await expectStop(harness, 'live', newer, older);
        // A step that starts after that answers the stop, also once its own failure is closed.
        const next = await failOnItem(harness, 'review', 'live');
        await abandon(harness, next);
        await expectStop(harness, 'live', next);

        const cancelled = await running(harness, 'plan', 'cancelled');
        const failed = await failOnItem(harness, 'build', 'cancelled');
        await store.cancelWorkflowRun(cancelled);
        await expectStop(harness, 'cancelled', cancelled, failed);
        await abandon(harness, failed);
        await expectStop(harness, 'cancelled', failed, cancelled);
      }
    );

    // Both runs share a second on SQLite, as a step a rule starts does with the one it follows.
    withHarness(
      `a failure closed by ${close} brings back no stop from before it started`,
      async harness => {
        const answered = await completeOnItem(harness, 'plan', 'replan', 'Replan.', 'answered');
        const next = await failOnItem(harness, 'build', 'answered');
        await expectStop(harness, 'answered', answered, next);
        await abandon(harness, next);
        await expectStop(harness, 'answered', next);
        await deleteByAge(harness, next);
        await expectStop(harness, 'answered', answered);
      }
    );

    withHarness(
      `${close} closes a failure with a refused restart of an earlier run of it`,
      async harness => {
        const first = await fail(harness, 'step', 'chain');
        const accepted = await acceptRestart(harness, first, 'chain', 1);
        const { runId } = await prepareRestart(harness, accepted, 'chain', { of: first });
        await claimAndFail(harness, runId);
        await refuseRestart(harness, first, 'chain', 2);
        expect(await listed(harness, 'chain')).toEqual([`stopped:${runId}`]);
        await abandon(harness, runId);
        expect(await listed(harness, 'chain')).toEqual([]);
        expect(await standing(harness, runId)).toMatchObject({ state: 'resting' });
      }
    );
  }

  withHarness(
    'of overlapping steps an item stands at the newest, or at the last to outlast its ended failure',
    async harness => {
      const { store } = harness;
      const start = async (workflow: string, key: string): Promise<string> => {
        const runId = await createOnItem(harness, workflow, key);
        await store.claimPendingWorkflowRun(runId);
        return runId;
      };
      const stop = (runId: string) =>
        store.completeWorkflowRun(runId, { duration_ms: 1 }, itemStoppedMetadata('Replan.'));

      const older = await start('plan', 'completed');
      const newer = await start('build', 'completed');
      await stop(newer);
      await stop(older);
      expect(await listed(harness, 'completed')).toEqual([`stopped:${newer}`]);

      const first = await start('plan', 'three');
      const second = await start('build', 'three');
      await stop(second);
      const third = await failOnItem(harness, 'review', 'three');
      await stop(first);
      expect(await listed(harness, 'three')).toEqual([`stopped:${first}`]);
      expect(await listed(harness, 'three', { shown: [], changed: [third] })).toEqual([
        `stopped:${first}`,
      ]);
    }
  );

  withHarness('a superseding run repairs a failure as a restart does', async harness => {
    const { store } = harness;
    const failed = await fail(harness, 'step', 'superseded');
    expect(await saidBy(harness, failed)).toMatchObject({ restartable: true });
    const next = await supersede(harness, failed, 'superseded');
    expect(await listed(harness, 'superseded')).toEqual([]);
    const superseded = await saidBy(harness, failed);
    expect(superseded.restartable).toBe(false);
    expect(superseded.lines.join('\n')).toContain(next);
    await claimAndFail(harness, next);
    expect(await listed(harness, 'superseded')).toEqual([`stopped:${next}`]);
    // A run that adopts the failed one is a step like any other, and hides nothing.
    const adopter = await store.createWorkflowRun({
      workflow_name: 'other',
      user_message: '',
      codebase_id: CONFORMANCE_CODEBASE_ID,
      item_key: 'superseded',
      adopted_from_run_id: next,
      metadata: { [CONTINUATION_METADATA_KEY]: { mode: CONTINUATION_MODES.adopt } },
    });
    expect(await listed(harness, 'superseded')).toEqual([`stopped:${next}`]);
    await claimAndComplete(harness, adopter.id);
    expect(await listed(harness, 'superseded')).toEqual([]);
  });

  withHarness(
    'a completed observing run ends only the failure it restarts or supersedes',
    async harness => {
      const key = 'observed';
      const step = await fail(harness, 'step', key);
      const restarted = await fail(harness, 'observer', key);
      const superseded = await fail(harness, 'observer', key);
      const other = await fail(harness, 'observer', key);
      const all = [
        refOf('step', step),
        ...[restarted, superseded, other].map(id => refOf('observer', id)),
      ];
      expect((await listed(harness, key)).sort()).toEqual([...all].sort());
      await claimAndComplete(harness, await createOnItem(harness, 'build', key, true));
      expect((await listed(harness, key)).sort()).toEqual([...all].sort());

      const receiptId = await acceptRestart(harness, restarted, key);
      const restart = await prepareRestart(harness, receiptId, key, {
        of: restarted,
        observes: true,
      });
      await claimAndComplete(harness, restart.runId);
      await claimAndComplete(harness, await supersede(harness, superseded, key, true));
      expect((await listed(harness, key)).sort()).toEqual(
        [refOf('step', step), refOf('observer', other)].sort()
      );
    }
  );

  withHarness(
    'abandoning a failure closes it once, with its refused restarts, and leaves its item at rest',
    async harness => {
      const { store } = harness;
      for (const kind of KINDS) {
        const key = `abandoned-${kind}`;
        const failed = await fail(harness, kind, key);
        await refuseRestart(harness, failed, key);
        await store.cancelWorkflowRun(failed);
        expect(await listed(harness, key), key).toEqual([]);
        expect(
          (await store.listRefusedStarts()).filter(start => start.restartOf === failed)
        ).toEqual([]);
        expect(await standing(harness, failed)).toMatchObject({ state: 'resting' });
      }
      // A failure whose outcome is unknown closes the same way.
      const unknown = await createOnItem(harness, 'build', 'abandoned-unknown');
      await store.claimPendingWorkflowRun(unknown);
      await store.failWorkflowRun(unknown, 'timed out', { exitReason: 'outcome_unknown' });
      await claimAndComplete(harness, await createOnItem(harness, 'review', 'abandoned-unknown'));
      expect(await listed(harness, 'abandoned-unknown')).toEqual([`stopped:${unknown}`]);
      await store.cancelWorkflowRun(unknown);
      expect(await listed(harness, 'abandoned-unknown')).toEqual([]);
      // A run cancelled while it was live decides nothing about its item, and stays a stop.
      const live = await createOnItem(harness, 'build', 'cancelled-live');
      await store.claimPendingWorkflowRun(live);
      await store.cancelWorkflowRun(live);
      expect(await listed(harness, 'cancelled-live')).toEqual([`stopped:${live}`]);
    }
  );

  withHarness(
    'ending the item closes its failures for good, but not an unknown outcome or a launch failure',
    async harness => {
      const { store } = harness;
      const key = 'ended-item';
      const step = await fail(harness, 'step', key);
      await fail(harness, 'observer', key);
      await refuseRestart(harness, step, key);
      const launch = await fail(harness, 'launch', key);
      const unknown = await createOnItem(harness, 'review', key);
      await store.claimPendingWorkflowRun(unknown);
      await store.failWorkflowRun(unknown, 'timed out', { exitReason: 'outcome_unknown' });
      const left = [refOf('launch', launch), `stopped:${unknown}`].sort();
      await store.recordItemEnd({
        itemId: await itemIdOf(harness, step),
        key,
        reason: 'Not needed.',
        via: 'cli',
        by: { declared: 'maintainer' },
        byProof: 'declared',
        fromRun: null,
      });
      expect((await listed(harness, key)).sort()).toEqual(left);
      // A step opens the item again, and what the person closed stays closed.
      const next = await createOnItem(harness, 'deploy', key);
      expect((await listed(harness, key)).sort()).toEqual(left);
      expect((await listed(harness, key, { shown: [], changed: [next] })).sort()).toEqual(left);
      await claimAndFail(harness, next);
      expect((await listed(harness, key)).sort()).toEqual([...left, `stopped:${next}`].sort());
    }
  );

  withHarness('/reset closes the failures it abandons as an abandon does', async harness => {
    const { store } = harness;
    const failed = await fail(harness, 'step', 'reset');
    await refuseRestart(harness, failed, 'reset');
    await joinConversation(harness, failed);
    const cancelled = await store.cancelResumableRunsForConversation(CONFORMANCE_CONVERSATION_ID);
    expect(cancelled.map(run => run.id)).toEqual([failed]);
    expect(await listed(harness, 'reset')).toEqual([]);
  });

  withHarness(
    'a start a failure caused that was refused shows once while the failure is open, after it ends and after it is abandoned',
    async harness => {
      const { store } = harness;
      const { claimed } = starts(harness);
      /** The start failed run `runId` caused on item `key`, refused before launch. */
      const refuse = async (runId: string, key: string): Promise<string> => {
        const identity = await claimed(key, {}, { source: RUN_FAILED_SOURCE_ACTOR, id: runId });
        await store.failStartBindingPreparation({
          ...identity,
          error: 'workflow_unknown',
          refusal: 'workflow_unknown',
          problem: "workflow 'w' is not in this project",
        });
        return identity.receiptId;
      };
      /** How often attention shows refusal `receiptId` on item `key`, on a stop or on its own. */
      const shown = async (receiptId: string, key: string): Promise<number> =>
        (await entriesOn(harness, key))
          .flatMap(entry =>
            entry.kind === 'stopped'
              ? [...(entry.refused ?? []), ...(entry.refusedStarts ?? [])]
              : entry.kind === 'refused_start'
                ? [entry.start]
                : []
          )
          .filter(start => start.receiptId === receiptId).length;

      // Behind a later step that failed too, the refusal stays on the stop of the run it was for.
      const behind = await fail(harness, 'step', 'behind');
      await failOnItem(harness, 'review', 'behind');
      const onStop = await refuse(behind, 'behind');
      expect(await listed(harness, 'behind')).toHaveLength(2);
      expect(await shown(onStop, 'behind')).toBe(1);
      expect(await store.listRefusedStarts()).toEqual([]);

      // Refused after a later step completed: the failure has ended, so the refusal stands alone.
      const ended = await fail(harness, 'step', 'ended');
      await completeOnItem(harness, 'review', 'done', undefined, 'ended');
      const alone = await refuse(ended, 'ended');
      expect(await listed(harness, 'ended')).toEqual([expect.stringContaining(alone)]);
      expect(await shown(alone, 'ended')).toBe(1);

      // An abandon closes the failure and not another start it caused.
      const abandoned = await fail(harness, 'step', 'abandoned');
      const left = await refuse(abandoned, 'abandoned');
      expect(await shown(left, 'abandoned')).toBe(1);
      await store.cancelWorkflowRun(abandoned);
      expect(await listed(harness, 'abandoned')).toEqual([expect.stringContaining(left)]);
      expect(await shown(left, 'abandoned')).toBe(1);
    }
  );

  withHarness('a scoped read lists the failures the whole read does', async harness => {
    const { store } = harness;
    const step = await fail(harness, 'step', 'scoped');
    const observer = await fail(harness, 'observer', 'scoped');
    await createOnItem(harness, 'review', 'scoped');
    const other = await fail(harness, 'step', 'elsewhere');
    const ids = (runs: Awaited<ReturnType<typeof store.listStoppedItemRuns>>) =>
      runs.map(run => ('type' in run ? run.runId : run.id));
    const failures = async (scope?: StoppedItemRunsScope) =>
      (await store.listRunFailures(scope)).map(read => ('type' in read ? read.runId : read.run.id));
    const item = { runs: [], items: [await itemIdOf(harness, step)] };
    expect(ids(await store.listStoppedItemRuns())).toEqual([step, other]);
    expect(ids(await store.listStoppedItemRuns(item))).toEqual([step]);
    expect(ids(await store.listStoppedItemRuns({ runs: [step], items: [] }))).toEqual([step]);
    expect(await failures()).toEqual([observer]);
    expect(await failures(item)).toEqual([observer]);
    expect(await failures({ runs: [observer], items: [] })).toEqual([observer]);
    expect(await failures({ runs: [], items: [] })).toEqual([]);
  });
}
