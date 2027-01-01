/**
 * Conformance for when a failed run on no item leaves attention, on the SQL stores. It ends when
 * the same work completes later or a person closes it. The same work is a run with its restarts,
 * resumes and superseding runs, and for a timer every run the timer started, whose failures are
 * one entry. Runs follow each other at once, so on SQLite they share one second.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { watchAttentionQueue, type AttentionStreamLine } from '@archon/workflows/attention-watch';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { ItemAct } from '@archon/workflows/schemas/item-act';
import { RUN_TIMER_METADATA_KEY, type RunTimer } from '@archon/workflows/schemas/item-role';
import {
  RESOURCE_START_METADATA_KEY,
  TIMER_SOURCE_ACTOR,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import {
  CONTINUATION_METADATA_KEY,
  CONTINUATION_MODES,
  readItemStopped,
  type ContinuationMode,
} from '@archon/workflows/schemas/run-metadata';
import type { RunRepair } from '@archon/workflows/schemas/start-acceptance';
import { FAILURE_CLOSED_TEXT } from '@archon/workflows/run-failed-text';
import { runFailedItems } from '@archon/workflows/queue-items-without-run';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { watchSource } from '../operations/attention-queue';
import { operatorStart } from '../workflows/operator-start';
import { startLaunchFields } from '../workflows/start-configuration';
import { withdrawStart } from '../workflows/withdraw-start';
import { deleteByAge, itemDeps, type Harness } from './item-asks.conformance';
import { listed as listedOnItem, prepareRestart, saidBy } from './item-failures.conformance';
import { acceptRestart, refuseRestart } from './refused-restart-stops.conformance';

const ACT: ItemAct = {
  via: 'cli',
  by: { declared: 'maintainer' },
  byProof: 'declared',
  fromRun: null,
};

type AttentionScope = Parameters<typeof runFailedItems>[1];

const NIGHTLY: RunTimer = { sourceInstanceId: 'reports', bindingId: 'nightly' };
const HOURLY: RunTimer = { sourceInstanceId: 'reports', bindingId: 'hourly' };

/** A pending run of one workflow on no item, started by hand, or by a receipt of `source`. */
async function start(
  { store }: Harness,
  binding?: RunTimer,
  source: string | null = TIMER_SOURCE_ACTOR
): Promise<string> {
  const receiptId = crypto.randomUUID();
  if (binding !== undefined)
    await store.acceptStartReceipt({
      receipt: {
        id: receiptId,
        sourceInstanceId: binding.sourceInstanceId,
        deliveryId: null,
        contentDigest: receiptId,
        receivedAt: new Date().toISOString(),
        occurredAt: null,
        sourceActor: source === null ? null : { source, id: binding.bindingId },
      },
      outcome: 'unmatched',
      bindings: [],
    });
  const run = await store.createWorkflowRun({
    workflow_name: 'report',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    ...(binding === undefined
      ? {}
      : {
          metadata: {
            [RESOURCE_START_METADATA_KEY]: { receiptId, bindingId: binding.bindingId },
          },
        }),
  });
  return run.id;
}

async function fail({ store }: Harness, runId: string, error = 'boom'): Promise<string> {
  await store.claimPendingWorkflowRun(runId);
  await store.failWorkflowRun(runId, error);
  return runId;
}

async function complete({ store }: Harness, runId: string): Promise<string> {
  await store.claimPendingWorkflowRun(runId);
  await store.completeWorkflowRun(runId, { duration_ms: 1 });
  return runId;
}

/** A new run that continues `runId` in `mode`, on item `item` when one is named. */
async function continueRun(
  { store }: Harness,
  runId: string,
  mode: ContinuationMode,
  item?: string
): Promise<string> {
  const run = await store.createWorkflowRun({
    workflow_name: 'other',
    user_message: '',
    codebase_id: CONFORMANCE_CODEBASE_ID,
    ...(item === undefined ? {} : { item_key: item }),
    adopted_from_run_id: runId,
    metadata: { [CONTINUATION_METADATA_KEY]: { mode } },
  });
  return run.id;
}

/** Start `runId` again by a restart, as a pending run on its item `item`, or on none. */
async function restart(harness: Harness, runId: string, item?: string): Promise<string> {
  const receiptId = await acceptRestart(harness, runId, item);
  return (await prepareRestart(harness, receiptId, item, { of: runId })).runId;
}

/** The one start of an operator's receipt, and what names its preparation. */
const startIn = ({ receipt, bindings: [binding] }: SourceReceiptAcceptance) => {
  if (binding === undefined) throw new Error('an operator start has one binding');
  return { binding, owned: { receiptId: receipt.id, bindingId: binding.bindingId, ownerId: 'o' } };
};

/**
 * Accept a start that continues `runId` in `mode`, unprepared; `on` names its item and the
 * project's folder, which has to exist for the start to record its project.
 */
async function acceptContinuation(
  { store }: Harness,
  runId: string,
  mode: ContinuationMode,
  on?: { item: string; cwd: string }
): Promise<SourceReceiptAcceptance> {
  const accepted = operatorStart({
    startId: crypto.randomUUID(),
    hostId: 'host',
    runAsUserId: 'operator',
    cwd: on?.cwd ?? '/conformance',
    discoveryCwd: undefined,
    workflowName: 'other',
    inputs: {},
    isolation: { kind: 'in-place' },
    itemKey: on?.item,
    checkoutFrom: undefined,
    checkoutPr: undefined,
    startOverrides: { continuation: { runId, mode } },
  });
  await store.acceptStartReceipt(accepted);
  return accepted;
}

/** Prepare an accepted start behind a run that holds its resource, so it queues; `admit` frees it. */
async function queueStart({ store }: Harness, accepted: SourceReceiptAcceptance) {
  const { binding, owned } = startIn(accepted);
  const { resource } = binding;
  const { launch, start: holding } = resourceStartFixtures(
    CONFORMANCE_CODEBASE_ID,
    CONFORMANCE_CONVERSATION_ID
  );
  const holder = holding();
  await store.admitResourceStart({ ...holder, resource });
  const runId = (await store.getStartReceipt(owned.receiptId))?.bindings[0]?.startId;
  if (!runId) throw new Error('the start has no id');
  const prepared = launch();
  prepared.run.id = runId;
  const { run, metadata } = startLaunchFields(binding, runId);
  await store.claimStartBindingPreparation(owned);
  const result = await store.completeStartBindingPreparation({
    ...owned,
    launch: { ...prepared, run: { ...prepared.run, ...run, metadata } },
  });
  expect(result?.status).toBe('queued');
  return {
    runId,
    admit: async (): Promise<void> => {
      await store.cancelWorkflowRun(holder.launch.run.id);
      await store.drainResourceStarts({ resource, hostId: 'host' });
    },
  };
}

async function entries({ store }: Harness, scope?: AttentionScope) {
  return (await runFailedItems(store, scope)).flatMap(item =>
    isAttentionDegraded(item) ? [] : [item]
  );
}

/** The run each entry names, a timer's with its count. */
async function listed(harness: Harness, scope?: AttentionScope): Promise<(string | object)[]> {
  return (await entries(harness, scope)).map(({ failedIn: { runId }, timer }) =>
    timer === undefined ? runId : { [timer.bindingId]: timer.count, newest: runId }
  );
}

/** Move the start and the end of `runId` `minutes` into the past, and return its end. */
async function age({ db, store }: Harness, runId: string, minutes: number): Promise<string> {
  const at = new Date(Math.floor(Date.now() / 1000) * 1000 - minutes * 60_000);
  const { getDialect } = await import('./connection');
  await db.query(
    'UPDATE remote_agent_workflow_runs SET started_at = $1, completed_at = $1 WHERE id = $2',
    [getDialect().timestamp(at), runId]
  );
  expect((await store.getWorkflowRun(runId))?.completed_at).toEqual(at);
  return at.toISOString();
}

const ended = async ({ store }: Harness, runId: string): Promise<boolean> =>
  (await store.getWorkflowRun(runId))?.metadata.run_failed === false;

export function describeSqlNoItemFailureConformance(makeHarness: () => Promise<Harness>): void {
  const tempRoot = trackTempRoots();
  const withHarness = (name: string, body: (harness: Harness) => Promise<void>): void => {
    test(`failure on no item: ${name}`, async () => {
      const harness = await makeHarness();
      try {
        await body(harness);
      } finally {
        await harness.close();
      }
    });
  };

  withHarness('of two runs side by side, the one that fails stays listed', async harness => {
    const [older, newer] = [await start(harness), await start(harness)];
    await fail(harness, older);
    await complete(harness, newer);
    expect(await listed(harness)).toEqual([older]);
  });

  withHarness('each failed message is an entry, whatever later messages do', async harness => {
    const first = await fail(harness, await start(harness, NIGHTLY, null));
    const second = await fail(harness, await start(harness, NIGHTLY, null));
    await complete(harness, await start(harness, NIGHTLY, null));
    expect(await listed(harness)).toEqual([first, second]);
    // A person closes one, and the other stays.
    await harness.store.cancelWorkflowRun(first);
    expect(await listed(harness)).toEqual([second]);
  });

  withHarness(
    'a failed tick stays listed until a tick completes after it, also one that started before it',
    async harness => {
      const slow = await start(harness, NIGHTLY);
      const failed = await fail(harness, await start(harness, NIGHTLY));
      const next = await start(harness, NIGHTLY);
      expect(await listed(harness)).toEqual([{ nightly: 1, newest: failed }]);
      await complete(harness, next);
      expect(await listed(harness)).toEqual([]);
      const again = await fail(harness, await start(harness, NIGHTLY));
      expect(await listed(harness)).toEqual([{ nightly: 1, newest: again }]);
      await complete(harness, slow);
      expect(await listed(harness)).toEqual([]);
      // Deleting the run that ended the failures lists none again.
      await deleteByAge(harness, slow);
      expect(await listed(harness)).toEqual([]);
    }
  );

  withHarness(
    'the failures of a timer are one entry, which a read scoped to any of them returns whole',
    async harness => {
      const ticks: string[] = [];
      for (let tick = 0; tick < 3; tick += 1)
        ticks.push(await fail(harness, await start(harness, NIGHTLY), `boom ${String(tick)}`));
      const [first, second, last] = ticks as [string, string, string];
      const firstFailedAt = await age(harness, first, 20);
      await age(harness, second, 10);
      const [entry, ...others] = await entries(harness);
      expect(others).toEqual([]);
      expect(entry).toMatchObject({
        ref: 'run-failed:timer:reports:nightly',
        failedIn: { runId: last },
        failed: { error: 'boom 2' },
        timer: { ...NIGHTLY, count: 3, firstFailedAt, lastFailedAt: entry?.pausedAt },
      });
      if (entry === undefined) throw new Error('Expected the timer as one entry');
      expect(attentionItemWithoutRunLines(entry)[0]).toBe(
        `report failed 3 times since ${firstFailedAt}, last: boom 2`
      );
      for (const tick of ticks)
        expect(await entries(harness, { shown: [tick], changed: [] })).toEqual([entry]);
      expect(await entries(harness, { shown: [], changed: [first, last] })).toEqual([entry]);
    }
  );

  withHarness('two timers of one workflow are two entries that end apart', async harness => {
    const nightly = await fail(harness, await start(harness, NIGHTLY));
    const hourly = await fail(harness, await start(harness, HOURLY));
    expect(await listed(harness)).toEqual([
      { nightly: 1, newest: nightly },
      { hourly: 1, newest: hourly },
    ]);
    await complete(harness, await start(harness, HOURLY));
    expect(await listed(harness)).toEqual([{ nightly: 1, newest: nightly }]);
    // A fire of the timer's file by hand is no tick, so it neither joins nor ends the entry.
    await complete(harness, await start(harness, NIGHTLY, null));
    const byHand = await fail(harness, await start(harness, NIGHTLY, null));
    expect(await listed(harness)).toEqual([{ nightly: 1, newest: nightly }, byHand]);
  });

  withHarness(
    "closing a timer's entry closes every failure in it, and the next failing tick opens a new one",
    async harness => {
      const { store } = harness;
      const first = await fail(harness, await start(harness, NIGHTLY));
      const second = await fail(harness, await start(harness, NIGHTLY));
      const elsewhere = await fail(harness, await start(harness, HOURLY));
      await store.cancelWorkflowRun(second);
      expect(await listed(harness)).toEqual([{ hourly: 1, newest: elsewhere }]);
      expect((await store.getWorkflowRun(first))?.status).toBe('failed');
      expect(await ended(harness, first)).toBe(true);

      const next = await fail(harness, await start(harness, NIGHTLY));
      const current = { nightly: 1, newest: next };
      expect(await listed(harness)).toContainEqual(current);
      // The failure of this run had already ended, so abandoning it closes nothing else.
      await store.cancelWorkflowRun(first);
      expect(await listed(harness)).toContainEqual(current);
    }
  );

  withHarness(
    'a tick whose outcome is unknown is no part of the entry, and closes alone',
    async harness => {
      const { store } = harness;
      const unknown = await start(harness, NIGHTLY);
      await store.claimPendingWorkflowRun(unknown);
      await store.failWorkflowRun(unknown, 'lost', { exitReason: 'outcome_unknown' });
      const failed = await fail(harness, await start(harness, NIGHTLY));
      expect(await listed(harness)).toEqual([{ nightly: 1, newest: failed }]);
      await complete(harness, await start(harness, NIGHTLY));
      expect(await listed(harness)).toEqual([]);
      expect(await ended(harness, unknown)).toBe(false);
      const again = await fail(harness, await start(harness, NIGHTLY));
      await store.cancelWorkflowRun(unknown);
      expect(await listed(harness)).toEqual([{ nightly: 1, newest: again }]);
    }
  );

  withHarness(
    'a start by hand ends with its resume, its restart or a run that supersedes it, and with no other',
    async harness => {
      const { store } = harness;
      const resumed = await fail(harness, await start(harness));
      await store.resumeWorkflowRun(resumed);
      expect(await listed(harness)).toEqual([]);
      await store.failWorkflowRun(resumed, 'again');
      expect(await listed(harness)).toEqual([resumed]);
      // None of these is the same work: another run of the workflow, or one that adopts it.
      await complete(harness, await start(harness));
      await complete(harness, await continueRun(harness, resumed, CONTINUATION_MODES.adopt));
      expect(await listed(harness)).toEqual([resumed]);
      await store.resumeWorkflowRun(resumed);
      await store.completeWorkflowRun(resumed, { duration_ms: 1 });
      expect(await listed(harness)).toEqual([]);

      for (const item of [undefined, 'pr-7']) {
        const failed = await fail(harness, await start(harness));
        const next = await continueRun(harness, failed, CONTINUATION_MODES.supersede, item);
        expect(await listed(harness)).toEqual([]);
        await complete(harness, next);
        expect(await listed(harness)).toEqual([]);
        expect(await ended(harness, failed)).toBe(true);
      }
    }
  );

  withHarness(
    'a failed run is closed once its work completed, and not when a later run of it failed or was cancelled',
    async harness => {
      const { store } = harness;
      const supersede = (of: string) => continueRun(harness, of, CONTINUATION_MODES.supersede);
      const expectClosed = async (runId: string): Promise<void> => {
        const { way, closed } = await saidBy(harness, runId);
        expect({ way, closed }).toEqual({ way: { way: 'closed' }, closed: FAILURE_CLOSED_TEXT });
      };
      const expectCarriedOn = async (runId: string, by: string): Promise<void> => {
        const { way, closed } = await saidBy(harness, runId);
        expect({ way, closed }).toEqual({ way: { way: 'carried_on', runId: by }, closed: null });
      };
      for (const again of [supersede, (of: string) => restart(harness, of)]) {
        const failed = await fail(harness, await start(harness));
        await store.cancelWorkflowRun(await again(failed));
        const { way, closed } = await saidBy(harness, failed);
        expect({ way: way?.way, closed }).toEqual({ way: 'start_again', closed: null });
        const second = await fail(harness, await again(failed));
        await expectCarriedOn(failed, second);
        await complete(harness, await again(second));
        await expectClosed(failed);
      }

      // A completed run that is itself done again did nothing of what failed after it.
      for (const again of [supersede, (of: string) => restart(harness, of)]) {
        const done = await complete(harness, await start(harness));
        const failed = await fail(harness, await again(done));
        const second = await fail(harness, await again(failed));
        await expectCarriedOn(failed, second);
        await complete(harness, await again(second));
        await expectClosed(failed);
      }

      // An unknown outcome stays open after a later run did the work, so that run decides.
      const unsure = await fail(harness, await start(harness));
      const unknown = await supersede(unsure);
      await store.claimPendingWorkflowRun(unknown);
      await store.failWorkflowRun(unknown, 'timed out', { exitReason: 'outcome_unknown' });
      await expectCarriedOn(unsure, unknown);
      await complete(harness, await supersede(unknown));
      expect(await ended(harness, unknown)).toBe(false);
      await expectClosed(unsure);

      // A person who abandons the later run closes the failure.
      const left = await fail(harness, await start(harness));
      const later = await fail(harness, await supersede(left));
      await expectCarriedOn(left, later);
      await store.cancelWorkflowRun(later);
      await expectClosed(left);
    }
  );

  withHarness('runs on two items that supersede one failed run are two failures', async harness => {
    const { store } = harness;
    /** A failed run on no item, and a pending run on each of two items that supersedes it. */
    const superseded = async (name: string) => {
      const failed = await fail(harness, await start(harness));
      const on = async (item: string) => ({
        item,
        id: await continueRun(harness, failed, CONTINUATION_MODES.supersede, item),
      });
      return { failed, a: await on(`${name}-1`), b: await on(`${name}-2`) };
    };
    const expectListed = async ({ item, id }: { item: string; id: string }): Promise<void> => {
      expect(await listedOnItem(harness, item), item).toEqual([`stopped:${id}`]);
    };

    // One that completes ends the run both supersede, and not the failure on the other item.
    const completes = await superseded('completes');
    await fail(harness, completes.b.id);
    await complete(harness, completes.a.id);
    expect(await ended(harness, completes.failed)).toBe(true);
    expect(await ended(harness, completes.b.id)).toBe(false);
    await expectListed(completes.b);
    // Its work is done, though the run on the other item still failed.
    expect((await saidBy(harness, completes.failed)).way).toEqual({ way: 'closed' });
    await complete(harness, await restart(harness, completes.b.id, completes.b.item));
    expect(await ended(harness, completes.b.id)).toBe(true);
    expect(await listedOnItem(harness, completes.b.item)).toEqual([]);

    // Nor does one that fails, or a restart of it that waits, or a person who abandons it.
    const fails = await superseded('fails');
    await fail(harness, fails.a.id);
    await fail(harness, fails.b.id);
    await expectListed(fails.a);
    await expectListed(fails.b);
    const waiting = await restart(harness, fails.a.id, fails.a.item);
    expect(await listedOnItem(harness, fails.a.item)).toEqual([]);
    await expectListed(fails.b);
    await store.cancelWorkflowRun(waiting);
    const refused = await refuseRestart(harness, fails.b.id, fails.b.item);
    await store.cancelWorkflowRun(fails.a.id);
    const stop = readItemStopped((await store.getWorkflowRun(fails.b.id))?.metadata ?? {});
    expect(stop?.refused).toEqual([expect.objectContaining({ receiptId: refused })]);
    await expectListed(fails.b);
  });

  withHarness(
    'a restart holds its failure back while it waits or runs, and ends it when it ends',
    async harness => {
      const { store } = harness;
      const failed = await fail(harness, await start(harness));
      // Withdrawn while it waits, or cancelled while it runs, it repaired nothing.
      const receiptId = await acceptRestart(harness, failed);
      expect(await listed(harness)).toEqual([]);
      expect(await listed(harness, { shown: [failed], changed: [] })).toEqual([]);
      await store.withdrawStartBinding({
        receiptId,
        bindingId: 'restart',
        from: 'unprepared',
        act: ACT,
      });
      expect(await listed(harness)).toEqual([failed]);
      const cancelled = await restart(harness, failed);
      expect(await listed(harness)).toEqual([]);
      await store.cancelWorkflowRun(cancelled);
      expect(await listed(harness)).toEqual([failed]);
      // A watch is told only of the cancelled run, and lists what that held back.
      const told = (runId: string) => listed(harness, { shown: [], changed: [runId] });
      expect(await told(cancelled)).toEqual([failed]);
      const superseding = await continueRun(harness, failed, CONTINUATION_MODES.supersede);
      expect(await told(superseding)).toEqual([]);
      await store.cancelWorkflowRun(superseding);
      expect(await told(superseding)).toEqual([failed]);
      // One that fails takes the entry over, and one that completes ends it.
      const again = await fail(harness, await restart(harness, failed));
      expect(await listed(harness)).toEqual([again]);
      await complete(harness, await restart(harness, again));
      expect(await listed(harness)).toEqual([]);
    }
  );

  withHarness(
    'a start that supersedes a failed run holds it back while it waits, and ends it once it completes',
    async harness => {
      const { store } = harness;
      const failed = await fail(harness, await start(harness));
      const supersede = () => acceptContinuation(harness, failed, CONTINUATION_MODES.supersede);
      const withdraw = (startId: string | null) => withdrawStart(store, ACT, startId ?? '');
      const expectListed = async (): Promise<void> => {
        expect(await listed(harness)).toEqual([failed]);
        expect((await saidBy(harness, failed)).way?.way).toBe('start_again');
      };
      const expectHeldBy = async (repair: RunRepair): Promise<void> => {
        expect(await listed(harness)).toEqual([]);
        expect(await store.readRunRepair(failed)).toEqual(repair);
      };

      const unprepared = await supersede();
      const { receiptId } = startIn(unprepared).owned;
      const startId = (await store.getStartReceipt(receiptId))?.bindings[0]?.startId ?? null;
      await expectHeldBy({
        by: 'start',
        start: { startId, receiptId, status: 'pending', runId: null },
      });
      await withdraw(startId);
      await expectListed();

      const refused = startIn(await supersede()).owned;
      await store.claimStartBindingPreparation(refused);
      await store.failStartBindingPreparation({
        ...refused,
        error: 'workflow_unknown',
        refusal: 'workflow_unknown',
        problem: "workflow 'other' is not in this project",
      });
      await expectListed();

      const dropped = await supersede();
      const queued = await queueStart(harness, dropped);
      await expectHeldBy({
        by: 'start',
        start: {
          startId: queued.runId,
          receiptId: dropped.receipt.id,
          status: 'queued',
          runId: queued.runId,
        },
      });
      await withdraw(queued.runId);
      await expectListed();

      // One that adopts the failed run is work of its own, unprepared and queued.
      const adopting = await acceptContinuation(harness, failed, CONTINUATION_MODES.adopt);
      await expectListed();
      await queueStart(harness, adopting);
      await expectListed();

      const { runId, admit } = await queueStart(harness, await supersede());
      await admit();
      await expectHeldBy({ by: 'run', runId });
      await complete(harness, runId);
      expect(await listed(harness)).toEqual([]);
      expect((await saidBy(harness, failed)).way).toEqual({ way: 'closed' });
    }
  );

  withHarness(
    'a waiting start on one item holds back no failure on another that superseded the same run',
    async harness => {
      const { supersede } = CONTINUATION_MODES;
      const cwd = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-waiting-start-'))));
      await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
        cwd,
        CONFORMANCE_CODEBASE_ID,
      ]);
      const failed = await fail(harness, await start(harness));
      const onB = await fail(harness, await continueRun(harness, failed, supersede, 'waits-b'));
      // That failure took the first one over, which a later start of the same work still repairs.
      const expectOnlyFirstHeld = async (status: string): Promise<void> => {
        const repair = await harness.store.readRunRepair(failed);
        expect(repair).toMatchObject({ by: 'start', start: { status } });
        expect(await harness.store.readRunRepair(onB)).toBeNull();
        expect(await listedOnItem(harness, 'waits-b')).toEqual([`stopped:${onB}`]);
      };
      const onA = await acceptContinuation(harness, failed, supersede, { item: 'waits-a', cwd });
      await expectOnlyFirstHeld('pending');
      await queueStart(harness, onA);
      await expectOnlyFirstHeld('queued');

      // Nor does one on another item that supersedes the failure itself.
      const elsewhere = await acceptContinuation(harness, onB, supersede, { item: 'waits-c', cwd });
      expect(await harness.store.readRunRepair(onB)).toBeNull();
      await queueStart(harness, elsewhere);
      expect(await harness.store.readRunRepair(onB)).toBeNull();
      expect(await listedOnItem(harness, 'waits-b')).toEqual([`stopped:${onB}`]);
    }
  );

  withHarness(
    "a restart of a tick is its timer's work, and holds back only that tick",
    async harness => {
      const first = await fail(harness, await start(harness, NIGHTLY));
      const second = await fail(harness, await start(harness, NIGHTLY));
      const restarted = await restart(harness, second);
      expect((await harness.store.getWorkflowRun(restarted))?.metadata).toMatchObject({
        [RUN_TIMER_METADATA_KEY]: NIGHTLY,
      });
      expect(await listed(harness)).toEqual([{ nightly: 1, newest: first }]);
      await fail(harness, restarted);
      expect(await listed(harness)).toEqual([{ nightly: 2, newest: restarted }]);
      await complete(harness, await continueRun(harness, restarted, CONTINUATION_MODES.supersede));
      expect(await listed(harness)).toEqual([]);
    }
  );

  withHarness('only the store says which timer a run works for', async harness => {
    const { store } = harness;
    const claimed = await store.createWorkflowRun({
      workflow_name: 'report',
      user_message: '',
      metadata: { [RUN_TIMER_METADATA_KEY]: NIGHTLY },
    });
    expect(claimed.metadata).not.toHaveProperty(RUN_TIMER_METADATA_KEY);
  });

  withHarness(
    'a watch updates one entry as the ticks of a timer fail, and closes it once',
    async harness => {
      const lines: AttentionStreamLine[] = [];
      const watch = await watchAttentionQueue(
        harness.store,
        watchSource(itemDeps(harness).queue),
        line => {
          lines.push(line);
        },
        { scope: { kind: 'all' }, pollIntervalMs: 5 }
      );
      const seen = () =>
        lines.flatMap(line =>
          line.type === 'attention' && line.item.kind === 'run_failed'
            ? [`${line.item.ref} ${String(line.item.timer?.count)}`]
            : line.type === 'resolved'
              ? [`${line.ref} resolved`]
              : []
        );
      const until = async (count: number): Promise<void> => {
        for (let waited = 0; waited < 2000 && seen().length < count; waited += 5)
          await Bun.sleep(5);
      };
      try {
        await fail(harness, await start(harness, NIGHTLY));
        await until(1);
        await fail(harness, await start(harness, NIGHTLY));
        await until(2);
        await complete(harness, await start(harness, NIGHTLY));
        await until(3);
        const ref = 'run-failed:timer:reports:nightly';
        expect(seen()).toEqual([`${ref} 1`, `${ref} 2`, `${ref} resolved`]);
      } finally {
        await watch.close();
      }
    }
  );
}
