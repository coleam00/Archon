/**
 * Conformance for a stop during a hand-off, run by the SQLite and PostgreSQL integration
 * tests: while the start a run's end recorded on its item moves from unprepared to queued
 * to run, the item is never listed as stopped, even when the start moves between the reads
 * behind the list; once the start is refused, the stop is listed on the next read.
 */
import { expect, spyOn, test } from 'bun:test';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTempTree } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import {
  RUN_ENDED_SOURCE_ACTOR,
  type SourceReceiptAcceptance,
} from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { itemDeps, type Harness } from './item-asks.conformance';
import { completeOnItem, createOnItem } from './item-stops.conformance';
import * as installHold from './install-hold';
import * as itemStopsDb from './item-stops';

/** The refs of the stops attention lists. */
async function stoppedRefs(harness: Harness): Promise<string[]> {
  return (await listAttentionQueue(itemDeps(harness).queue)).flatMap(item =>
    'kind' in item && item.kind === 'stopped' ? [item.ref] : []
  );
}

/**
 * An unprepared start is placed on its item through its checkout's project, so the
 * conformance project gets a checkout that exists.
 */
async function withCheckout(harness: Harness): Promise<string> {
  const checkout = await realpath(await mkdtemp(join(tmpdir(), 'archon-stop-handoff-')));
  await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $2 WHERE id = $1', [
    CONFORMANCE_CODEBASE_ID,
    checkout,
  ]);
  return checkout;
}

/** The start `ended`'s end causes on item `key`, bound to `resource`, as the engine accepts it. */
function startOn(
  checkout: string,
  ended: string,
  key: string,
  resource: string
): SourceReceiptAcceptance {
  const receiptId = crypto.randomUUID();
  return {
    receipt: {
      id: receiptId,
      sourceInstanceId: `next-${key}`,
      contentDigest: receiptId,
      receivedAt: new Date().toISOString(),
      occurredAt: null,
      deliveryId: ended,
      sourceActor: { source: RUN_ENDED_SOURCE_ACTOR, id: ended, display: 'ended' },
      itemKey: key,
    },
    outcome: 'matched',
    bindings: [
      {
        bindingId: 'next',
        bindingRevision: null,
        hostId: 'host',
        runAsUserId: 'operator',
        resource,
        overlap: 'queue',
        launch: {
          cwd: checkout,
          workflowName: 'next',
          inputs: {},
          isolation: { kind: 'in-place' },
        },
      },
    ],
  };
}

/** Prepare or refuse the start recorded under `receiptId`, not yet prepared. */
function startControls({ store }: Harness, receiptId: string) {
  const { launch } = resourceStartFixtures(CONFORMANCE_CODEBASE_ID, CONFORMANCE_CONVERSATION_ID);
  const identity = { receiptId, bindingId: 'next', ownerId: 'owner' };
  return {
    prepare: async () => {
      await store.claimStartBindingPreparation(identity);
      return store.completeStartBindingPreparation({ ...identity, launch: launch() });
    },
    refuse: async () => {
      await store.claimStartBindingPreparation(identity);
      await store.failStartBindingPreparation({
        ...identity,
        retryable: false,
        error: 'the next stage no longer starts',
      });
    },
  };
}

export function describeSqlItemStopHandOffConformance(makeHarness: () => Promise<Harness>): void {
  test('a stop is not listed while the start its end caused is handed on, and is at once when it is refused', async () => {
    const harness = await makeHarness();
    const checkout = await withCheckout(harness);
    const originalStops = itemStopsDb.listStoppedItemRuns;
    const originalUnprepared = installHold.listUnpreparedStarts;
    const stopsRead = spyOn(itemStopsDb, 'listStoppedItemRuns');
    const unpreparedRead = spyOn(installHold, 'listUnpreparedStarts');
    try {
      const { store } = harness;
      const stopped = () => stoppedRefs(harness);
      const handOn = async (ended: string, key: string, resource: string) => {
        const acceptance = startOn(checkout, ended, key, resource);
        await store.acceptStartReceipt(acceptance);
        return startControls(harness, acceptance.receipt.id);
      };

      // Recorded and not yet started: the item is not stopped.
      const built = await completeOnItem(harness, 'build', 'built', 'Built.', 'pr-1');
      const toCheck = await handOn(built, 'pr-1', 'free');
      expect(await stopped()).toEqual([]);

      // Started between the read of the stops and the read of the item's starts: the run
      // the start wrote is a later step, so the stop is gone, not shown for one read.
      stopsRead.mockImplementationOnce(async scope => {
        const candidates = await originalStops(scope);
        expect((await toCheck.prepare())?.status).toBe('admitted');
        return candidates;
      });
      expect(await stopped()).toEqual([]);

      // Queued behind a busy resource between the read of its unprepared bindings and the
      // read of its queued requests.
      const holder = await handOn(built, 'pr-9', 'busy');
      expect((await holder.prepare())?.status).toBe('admitted');
      const checked = await completeOnItem(harness, 'check', 'ready', 'Checked.', 'pr-2');
      const toLand = await handOn(checked, 'pr-2', 'busy');
      unpreparedRead.mockImplementationOnce(async key => {
        expect((await toLand.prepare())?.status).toBe('queued');
        return originalUnprepared(key);
      });
      expect(await stopped()).toEqual([]);

      // A start that is refused holds nothing back: the stop shows on the next read.
      const reviewed = await completeOnItem(harness, 'review', 'fix', 'Fix it.', 'pr-3');
      const toFix = await handOn(reviewed, 'pr-3', 'free');
      expect(await stopped()).toEqual([]);
      await toFix.refuse();
      expect(await stopped()).toEqual([`stopped:${reviewed}`]);
    } finally {
      stopsRead.mockRestore();
      unpreparedRead.mockRestore();
      await harness.close();
      await removeTempTree(checkout);
    }
  });
  test('a refused start recorded on a run with legacy array metadata keeps the stop', async () => {
    const harness = await makeHarness();
    try {
      const run = await completeOnItem(harness, 'host', 'done', 'waiting');
      // Legacy rows stored a JSON array. A raw concatenation of the stop patch onto it
      // would lose the patch; the writer must merge into {}.
      await harness.db.query('UPDATE remote_agent_workflow_runs SET metadata = $1 WHERE id = $2', [
        '[1]',
        run,
      ]);
      const refused = {
        receiptId: crypto.randomUUID(),
        bindingId: 'land',
        workflow: 'land',
        reason: 'no_default_provider' as const,
        retryable: false,
        refusedAt: new Date().toISOString(),
      };

      await harness.db.withTransaction(query =>
        itemStopsDb.recordRunRefusedStart(query, run, { refused })
      );

      expect((await harness.store.getWorkflowRun(run))?.metadata.item_stopped).toMatchObject({
        refused: [refused],
      });
    } finally {
      await harness.close();
    }
  });

  test('a dependent is not listed as stopped while its holder lands and hands it on, and is once nothing will', async () => {
    const harness = await makeHarness();
    const checkout = await withCheckout(harness);
    try {
      const { store } = harness;
      // The runs create the items, in the project of the checkout the test gave them.
      const itemOf = async (key: string) => {
        const found = await harness.db.query<{ id: string; project_key: string }>(
          'SELECT id, project_key FROM remote_agent_items WHERE key = $1',
          [key]
        );
        const [item] = found.rows;
        if (!item) throw new Error(`no item ${key}`);
        return item;
      };
      // `dependent` stopped quietly and waits on `holder`, whose landing run is live.
      const waitingOn = async (dependent: string, holder: string) => {
        const stop = await completeOnItem(harness, 'build', 'built', 'Built.', dependent);
        const landing = await createOnItem(harness, 'land', holder);
        await store.claimPendingWorkflowRun(landing);
        const { project_key: projectKey } = await itemOf(dependent);
        await store.recordItemLink({
          projectKey,
          fromKey: dependent,
          toKey: holder,
          kind: 'depends_on',
          via: 'cli',
          by: { declared: 'maintainer' },
          byProof: 'declared',
          fromRun: null,
        });
        expect(await stoppedRefs(harness)).not.toContain(`stopped:${stop}`);
        // The landing run merges mid-run, as `pr.merge` records it.
        await store.recordItemMerge({
          projectKey: (await itemOf(holder)).project_key,
          key: holder,
          change: `https://example.test/pull/${holder}`,
          commit: null,
          at: new Date().toISOString(),
          via: 'cli',
          fromRun: null,
        });
        return { stop, landing };
      };

      // Merged while the landing run is live: that run's end records the dependent's wake.
      const landed = await waitingOn('dependent', 'holder');
      expect(await stoppedRefs(harness)).toEqual([]);
      // Its end records the wake on the dependent, not yet started: still not stopped.
      const { startReceipts } = await store.completeWorkflowRun(
        landed.landing,
        { duration_ms: 1 },
        undefined,
        {
          outcome: { kind: 'enum', value: 'landed' },
          linkedStarts: [
            {
              link: { kind: 'depends_on', holder: 'from' },
              endedRunId: landed.landing,
              endedItemId: (await itemOf('holder')).id,
              acceptance: startOn(checkout, landed.landing, 'dependent', 'free'),
            },
          ],
        }
      );
      const [wake] = startReceipts;
      expect(wake?.receipt.itemKey).toBe('dependent');
      expect(await stoppedRefs(harness)).toEqual([]);
      // A refused wake moves nothing: the stop is listed at once.
      await startControls(harness, wake?.receipt.id ?? '').refuse();
      expect(await stoppedRefs(harness)).toEqual([`stopped:${landed.stop}`]);

      // A landing run that fails after its merge writes no wake: the stop is listed.
      const failed = await waitingOn('other', 'other-holder');
      expect(await stoppedRefs(harness)).toEqual([`stopped:${landed.stop}`]);
      await store.failWorkflowRun(failed.landing, 'the landing failed');
      expect(await stoppedRefs(harness)).toContain(`stopped:${failed.stop}`);
    } finally {
      await harness.close();
      await removeTempTree(checkout);
    }
  });
}
