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

    /**
     * A project of the test's own, so no case reads another's records whatever order the
     * cases run in. Its checkout is a directory that exists, or, with `gone`, one that does not.
     */
    async function project(name: string, checkout: 'present' | 'gone' = 'present') {
      const { createCodebase } = await import('../db/codebases');
      const path = join(host.home, 'projects', name);
      if (checkout === 'present') await mkdir(path, { recursive: true });
      return (await createCodebase({ name, default_cwd: path })).id;
    }

    /** A worktree record of `codebaseId` whose directory exists. */
    async function liveWorktree(codebaseId: string, branch: string) {
      const path = join(host.home, 'worktrees', branch);
      await mkdir(path, { recursive: true });
      return worktree(codebaseId, branch, path);
    }

    beforeAll(() => {
      // The sweeps read each record's platform policy, as a server or CLI registers them.
      setPlatformPolicies([{ id: 'cli', workspaceRetention: 'age-based' }]);
    });

    test('environments lists every project with an active worktree', async () => {
      const codebaseId = await project('listed');
      const env = await liveWorktree(codebaseId, 'listed');

      const listed = resultOf<{
        projects: { codebaseId: string; environments: { id: string }[] }[];
      }>(await call('isolationList', {}));
      const entry = listed.projects.find(listedProject => listedProject.codebaseId === codebaseId);
      expect(entry?.environments.map(environment => environment.id)).toEqual([env.id]);
    });

    // One test owns the gone project, so the no-opt-in and opt-in calls cannot be split apart.
    // That one failing project does not stop the next is the core unit tests' to prove, over
    // projects in an order they set.
    test('cleanupMerged releases a gone repository only on releaseGone', async () => {
      const gone = await project('merged-gone', 'gone');
      await worktree(gone, 'gone-branch', join(host.home, 'worktrees', 'merged-gone-missing'));

      const unasked = resultOf<CleanupMergedResult>(await call('isolationCleanupMerged', {}));
      expect(unasked.projects.find(entry => entry.codebaseId === gone)).toMatchObject({
        kind: 'repository-gone',
        released: false,
        environments: [{ branchName: 'gone-branch' }],
      });

      const asked = resultOf<CleanupMergedResult>(
        await call('isolationCleanupMerged', { releaseGone: true })
      );
      expect(asked.projects.find(entry => entry.codebaseId === gone)).toMatchObject({
        kind: 'repository-gone',
        released: true,
        releases: [{ branchName: 'gone-branch', kind: 'released', directory: 'already-gone' }],
      });
    });

    test.each([{ days: -1 }, { days: 1.5 }, {}, { days: 1, merged: true }])(
      'cleanupStale refuses %j as input_invalid',
      async input => {
        const outcome = await call('isolationCleanupStale', input);
        expect(outcome.ok ? undefined : outcome.refusal.code).toBe('input_invalid');
      }
    );

    test('cleanupStale sweeps every project by the days it was given', async () => {
      const codebaseId = await project('stale-fresh');
      // Created now, so nothing in the project is a day old.
      await liveWorktree(codebaseId, 'stale-fresh');
      const result = resultOf<CleanupStaleResult>(await call('isolationCleanupStale', { days: 1 }));
      expect(result.days).toBe(1);
      expect(result.projects.find(entry => entry.codebaseId === codebaseId)).toEqual({
        codebaseId,
        repositoryUrl: null,
        path: join(host.home, 'projects', 'stale-fresh'),
        ghostsReconciled: 0,
        unknownPlatform: [],
        worktrees: [],
        containers: { removed: [], skipped: [], errors: [] },
      });
    });

    // Age says nothing about whether a disk is unplugged: the result says why the records were
    // kept, and the merged cleanup call it names releases them.
    test("cleanupStale keeps a gone repository's records, with the reason and the call that releases them", async () => {
      const codebaseId = await project('stale-gone', 'gone');
      const env = await worktree(
        codebaseId,
        'stale-gone',
        join(host.home, 'worktrees', 'stale-gone-missing')
      );

      const result = resultOf<CleanupStaleResult>(await call('isolationCleanupStale', { days: 1 }));
      const kept = result.projects.find(entry => entry.codebaseId === codebaseId);
      expect(kept).toMatchObject({
        repositoryGone: {
          reason: `${join(host.home, 'projects', 'stale-gone')} does not exist; its environments were not checked`,
          release: { operation: 'isolationCleanupMerged', input: { releaseGone: true } },
          environments: [{ branchName: 'stale-gone' }],
        },
        ghostsReconciled: 0,
      });
      const listed = resultOf<{
        projects: { codebaseId: string; environments: { id: string }[] }[];
      }>(await call('isolationList', {}));
      expect(
        listed.projects.find(entry => entry.codebaseId === codebaseId)?.environments
      ).toMatchObject([{ id: env.id }]);

      // The call the result names is one this surface serves, and it releases the records.
      const release = kept?.repositoryGone?.release;
      if (!release) throw new Error('no release call reported');
      const released = resultOf<CleanupMergedResult>(await call(release.operation, release.input));
      expect(released.projects.find(entry => entry.codebaseId === codebaseId)).toMatchObject({
        kind: 'repository-gone',
        released: true,
      });
    });

    // Forced, so no completion check reads git: each refusal comes before the removal.
    test.each([
      { name: 'a branch no environment has', branch: 'complete-absent', code: 'unknown_branch' },
      { name: 'a branch two projects share', branch: 'complete-shared', code: 'branch_ambiguous' },
    ])('complete refuses $name', async ({ branch, code }) => {
      if (code === 'branch_ambiguous') {
        for (const name of ['complete-first', 'complete-second'])
          await worktree(await project(name), branch, join(host.home, 'worktrees', name));
      }
      const outcome = await call('isolationComplete', { branch, force: true });
      expect(outcome.ok ? undefined : outcome.refusal.code).toBe(code);
    });

    // A present checkout with no creation proof is not Archon's to remove; force keeps it too.
    test('complete refuses a worktree whose ownership cannot be proved, and keeps it', async () => {
      const env = await liveWorktree(await project('complete-unproven'), 'complete-unproven');
      const outcome = await call('isolationComplete', { branch: 'complete-unproven', force: true });
      expect(outcome.ok ? undefined : outcome.refusal.code).toBe('not_removable');
      const { getById } = await import('../db/isolation-environments');
      expect((await getById(env.id))?.status).toBe('active');
    });

    test.each([{}, { branch: '' }, { branch: 'b', force: false }])(
      'complete refuses %j as input_invalid',
      async input => {
        const outcome = await call('isolationComplete', input);
        expect(outcome.ok ? undefined : outcome.refusal.code).toBe('input_invalid');
      }
    );
  });
}
