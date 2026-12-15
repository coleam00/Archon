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
import { RUN_ENDED_SOURCE_ACTOR } from '@archon/workflows/schemas/resource-start';
import {
  CONFORMANCE_CODEBASE_ID,
  CONFORMANCE_CONVERSATION_ID,
  resourceStartFixtures,
} from '@archon/workflows/store-conformance';
import { itemDeps, type Harness } from './item-asks.conformance';
import { completeOnItem } from './item-stops.conformance';
import * as installHold from './install-hold';
import * as itemStopsDb from './item-stops';

export function describeSqlItemStopHandOffConformance(makeHarness: () => Promise<Harness>): void {
  test('a stop is not listed while the start its end caused is handed on, and is at once when it is refused', async () => {
    const harness = await makeHarness();
    // An unprepared start is placed on its item through its checkout's project, so the
    // conformance project gets a checkout that exists.
    const checkout = await realpath(await mkdtemp(join(tmpdir(), 'archon-stop-handoff-')));
    const originalStops = itemStopsDb.listStoppedItemRuns;
    const originalUnprepared = installHold.listUnpreparedStarts;
    const stopsRead = spyOn(itemStopsDb, 'listStoppedItemRuns');
    const unpreparedRead = spyOn(installHold, 'listUnpreparedStarts');
    try {
      const { store } = harness;
      await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $2 WHERE id = $1', [
        CONFORMANCE_CODEBASE_ID,
        checkout,
      ]);
      const stopped = async () =>
        (await listAttentionQueue(itemDeps(harness).queue)).flatMap(item =>
          'kind' in item && item.kind === 'stopped' ? [item.ref] : []
        );
      const { launch } = resourceStartFixtures(
        CONFORMANCE_CODEBASE_ID,
        CONFORMANCE_CONVERSATION_ID
      );
      // The start `ended`'s end recorded on its item, bound to `resource`, not yet prepared.
      const handOn = async (ended: string, key: string, resource: string) => {
        const receiptId = crypto.randomUUID();
        await store.acceptStartReceipt({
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
        });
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
}
