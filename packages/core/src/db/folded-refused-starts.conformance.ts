/**
 * Conformance for where a refused start that its item's stop does not record shows
 * (`foldRefusedStartsOntoStops` in `operations/attention-queue.ts`), run by the SQLite and
 * PostgreSQL integration tests: on the item's listed stop, whatever its reason, so attention
 * lists the item once, and on its own only while no stop of its item is listed.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { listAttentionQueue } from '@archon/workflows/attention-queue';
import { attentionItemWithoutRunLines } from '@archon/workflows/attention-text';
import { itemStoppedMetadata } from '@archon/workflows/schemas/run-metadata';
import type { StartGrant } from '@archon/workflows/schemas/start-grant';
import { CONFORMANCE_CODEBASE_ID } from '@archon/workflows/store-conformance';
import { itemDeps, type Harness } from './item-asks.conformance';
import { starts } from './start-limits.conformance';

export function describeSqlFoldedRefusedStartConformance(
  makeHarness: () => Promise<Harness>
): void {
  const tempRoot = trackTempRoots();
  /** The attention entries on item `key`, in queue order. */
  const entriesOn = async (harness: Harness, key: string) =>
    (await listAttentionQueue(itemDeps(harness).queue)).filter(
      entry => 'kind' in entry && entry.item?.key === key
    );

  /**
   * A fire's start limit of one on item `key`, its first round admitted and running. Its
   * binding's checkout is the conformance project's: a start no run caused records the project
   * of its checkout, which must exist then. A second round in one harness takes the
   * first's `checkout`, so the first item stays in the project.
   */
  const fireRound = async (
    harness: Harness,
    key: string,
    checkout = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-fire-'))))
  ) => {
    await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      checkout,
      CONFORMANCE_CODEBASE_ID,
    ]);
    const fields = { limit: { name: 'check', starts: 1 }, cwd: checkout };
    const { start, claimed } = starts(harness);
    const first = (await start(key, fields)).result;
    if (first?.status !== 'admitted') throw new Error('Expected the first round admitted');
    await harness.store.claimPendingWorkflowRun(first.runId);
    return {
      checkout,
      runId: first.runId,
      // A fire: no run caused it.
      fire: (retry?: { refused: string; grant: StartGrant }) => start(key, fields, null, retry),
      // A fire of the same binding refused before launch: on this item as preparing it finds no
      // default AI provider, or, with no item key, as its workflow runs on an item.
      fireRefusedBeforeLaunch: async (onItem = true) => {
        const identity = await claimed(onItem ? key : undefined, { cwd: checkout }, null);
        const failed = await harness.store.failStartBindingPreparation({
          ...identity,
          error: 'launch_preparation_failed',
          refusal: onItem ? 'no_default_provider' : 'item_missing',
        });
        if (!failed) throw new Error('Expected the start refused');
        return identity.receiptId;
      },
      // As the executor completes a step that started nothing: a recorded stop, or none as a
      // binary from before stops were recorded completed it.
      complete: (recordsStop = true) =>
        harness.store.completeWorkflowRun(
          first.runId,
          { duration_ms: 1 },
          recordsStop ? itemStoppedMetadata(null) : undefined
        ),
    };
  };

  test('a fire refused at its limit shows on the item stop, with its grant, not on its own', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fs');
      await round.complete();
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');

      const entries = await entriesOn(harness, 'fs');
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [
            expect.objectContaining({ receiptId: refused.receiptId, reason: 'start_limit' }),
          ],
        }),
      ]);
      const [entry] = entries;
      const read = await harness.store.getStartReceipt(refused.receiptId);
      if (entry === undefined || !('kind' in entry) || entry.kind !== 'stopped')
        throw new Error('Expected the stop');
      expect(entry.cause).toContain("was refused at start limit 'check'");
      expect(entry.cause).not.toContain('its start of');
      expect(attentionItemWithoutRunLines(entry)).toContainEqual(
        expect.stringContaining(
          `archon start retry --start ${read?.bindings[0]?.startId ?? ''} --grant`
        )
      );
    } finally {
      await harness.close();
    }
  });

  test('a fire refused before launch shows on the item stop, with its fix, not on its own', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fp');
      await round.complete();
      const receiptId = await round.fireRefusedBeforeLaunch();

      const entries = await entriesOn(harness, 'fp');
      expect(entries).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [expect.objectContaining({ receiptId, reason: 'no_default_provider' })],
        }),
      ]);
      const [entry] = entries;
      if (entry === undefined || !('kind' in entry) || entry.kind !== 'stopped')
        throw new Error('Expected the stop');
      expect(entry.cause).toContain('was refused: no default AI provider is set');
      expect(attentionItemWithoutRunLines(entry)).toContain(
        'set one: archon ai default <provider>'
      );
    } finally {
      await harness.close();
    }
  });

  test('a fire refused at its limit on an item no stop is listed for is its own entry', async () => {
    const harness = await makeHarness();
    try {
      const round = await fireRound(harness, 'fn');
      await round.complete(false);
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');
      expect(await entriesOn(harness, 'fn')).toEqual([
        expect.objectContaining({
          kind: 'refused_start',
          start: expect.objectContaining({ receiptId: refused.receiptId }),
        }),
      ]);
    } finally {
      await harness.close();
    }
  });

  test('a fire refused at its limit while the step runs shows on the stop the step leaves, until a granted retry', async () => {
    const harness = await makeHarness();
    try {
      const { store } = harness;
      const round = await fireRound(harness, 'fr');
      const refused = await round.fire();
      expect(refused.result?.status).toBe('refused');
      const listed = async () =>
        (await entriesOn(harness, 'fr')).filter(
          entry => 'kind' in entry && (entry.kind === 'stopped' || entry.kind === 'refused_start')
        );
      // The running step holds the item: neither a stop nor the refusal is listed for it.
      expect(await listed()).toEqual([]);
      await round.complete();
      expect(await listed()).toEqual([
        expect.objectContaining({
          kind: 'stopped',
          stoppedIn: expect.objectContaining({ runId: round.runId }),
          refusedStarts: [expect.objectContaining({ receiptId: refused.receiptId })],
        }),
      ]);

      // A granted retry starts a step on the item, which closes the stop and the refusal.
      const grant: StartGrant = {
        itemId: (await store.getWorkflowRun(round.runId))?.item_id ?? '',
        limitName: 'check',
        act: { via: 'cli', by: { declared: 'maintainer' }, byProof: 'declared', fromRun: null },
      };
      const granted = await round.fire({ refused: refused.receiptId, grant });
      expect(granted.result?.status).toBe('admitted');
      expect(await listed()).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('each refused start shows exactly once: folded on its stop, on its own item, or on no item', async () => {
    const harness = await makeHarness();
    try {
      const stopped = await fireRound(harness, 'once-stopped');
      await stopped.complete();
      const folded = (await stopped.fire()).receiptId;
      const quiet = await fireRound(harness, 'once-quiet', stopped.checkout);
      await quiet.complete(false);
      const standalone = (await quiet.fire()).receiptId;
      // Last: a later start of the binding would replace a refusal on no item.
      const noItem = await quiet.fireRefusedBeforeLaunch(false);
      const ids: string[] = [folded, standalone, noItem];

      const shown = (await listAttentionQueue(itemDeps(harness).queue)).flatMap(entry =>
        !('kind' in entry)
          ? []
          : entry.kind === 'refused_start'
            ? [{ receiptId: entry.start.receiptId, on: entry.item?.key ?? null }]
            : entry.kind === 'stopped'
              ? (entry.refusedStarts ?? []).map(start => ({
                  receiptId: start.receiptId,
                  on: `stop of ${entry.item?.key}`,
                }))
              : []
      );
      expect(shown.filter(entry => ids.includes(entry.receiptId))).toEqual(
        expect.arrayContaining([
          { receiptId: folded, on: 'stop of once-stopped' },
          { receiptId: standalone, on: 'once-quiet' },
          { receiptId: noItem, on: null },
        ])
      );
      expect(shown.filter(entry => ids.includes(entry.receiptId))).toHaveLength(3);
    } finally {
      await harness.close();
    }
  });
}
