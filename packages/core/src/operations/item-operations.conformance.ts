/**
 * The item title and priority operations' conformance fixtures: every surface (core called
 * directly, the CLI, HTTP) runs them through its own transport, from `runOperatorConformance`,
 * and must return the same result, or the same refusal, for the same input. Who may write is
 * the table's admin check, proven for every admin entry by `operator-permissions.conformance`.
 * How priority orders queued starts is the store's (`item-priorities.conformance-harness`).
 */
import { describe, expect, test } from 'bun:test';
import { ITEM_TITLE_MAX_LENGTH } from '@archon/workflows/schemas/workflow-run';
import type { ConformanceHost } from './operation.conformance';
import { unknownProjectRefusal } from './run-target';

export function itemConformance(host: ConformanceHost): void {
  describe('item title and priority operations', () => {
    const { call } = host;
    const refused = (code: string) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/) }),
    });
    const projectKey = async (): Promise<string> => {
      const { getCodebase } = await import('../db/codebases');
      const { projectRefForCodebase } = await import('./attention-queue');
      const codebase = await getCodebase(host.codebaseId);
      if (codebase === null) throw new Error('The conformance project is not registered.');
      return projectRefForCodebase(codebase).key;
    };

    test('a title on a key no run has used writes the item; setting it again replaces it', async () => {
      const key = await projectKey();
      const title = (text: string) =>
        call('itemTitleSet', { project: 'conformance', item: 'titled', title: text });
      const first = await title('First try');
      expect(first).toEqual({
        ok: true,
        result: {
          item: { id: expect.any(String), projectKey: key, key: 'titled', title: 'First try' },
        },
      });
      expect(await title('  Ship the order  ')).toMatchObject({
        ok: true,
        result: { item: { key: 'titled', title: 'Ship the order' } },
      });
      expect((await host.store.getItemRuns(key, 'titled'))?.item.title).toBe('Ship the order');

      expect(await title('   ')).toEqual(refused('input_invalid'));
      expect(await title('x'.repeat(ITEM_TITLE_MAX_LENGTH + 1))).toEqual(refused('input_invalid'));
      expect(
        await call('itemTitleSet', { project: 'no-such-project', item: 'titled', title: 'X' })
      ).toEqual(refused('unknown_project'));
      expect((await host.store.getItemRuns(key, 'titled'))?.item.title).toBe('Ship the order');
    });

    test('a project key no codebase is registered as is refused on a write and a read, writing nothing', async () => {
      const target = { project: 'acem/web', item: 'issue-1' };
      // The one unknown_project refusal every surface answers, the HTTP item reads too.
      expect(await call('itemPrioritySet', target)).toEqual({
        ok: false,
        refusal: unknownProjectRefusal('acem/web', { byKey: true }),
      });
      expect(await call('itemPriorityWithdraw', target)).toEqual(refused('unknown_project'));
      // The item read behind every run verb: a typo is not "no item".
      expect(await call('runCancel', target)).toEqual(refused('unknown_project'));
      expect(await host.store.getItemRuns('acem/web', 'issue-1')).toBeNull();

      // A registered project named by its own project key, as Archon prints it, still writes.
      const key = await projectKey();
      expect(key).not.toBe('conformance');
      expect(await call('itemPrioritySet', { project: key, item: 'keyed' })).toMatchObject({
        ok: true,
        result: { item: { projectKey: key, key: 'keyed' } },
      });
    });

    test("priority set and withdraw: a member keeps its work order's, and withdrawing creates no item", async () => {
      const key = await projectKey();
      const target = (item: string) => ({ project: 'conformance', item });
      expect(await call('itemPrioritySet', target('order'))).toEqual({
        ok: true,
        result: {
          item: { projectKey: key, key: 'order' },
          priority: { own: true, inheritedFrom: [] },
        },
      });
      await host.store.recordItemLink({
        projectKey: key,
        fromKey: 'member',
        toKey: 'order',
        kind: 'part_of',
        via: 'cli',
        by: null,
        byProof: null,
        fromRun: null,
      });
      const order = (await host.store.getItemRuns(key, 'order'))?.item;
      expect(await call('itemPrioritySet', target('member'))).toEqual({
        ok: true,
        result: {
          item: { projectKey: key, key: 'member' },
          priority: { own: true, inheritedFrom: [order] },
        },
      });

      // A member's own clear leaves what its work order gives it.
      expect(await call('itemPriorityWithdraw', target('member'))).toEqual({
        ok: true,
        result: {
          item: { projectKey: key, key: 'member' },
          priority: { own: false, inheritedFrom: [order] },
        },
      });
      expect(await call('itemPriorityWithdraw', target('order'))).toEqual({
        ok: true,
        result: { item: { projectKey: key, key: 'order' }, priority: null },
      });
      const memberId = (await host.store.getItemRuns(key, 'member'))?.item.id ?? '';
      expect(await host.store.getItemPriority(memberId)).toBeNull();

      expect(await call('itemPriorityWithdraw', target('never-named'))).toEqual(
        refused('unknown_item')
      );
      expect(await host.store.getItemRuns(key, 'never-named')).toBeNull();
    });
  });
}
