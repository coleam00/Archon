/**
 * The limit-wait list's conformance fixtures, which every surface runs through its own transport
 * from `runOperatorConformance`. The runs are in a project of their own, so the waits of other
 * suites do not count.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { LimitWaitList } from '@archon/workflows/limit-waits';
import type { IWorkflowStore } from '@archon/workflows/store';
import type { ConformanceHost } from './operation.conformance';

const PROJECT = 'limit-waits';
type NewRun = Parameters<IWorkflowStore['createWorkflowRun']>[0];

export function runListLimitWaitsConformance(host: ConformanceHost): void {
  describe('limit-wait list operation', () => {
    let codebaseId: string;
    let onItem: string;
    let subRun: string;
    let elsewhere: string;

    async function running(input: Partial<NewRun>): Promise<string> {
      const run = await host.store.createWorkflowRun({
        workflow_name: 'build',
        user_message: '',
        ...input,
      });
      await host.store.claimPendingWorkflowRun(run.id);
      return run.id;
    }
    const waitForLimit = (id: string): Promise<void> =>
      host.store.pauseWorkflowRunForWait(
        id,
        {
          owner: 'node',
          nodeId: 'implement',
          kind: 'quota',
          pauseId: `limit-${id}`,
          waitingSince: new Date().toISOString(),
          resumeAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        {
          kind: 'started',
          stepName: 'implement',
          limit: { provider: 'claude', limit_class: 'quota_exhausted' },
        }
      );
    async function list(input: Record<string, unknown>): Promise<LimitWaitList> {
      const outcome = await host.call('runListLimitWaits', { since: '7d', ...input });
      if (!outcome.ok) throw new Error(outcome.refusal.message);
      return outcome.result as LimitWaitList;
    }
    const byRun = (read: LimitWaitList, id: string) => read.waits.find(({ run }) => run.id === id);

    beforeAll(async () => {
      const { createCodebase } = await import('../db/codebases');
      const cwd = join(host.home, PROJECT);
      await mkdir(cwd);
      codebaseId = (await createCodebase({ name: PROJECT, default_cwd: cwd })).id;
      onItem = await running({ codebase_id: codebaseId, item_key: 'issue-7' });
      subRun = await running({ codebase_id: codebaseId, parent_run_id: onItem });
      elsewhere = await running({ codebase_id: host.codebaseId });
      for (const id of [onItem, subRun, elsewhere]) await waitForLimit(id);
      // These two waits are over; the sub-run's still lasts.
      for (const id of [onItem, elsewhere]) await host.store.cancelWorkflowRun(id);
    });

    test("lists one project's waits, over or not, each with its run's item", async () => {
      const read = await list({ project: PROJECT });
      expect(read.total).toBe(2);
      expect(byRun(read, onItem)).toMatchObject({
        run: { workflow: 'build' },
        project: { id: codebaseId, name: PROJECT },
        item: { key: 'issue-7', title: null },
        endedAt: expect.any(String),
        provider: 'claude',
        limitClass: 'quota_exhausted',
      });
      expect(byRun(read, subRun)).toMatchObject({ item: { key: 'issue-7' }, endedAt: null });
    });

    test('lists the waits of every project with all', async () => {
      const read = await list({ all: true, limit: 500 });
      for (const id of [onItem, subRun, elsewhere]) expect(byRun(read, id)).toBeDefined();
    });

    test('refuses a bad time, project with all, and an unknown project', async () => {
      const refused = async (input: Record<string, unknown>) => {
        const outcome = await host.call('runListLimitWaits', input);
        return outcome.ok ? undefined : outcome.refusal.code;
      };
      expect(await refused({ project: PROJECT, since: 'yesterday' })).toBe('input_invalid');
      expect(await refused({ project: PROJECT, all: true })).toBe('input_invalid');
      expect(await refused({ project: 'nowhere' })).toBe('unknown_project');
    });
  });
}
