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

    test('cleanupMerged reports every project, and leaves a gone repository unreleased', async () => {
      const { createCodebase } = await import('../db/codebases');
      const gone = await createCodebase({
        name: 'gone',
        default_cwd: join(host.home, 'gone-checkout'),
      });
      await worktree(gone.id, 'gone-branch', join(host.home, 'gone-worktree'));

      const { projects, totals } = resultOf<CleanupMergedResult>(await call('cleanupMerged', {}));
      // The conformance project is no Git checkout, so its sweep fails; the next one still runs.
      expect(projects.find(entry => entry.codebaseId === host.codebaseId)?.kind).toBe('failed');
      expect(projects.find(entry => entry.codebaseId === gone.id)).toMatchObject({
        kind: 'repository-gone',
        released: false,
        environments: [{ branchName: 'gone-branch' }],
      });
      expect(totals).toMatchObject({ failed: 1, notChecked: 1 });
    });

    test('cleanupMerged releases a gone repository only on releaseGone', async () => {
      const { projects } = resultOf<CleanupMergedResult>(
        await call('cleanupMerged', { releaseGone: true })
      );
      expect(projects.find(entry => entry.path === join(host.home, 'gone-checkout'))).toMatchObject(
        {
          kind: 'repository-gone',
          released: true,
          releases: [{ branchName: 'gone-branch', kind: 'released', directory: 'already-gone' }],
        }
      );
    });

    test.each([{ days: -1 }, { days: 1.5 }, {}, { days: 1, merged: true }])(
      'cleanupStale refuses %j as input_invalid',
      async input => {
        const outcome = await call('cleanupStale', input);
        expect(outcome.ok ? undefined : outcome.refusal.code).toBe('input_invalid');
      }
    );

    test('cleanupStale sweeps by the days it was given', async () => {
      const result = resultOf<CleanupStaleResult>(await call('cleanupStale', { days: 1 }));
      expect(result).toMatchObject({
        days: 1,
        worktrees: { environments: [], cleaned: 0, skipped: 0, failed: 0 },
        containers: { removed: [], skipped: [], errors: [] },
      });
    });
  });
}
