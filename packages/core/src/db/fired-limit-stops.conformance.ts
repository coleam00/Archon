/**
 * Conformance for where a start refused at its item's start limit that no run on the item
 * caused shows (`foldLimitRefusalsOntoStops` in `operations/attention-queue.ts`), run by the
 * SQLite and PostgreSQL integration tests: on the item's listed stop, so attention lists the
 * item once, and on its own only while no stop of its item is listed.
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

export function describeSqlFiredLimitStopConformance(makeHarness: () => Promise<Harness>): void {
  const tempRoot = trackTempRoots();
  /** The attention entries on item `key`, in queue order. */
  const entriesOn = async (harness: Harness, key: string) =>
    (await listAttentionQueue(itemDeps(harness).queue)).filter(
      entry => 'kind' in entry && entry.item?.key === key
    );

  /**
   * A fire's start limit of one on item `key`, its first round admitted and running. Its
   * binding's checkout is the conformance project's: a start no run caused is placed on its
   * item by its checkout alone, which must exist.
   */
  const fireRound = async (harness: Harness, key: string) => {
    const checkout = tempRoot(realpathSync(mkdtempSync(join(tmpdir(), 'archon-fire-'))));
    await harness.db.query('UPDATE remote_agent_codebases SET default_cwd = $1 WHERE id = $2', [
      checkout,
      CONFORMANCE_CODEBASE_ID,
    ]);
    const fields = { limit: { name: 'check', starts: 1 }, cwd: checkout };
    const { start } = starts(harness);
    const first = (await start(key, fields)).result;
    if (first?.status !== 'admitted') throw new Error('Expected the first round admitted');
    await harness.store.claimPendingWorkflowRun(first.runId);
    return {
      runId: first.runId,
      // A fire: no run caused it.
      fire: (retry?: { refused: string; grant: StartGrant }) => start(key, fields, null, retry),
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
          refusedAtLimit: [
            expect.objectContaining({ receiptId: refused.receiptId, reason: 'start_limit' }),
          ],
        }),
      ]);
      const [entry] = entries;
      if (entry === undefined || !('kind' in entry) || entry.kind !== 'stopped')
        throw new Error('Expected the stop');
      expect(entry.cause).toContain("was refused at start limit 'check'");
      expect(entry.cause).not.toContain('its start of');
      expect(attentionItemWithoutRunLines(entry)).toContainEqual(
        expect.stringContaining(
          `archon trigger retry --receipt ${refused.receiptId} --binding binding --grant`
        )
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
          refusedAtLimit: [expect.objectContaining({ receiptId: refused.receiptId })],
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
}
