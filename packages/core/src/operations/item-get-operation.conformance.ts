/**
 * The item read's conformance fixtures: every surface (core called directly, the CLI, HTTP, the
 * chat tools, MCP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same item, or the same refusal, for the same input.
 */
import { describe, expect, test } from 'bun:test';
import { askItemRef } from '@archon/workflows/attention-item-refs';
import type { ItemRead } from '@archon/workflows/item-read';
import { isAttentionDegraded } from '@archon/workflows/schemas/attention-degraded';
import type { ConformanceHost } from './operation.conformance';

export function itemGetConformance(host: ConformanceHost): void {
  describe('item get operation', () => {
    const { call } = host;
    const refused = (code: string) => ({
      ok: false as const,
      refusal: expect.objectContaining({ code, message: expect.stringMatching(/\S/) }),
    });
    async function read(input: Record<string, unknown>): Promise<ItemRead> {
      const outcome = await call('itemGet', input);
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as ItemRead;
    }
    const projectKey = async (): Promise<string> => {
      const { getCodebase } = await import('../db/codebases');
      const { projectRefForCodebase } = await import('./attention-queue');
      const codebase = await getCodebase(host.codebaseId);
      if (codebase === null) throw new Error('The conformance project is not registered.');
      return projectRefForCodebase(codebase).key;
    };
    const rulings = ({ answers }: ItemRead) => answers.filter(answer => answer.kind === 'ruling');

    test('it gives the id of a ruling the caller did not record, which withdraws it', async () => {
      const named = { project: 'conformance', item: 'get-ruled' };
      await host.store.recordItemRuling({
        projectKey: await projectKey(),
        key: named.item,
        text: 'Keep the old route.',
        via: 'web',
        by: null,
        byProof: null,
        fromRun: null,
      });

      const [ruling] = rulings(await read(named));
      expect(ruling).toMatchObject({ text: 'Keep the old route.', withdrawn: null });
      expect(await call('rulingWithdraw', { ruling: ruling?.id })).toMatchObject({ ok: true });
      expect(rulings(await read(named))).toEqual([
        expect.objectContaining({
          id: ruling?.id,
          withdrawn: expect.objectContaining({ at: expect.any(String) }),
        }),
      ]);
    });

    test('an answered ask reads with its ref and the option chosen, by key and by a run on the item', async () => {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'plan',
        user_message: '',
        codebase_id: host.codebaseId,
        item_key: 'get-asked',
      });
      await host.store.claimPendingWorkflowRun(run.id);
      await host.store.completeWorkflowRun(run.id, { duration_ms: 1 }, undefined, {
        asks: [
          {
            question: 'Keep the flag?',
            context: 'Two ways.',
            options: [
              { id: 'keep', does: 'Keep it.', cost: 'None.' },
              { id: 'drop', does: 'Drop it.', cost: 'Breaks configs.' },
            ],
            recommendation: null,
            artifacts: [],
          },
        ],
      });
      const ask = (await host.store.listOpenItemAsks()).find(
        entry => !isAttentionDegraded(entry) && entry.runId === run.id
      );
      if (ask === undefined || isAttentionDegraded(ask)) throw new Error('the ask did not open');
      const ref = askItemRef(ask.id);
      expect(await call('attentionAnswer', { ref, choose: ['drop'] })).toMatchObject({ ok: true });

      const byKey = await read({ project: 'conformance', item: 'get-asked' });
      expect(byKey.runs.map(({ id }) => id)).toEqual([run.id]);
      expect(byKey.answers).toContainEqual(
        expect.objectContaining({ kind: 'ask', ref, chosen: { id: 'drop', does: 'Drop it.' } })
      );
      expect(await read({ run: run.id })).toEqual(byKey);
    });

    test('a run on no item, an unknown run, key or project, and both forms at once are refused', async () => {
      const bare = await host.store.createWorkflowRun({
        workflow_name: 'plan',
        user_message: '',
        codebase_id: host.codebaseId,
      });
      expect(await call('itemGet', { run: bare.id })).toEqual(refused('no_item'));
      expect(await call('itemGet', { run: crypto.randomUUID() })).toEqual(refused('no_item'));
      expect(await call('itemGet', { project: 'conformance', item: 'get-none' })).toEqual(
        refused('unknown_item')
      );
      expect(await call('itemGet', { project: 'no-such-project', item: 'x' })).toEqual(
        refused('unknown_project')
      );
      expect(
        await call('itemGet', { project: 'conformance', item: 'get-asked', run: bare.id })
      ).toEqual(refused('input_invalid'));
    });
  });
}
