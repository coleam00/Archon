/**
 * The isolation operations' conformance fixtures: every surface (core called directly, the
 * CLI, HTTP) runs them through its own transport, from `runOperatorConformance`, and must
 * return the same result, or the same refusal, for the same input.
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { toBranchName } from '@archon/git';
import { setPlatformPolicies } from '../platforms/registry';
import type { CleanupMergedResult, CleanupStaleResult } from './isolation-operations';
import type { ConformanceHost, SurfaceOutcome } from './operation.conformance';

/** The result of an outcome that must have one. */
function resultOf<R>(outcome: SurfaceOutcome): R {
  if (!outcome.ok) throw new Error(`refused: ${outcome.refusal.code}: ${outcome.refusal.message}`);
  return outcome.result as R;
}

/** The isolation operations' fixtures, over the install `host` opens. */
export function isolationConformance(host: ConformanceHost): void {
  describe('isolation operations', () => {
    const { call } = host;

    /** An active worktree record of `codebaseId` at `workingPath`. */
    async function worktree(codebaseId: string, branch: string, workingPath: string) {
      const { create } = await import('../db/isolation-environments');
      return create({
        codebase_id: codebaseId,
        workflow_type: 'task',
        workflow_id: branch,
        working_path: workingPath,
        branch_name: toBranchName(branch),
        created_by_platform: 'cli',
      });
    }

    beforeAll(() => {
      // The sweeps read each record's platform policy, as a server or CLI registers them.
      setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
    });

    test('environments lists every project with an active worktree', async () => {
      const workingPath = join(host.home, 'worktrees', 'listed');
      await mkdir(workingPath, { recursive: true });
      const env = await worktree(host.codebaseId, 'listed', workingPath);

      const listed = resultOf<{
        projects: { codebaseId: string; environments: { id: string }[] }[];
      }>(await call('environments', {}));
      const project = listed.projects.find(entry => entry.codebaseId === host.codebaseId);
      expect(project?.environments.map(entry => entry.id)).toEqual([env.id]);
    });

    // One test owns the gone project, so the no-opt-in and opt-in calls cannot be split apart.
    test('cleanupMerged reports every project, and releases a gone repository only on releaseGone', async () => {
      const { createCodebase } = await import('../db/codebases');
      const gonePath = join(host.home, 'gone-checkout');
      const gone = await createCodebase({ name: 'gone', default_cwd: gonePath });
      await worktree(gone.id, 'gone-branch', join(host.home, 'gone-worktree'));
      // The conformance project needs a worktree to be swept; it is no Git checkout.
      await mkdir(join(host.home, 'worktrees', 'merged'), { recursive: true });
      await worktree(host.codebaseId, 'merged', join(host.home, 'worktrees', 'merged'));

      const unasked = resultOf<CleanupMergedResult>(await call('cleanupMerged', {}));
      // The conformance project's sweep fails; the next project is still swept.
      expect(unasked.projects.find(entry => entry.codebaseId === host.codebaseId)?.kind).toBe(
        'failed'
      );
      expect(unasked.projects.find(entry => entry.codebaseId === gone.id)).toMatchObject({
        kind: 'repository-gone',
        released: false,
        environments: [{ branchName: 'gone-branch' }],
      });
      expect(unasked.totals).toMatchObject({ failed: 1, notChecked: 1 });

      const asked = resultOf<CleanupMergedResult>(
        await call('cleanupMerged', { releaseGone: true })
      );
      expect(asked.projects.find(entry => entry.codebaseId === gone.id)).toMatchObject({
        kind: 'repository-gone',
        released: true,
        releases: [{ branchName: 'gone-branch', kind: 'released', directory: 'already-gone' }],
      });
    });

    test.each([{ days: -1 }, { days: 1.5 }, {}, { days: 1, merged: true }])(
      'cleanupStale refuses %j as input_invalid',
      async input => {
        const outcome = await call('cleanupStale', input);
        expect(outcome.ok ? undefined : outcome.refusal.code).toBe('input_invalid');
      }
    );

    test('cleanupStale sweeps every project by the days it was given', async () => {
      // A worktree created now, so the project is swept and nothing in it is a day old.
      const workingPath = join(host.home, 'worktrees', 'fresh');
      await mkdir(workingPath, { recursive: true });
      await worktree(host.codebaseId, 'fresh', workingPath);
      const result = resultOf<CleanupStaleResult>(await call('cleanupStale', { days: 1 }));
      expect(result.days).toBe(1);
      expect(result.totals).toEqual({ cleaned: 0, skipped: 0, failed: 0 });
      expect(result.projects.find(entry => entry.codebaseId === host.codebaseId)).toMatchObject({
        kind: 'swept',
        worktrees: [],
        containers: { removed: [], skipped: [], errors: [] },
      });
    });
  });
}
