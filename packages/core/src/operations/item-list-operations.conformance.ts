/**
 * The item list operation's conformance fixtures: every surface (core called directly, the
 * CLI, HTTP, the chat tools, MCP) runs them through its own transport, from
 * `runOperatorConformance`, and must return the same result, or the same refusal, for the same
 * input. The conformance project holds other suites' items too, so a case reads its own keys.
 */
import { describe, expect, test } from 'bun:test';
import { ITEM_STANDING_STATES } from '@archon/workflows/item-standing';
import type { ItemList } from '@archon/workflows/item-window';
import type { ConformanceHost } from './operation.conformance';

export function itemListConformance(host: ConformanceHost): void {
  describe('item list operation', () => {
    /** A step on item `key` of the conformance project that completed; `asks` stay open on it. */
    async function completedStep(key: string, asks: { question: string }[] = []): Promise<void> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: key,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
        asks: asks.map(({ question }) => ({
          question,
          context: 'Two ways.',
          options: [
            { id: 'keep', does: 'Keep it.', cost: 'None.' },
            { id: 'drop', does: 'Drop it.', cost: 'Breaks configs.' },
          ],
          recommendation: null,
          artifacts: [],
        })),
      });
    }
    async function list(input: Record<string, unknown>): Promise<ItemList> {
      const outcome = await host.call('itemList', { project: 'conformance', ...input });
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as ItemList;
    }
    const standing = (read: ItemList, key: string) =>
      read.items.find(entry => entry.item.key === key)?.standing.state;

    test('without state it lists the items between runs and leaves out done and resting ones', async () => {
      // Waiting on an ask its last run left: no run is live, and it is still in flight.
      await completedStep('list-asking', [{ question: 'Keep the flag?' }]);
      await completedStep('list-merged');
      const merged = await host.call('itemMergeRecord', {
        project: 'conformance',
        item: 'list-merged',
        change: 'https://example.test/pull/1',
        at: '2026-12-01T10:00:00Z',
      });
      expect(merged.ok).toBe(true);
      await completedStep('list-ended');
      const ended = await host.call('itemEnd', {
        project: 'conformance',
        item: 'list-ended',
        reason: 'Nothing more.',
      });
      expect(ended.ok).toBe(true);

      const unsettled = await list({});
      expect(unsettled.states).toEqual(
        ITEM_STANDING_STATES.filter(state => state !== 'done' && state !== 'resting')
      );
      expect(standing(unsettled, 'list-asking')).toBe('waiting');
      expect(standing(unsettled, 'list-merged')).toBeUndefined();
      expect(standing(unsettled, 'list-ended')).toBeUndefined();
      expect(unsettled.items.every(entry => unsettled.states.includes(entry.standing.state))).toBe(
        true
      );

      const done = await list({ state: ['done'] });
      expect(standing(done, 'list-merged')).toBe('done');
      expect(done.items.every(entry => entry.standing.state === 'done')).toBe(true);
      expect(standing(await list({ state: ['resting'] }), 'list-ended')).toBe('resting');

      // The totals count every item of the project, whatever the filter keeps.
      const counted = Object.values(done.totals).reduce((sum, count) => sum + count, 0);
      const every = await list({ state: [...ITEM_STANDING_STATES] });
      expect(every.items).toHaveLength(counted);
      expect(every.totals).toEqual(done.totals);
    });

    test('an unknown project and a state no item stands in are refused', async () => {
      expect(await host.call('itemList', { project: 'no-such-project' })).toEqual({
        ok: false,
        refusal: expect.objectContaining({ code: 'unknown_project' }),
      });
      expect(await host.call('itemList', { project: 'conformance', state: ['nope'] })).toEqual({
        ok: false,
        refusal: expect.objectContaining({ code: 'input_invalid' }),
      });
    });
  });
}
