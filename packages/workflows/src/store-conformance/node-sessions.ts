import { beforeEach, describe, expect, test } from 'bun:test';
import type { IWorkflowStore } from '../store';
import { workflowNodeSessionSchema } from '../schemas/workflow-node-session';
import { workflowRunNodeSessionSchema } from '../schemas/workflow-run-node-session';
import type { WorkflowStoreHarness } from '../store-conformance';
import { create } from './fixtures';

/** The provider sessions a store saves per node: across runs by scope, and within one run. */
export function describeNodeSessionConformance(getHarness: () => WorkflowStoreHarness): void {
  describe('node sessions', () => {
    let store: IWorkflowStore;
    beforeEach(() => {
      store = getHarness().store;
    });

    test('both session kinds upsert without replacing created_at; scope deletion honors every filter', async () => {
      const run = await create(store);
      const key = {
        workflow_name: 'conformance',
        node_id: 'build',
        scope_key: 'scope',
        provider: 'claude',
      };
      await store.upsertWorkflowNodeSession({
        ...key,
        model: 'sonnet',
        provider_session_id: 'first',
        last_run_id: run.id,
      });
      const initial = await store.listWorkflowNodeSessions(key);
      expect(workflowNodeSessionSchema.safeParse(initial[0]).success).toBe(true);
      expect(initial[0]?.model).toBe('sonnet');
      await store.upsertWorkflowRunNodeSession({
        workflow_run_id: run.id,
        node_id: 'build',
        provider: 'claude',
        provider_session_id: 'first',
        provider_turn_id: 'turn-1',
      });
      const runInitial = await store.listWorkflowRunNodeSessions(run.id);
      expect(runInitial[0]?.provider_turn_id).toBe('turn-1');
      expect(workflowRunNodeSessionSchema.safeParse(runInitial[0]).success).toBe(true);
      // SQLite's session clock resolves seconds; cross a tick so resetting created_at cannot pass.
      await Bun.sleep(1100);
      await store.upsertWorkflowNodeSession({
        ...key,
        model: null,
        provider_session_id: 'second',
        last_run_id: null,
      });
      const changed = await store.listWorkflowNodeSessions(key);
      expect(changed).toHaveLength(1);
      expect(changed[0]).toMatchObject({
        model: null,
        provider_session_id: 'second',
        last_run_id: null,
        created_at: initial[0]?.created_at,
      });
      await store.upsertWorkflowNodeSession({
        ...key,
        scope_key: 'other',
        model: null,
        provider_session_id: 'other',
        last_run_id: run.id,
      });
      await store.upsertWorkflowNodeSession({
        ...key,
        node_id: 'other',
        model: null,
        provider_session_id: 'other',
        last_run_id: run.id,
      });
      await store.upsertWorkflowRunNodeSession({
        workflow_run_id: run.id,
        node_id: 'build',
        provider: 'codex',
        provider_session_id: 'second',
      });
      const runChanged = await store.listWorkflowRunNodeSessions(run.id);
      // The first session's turn must not stand beside the second session.
      expect(runChanged[0]?.provider_turn_id ?? null).toBeNull();
      expect(runChanged).toEqual([
        expect.objectContaining({
          provider: 'codex',
          provider_session_id: 'second',
          created_at: runInitial[0]?.created_at,
        }),
      ]);
      expect(
        await store.deleteWorkflowNodeSessions({
          workflow_name: 'conformance',
          scope_key: 'scope',
          node_id: 'build',
        })
      ).toEqual({ deleted: 1 });
      expect(await store.listWorkflowNodeSessions(key)).toHaveLength(1);
      expect(
        await store.deleteWorkflowNodeSessions({ workflow_name: 'conformance', scope_key: 'scope' })
      ).toEqual({ deleted: 1 });
      expect(await store.listWorkflowNodeSessions({ ...key, scope_key: 'other' })).toHaveLength(1);
      expect(await store.deleteWorkflowNodeSessions({ workflow_name: 'conformance' })).toEqual({
        deleted: 1,
      });
    });
    test('node sessions are listed and deleted by workflow, scope and node, touching no other', async () => {
      // Each session id spells its own key: workflow/scope/node/provider.
      const all = [
        'a/s1/n1/claude',
        'a/s1/n1/codex',
        'a/s1/n2/claude',
        'a/s2/n1/claude',
        'b/s1/n1/claude',
      ];
      const save = async (): Promise<void> => {
        for (const id of all) {
          const [workflow_name = '', scope_key = '', node_id = '', provider = ''] = id.split('/');
          await store.upsertWorkflowNodeSession({
            workflow_name,
            scope_key,
            node_id,
            provider,
            model: null,
            provider_session_id: id,
            last_run_id: null,
          });
        }
      };
      const list = async (workflow_name: string, scope_key: string): Promise<string[]> =>
        (await store.listWorkflowNodeSessions({ workflow_name, scope_key }))
          .map(row => row.provider_session_id)
          .sort();
      await save();
      expect(await list('a', 's1')).toEqual(['a/s1/n1/claude', 'a/s1/n1/codex', 'a/s1/n2/claude']);
      for (const [filter, deleted, left] of [
        [
          { workflow_name: 'a', scope_key: 's1', node_id: 'n1' },
          2,
          ['a/s1/n2/claude', 'a/s2/n1/claude', 'b/s1/n1/claude'],
        ],
        [{ workflow_name: 'a', scope_key: 's1' }, 3, ['a/s2/n1/claude', 'b/s1/n1/claude']],
        [{ workflow_name: 'a', node_id: 'n1' }, 3, ['a/s1/n2/claude', 'b/s1/n1/claude']],
        [{ workflow_name: 'a' }, 4, ['b/s1/n1/claude']],
        [{ workflow_name: 'c' }, 0, all],
      ] as const) {
        await save();
        expect(await store.deleteWorkflowNodeSessions(filter)).toEqual({ deleted });
        expect([
          ...(await list('a', 's1')),
          ...(await list('a', 's2')),
          ...(await list('b', 's1')),
        ]).toEqual([...left]);
      }

      const [run, other] = [await create(store), await create(store)];
      for (const [workflow_run_id, node_id] of [
        [run.id, 'n1'],
        [run.id, 'n2'],
        [other.id, 'n1'],
      ] as const)
        await store.upsertWorkflowRunNodeSession({
          workflow_run_id,
          node_id,
          provider: 'claude',
          provider_session_id: `${workflow_run_id}/${node_id}`,
        });
      // Sorted: the port promises no order.
      expect(
        (await store.listWorkflowRunNodeSessions(run.id)).map(row => row.provider_session_id).sort()
      ).toEqual([`${run.id}/n1`, `${run.id}/n2`]);
    });
  });
}
