/**
 * The merge signals against real git.
 *
 * `isBranchMerged` and `isPatchEquivalent` are what cleanup asks before reclaiming a
 * worktree, and both answers depend on git behavior no mock can assert: a squash merge
 * of more than one commit looks unmerged to both, and `git cherry` refuses a branch ref
 * that no longer exists. Cleanup's decision order is built on those two facts (#3471).
 * `readContentLanding` is the one that sees such a squash, by its content.
 */
import { describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';

// Silence the expected-failure log line; this file runs git for real, in its own
// process group (see `testGroups`), so nothing else observes this mock.
const silentLogger = {
  fatal: mock(() => undefined),
  error: mock(() => undefined),
  warn: mock(() => undefined),
  info: mock(() => undefined),
  debug: mock(() => undefined),
  trace: mock(() => undefined),
  child: mock(() => silentLogger),
};
mock.module('@archon/paths', () => ({ createLogger: mock(() => silentLogger) }));

import {
  countCommitsNotReachedBy,
  isBranchMerged,
  isRevCoveredBy,
  isPatchEquivalent,
  localBranchExists,
} from './branch';
import { commitOf, isAncestor } from './commits';
import { type ContentLanding, readContentLanding } from './content-landing';
import { GitFailure } from './errors';
import { toBranchName, toRepoPath, toWorktreePath } from './types';

const trackTempRoot = trackTempRoots();

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(['git', '-c', 'user.email=t@e.com', '-c', 'user.name=T', ...args], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.toString()}`);
  }
  return result.stdout.toString().trim();
}

function commit(repo: string, name: string, body: string): void {
  writeFileSync(join(repo, name), body);
  git(repo, 'add', name);
  git(repo, 'commit', '-q', '-m', `add ${name}`);
}

/** A fresh repo on `main` with one commit. */
function repoOnMain(): string {
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'merge-signals-')));
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '-b', 'main', repo);
  commit(repo, 'base.txt', 'base\n');
  return repo;
}

/** `repoOnMain` plus a two-commit `feature` branch squash-merged into `main`. */
function repoWithSquashMergedFeature(): string {
  const repo = repoOnMain();
  git(repo, 'checkout', '-q', '-b', 'feature');
  commit(repo, 'one.txt', 'one\n');
  commit(repo, 'two.txt', 'two\n');
  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--squash', 'feature');
  git(repo, 'commit', '-q', '-m', 'squash feature (#1)');
  return repo;
}

/** Runs `work` with `feature` checked out, then returns to `main`. */
function onFeature(repo: string, work: () => void): void {
  git(repo, 'checkout', '-q', 'feature');
  work();
  git(repo, 'checkout', '-q', 'main');
}

describe('merge signals against real git', () => {
  test('a multi-commit squash merge is invisible to both commit signals', async () => {
    const repo = toRepoPath(repoWithSquashMergedFeature());
    const feature = toBranchName('feature');
    const main = toBranchName('main');

    expect(await isBranchMerged(repo, feature, main)).toBe(false);
    expect(await isPatchEquivalent(repo, feature, main)).toBe(false);
  });

  test.each(['merge-tip', 'past-merge', 'integrated'] as const)(
    'patch equivalence checks unpublished merge commits: %s',
    async mode => {
      const repo = toRepoPath(repoOnMain());
      git(repo, 'checkout', '-q', '-b', 'feature');
      commit(repo, 'left.txt', 'left\n');
      const left = git(repo, 'rev-parse', 'HEAD');
      git(repo, 'checkout', '-q', 'main');
      commit(repo, 'right.txt', 'right\n');
      git(repo, 'checkout', '-q', 'feature');
      git(repo, 'merge', '-q', '--no-ff', 'main', '-m', 'local merge');
      writeFileSync(join(repo, 'resolution.txt'), 'unpublished resolution\n');
      git(repo, 'add', 'resolution.txt');
      git(repo, 'commit', '-q', '--amend', '--no-edit');
      if (mode === 'past-merge') commit(repo, 'later.txt', 'later\n');
      const tip = git(repo, 'rev-parse', 'feature');
      git(repo, 'checkout', '-q', 'main');
      git(repo, 'merge', '-q', '--no-ff', left, '-m', 'published merge');
      if (mode === 'past-merge') git(repo, 'cherry-pick', tip);
      expect(
        git(repo, 'cherry', 'main', 'feature')
          .split('\n')
          .filter(Boolean)
          .every(line => line.startsWith('-'))
      ).toBe(true);
      if (mode === 'integrated')
        git(repo, 'merge', '-q', '--no-ff', 'feature', '-m', 'integrate resolution');

      expect(await isPatchEquivalent(repo, toBranchName('feature'), 'main')).toBe(
        mode === 'integrated'
      );
    }
  );

  // Cleanup deletes the branch on `landed`, so each refusal here is work it would lose.
  test.each<{ name: string; then?: (repo: string) => void; landing: ContentLanding }>([
    { name: 'a squash of two commits', landing: 'landed' },
    {
      name: 'a base that moved on elsewhere',
      then: repo => commit(repo, 'other.txt', 'other\n'),
      landing: 'landed',
    },
    {
      name: 'one more commit on the branch',
      then: repo => onFeature(repo, () => commit(repo, 'three.txt', 'three\n')),
      landing: 'not_landed',
    },
    {
      name: 'a later commit that deletes a landed file',
      then: repo =>
        onFeature(repo, () => {
          git(repo, 'rm', '-q', 'two.txt');
          git(repo, 'commit', '-q', '-m', 'drop two');
        }),
      landing: 'not_landed',
    },
    {
      name: 'landed lines that changed again on the base',
      then: repo => commit(repo, 'two.txt', 'changed\n'),
      landing: 'conflict',
    },
  ])('readContentLanding after a squash merge: $name', async ({ then, landing }) => {
    const repo = repoWithSquashMergedFeature();
    then?.(repo);
    expect(await readContentLanding(toRepoPath(repo), 'refs/heads/feature', 'main')).toBe(landing);
  });

  test('readContentLanding does not call a branch that undid itself landed', async () => {
    const repo = repoOnMain();
    git(repo, 'checkout', '-q', '-b', 'feature');
    commit(repo, 'one.txt', 'one\n');
    git(repo, 'revert', '--no-edit', 'HEAD');
    git(repo, 'checkout', '-q', 'main');
    commit(repo, 'other.txt', 'other\n');
    expect(await readContentLanding(toRepoPath(repo), 'feature', 'main')).toBe('not_landed');
  });

  test.each(['ours', 'union'])(
    'readContentLanding is not fooled by a merge=%s driver that drops the branch side',
    async driver => {
      const repo = repoOnMain();
      if (driver === 'ours') git(repo, 'config', 'merge.ours.driver', 'true');
      commit(repo, '.gitattributes', `*.txt merge=${driver}\n`);
      commit(repo, 'base.txt', 'base\nlast\n');
      git(repo, 'checkout', '-q', '-b', 'feature');
      commit(repo, 'base.txt', 'base\n');
      git(repo, 'checkout', '-q', 'main');
      commit(repo, 'base.txt', 'base\nlast\nmore\n');
      expect(await readContentLanding(toRepoPath(repo), 'feature', 'main')).toBe('conflict');
    }
  );

  test('isPatchEquivalent fails outright once the local branch ref is gone', async () => {
    const repoPath = repoWithSquashMergedFeature();
    git(repoPath, 'branch', '-D', 'feature');
    const repo = toRepoPath(repoPath);
    const feature = toBranchName('feature');
    const main = toBranchName('main');

    expect(await localBranchExists(repo, feature)).toBe(false);
    // The failure cleanup used to report as an unresolvable "merge check failed".
    await expect(isPatchEquivalent(repo, feature, main)).rejects.toThrow('unknown commit');
    // `git branch --merged` lists refs rather than resolving one, so it stays silent.
    expect(await isBranchMerged(repo, feature, main)).toBe(false);
  });

  test('a fast-forward merge is visible to git ancestry', async () => {
    const repo = toRepoPath(repoOnMain());
    git(repo, 'checkout', '-q', '-b', 'ff-feature');
    commit(repo, 'three.txt', 'three\n');
    git(repo, 'checkout', '-q', 'main');
    git(repo, 'merge', '-q', '--ff-only', 'ff-feature');

    expect(await isBranchMerged(repo, toBranchName('ff-feature'), toBranchName('main'))).toBe(true);
  });

  // Once git proves the branch merged, cleanup asks `git cherry <base> HEAD` in the
  // worktree: HEAD at the merged tip passes, and a detached commit past it does not.
  test('isPatchEquivalent judges a worktree HEAD the same way as the merged branch', async () => {
    const repoPath = repoWithSquashMergedFeature();
    const worktree = join(repoPath, '..', 'wt-head');
    git(repoPath, 'worktree', 'add', '-q', '--detach', worktree, 'main');
    const wt = toWorktreePath(worktree);
    const main = toBranchName('main');

    expect(await isPatchEquivalent(wt, 'HEAD', main, { throwOnExpectedError: true })).toBe(true);

    commit(worktree, 'detached.txt', 'detached\n');
    expect(await isPatchEquivalent(wt, 'HEAD', main, { throwOnExpectedError: true })).toBe(false);
  });

  // Cleanup trusts a merged PR only for the commits it carried: the local branch tip
  // must be the PR head or behind it.
  test('isRevCoveredBy tells a branch at its merged PR head from one past it', async () => {
    const repoPath = repoWithSquashMergedFeature();
    const repo = toRepoPath(repoPath);
    const prHead = git(repoPath, 'rev-parse', 'feature');

    expect(await isRevCoveredBy(repo, 'refs/heads/feature', prHead, 'origin')).toBe(true);

    // The branch name is reused and gains work the merged PR never saw.
    git(repoPath, 'checkout', '-q', 'feature');
    commit(repoPath, 'later.txt', 'later\n');
    expect(await isRevCoveredBy(repo, 'refs/heads/feature', prHead, 'origin')).toBe(false);
  });

  // With the branch ref gone, a worktree's HEAD is the only local tip left, and a
  // detached HEAD can hold committed work no ref points at.
  test('isRevCoveredBy reads a worktree HEAD past the PR head after the branch ref is gone', async () => {
    const repoPath = repoWithSquashMergedFeature();
    const prHead = git(repoPath, 'rev-parse', 'feature');
    const worktree = join(repoPath, '..', 'wt');
    git(repoPath, 'worktree', 'add', '-q', '--detach', worktree, 'feature');
    commit(worktree, 'detached.txt', 'detached\n');
    git(repoPath, 'branch', '-D', 'feature');

    expect(await isRevCoveredBy(toWorktreePath(worktree), 'HEAD', prHead, 'origin')).toBe(false);
  });

  // A bot or a maintainer pushed the last PR commit from another checkout, so the
  // PR head exists only on the remote until it is fetched.
  test('isRevCoveredBy fetches a PR head that exists only on the remote', async () => {
    const { local, elsewhere } = cloneWithRemoteFeature();
    commit(elsewhere, 'bot-fix.txt', 'fix\n');
    git(elsewhere, 'push', '-q', 'origin', 'feature');
    const prHead = git(elsewhere, 'rev-parse', 'HEAD');
    expect(() => git(local, 'cat-file', '-e', `${prHead}^{commit}`)).toThrow();

    const covered = await isRevCoveredBy(toRepoPath(local), 'refs/heads/feature', prHead, 'origin');

    expect(covered).toBe(true);
  });

  test('isRevCoveredBy throws with the fetch failure when the remote lacks the PR head', async () => {
    const { local } = cloneWithRemoteFeature();
    const unknown = '0123456789abcdef0123456789abcdef01234567';

    const failure = await isRevCoveredBy(
      toRepoPath(local),
      'refs/heads/feature',
      unknown,
      'origin'
    ).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(GitFailure);
    expect(failure).toMatchObject({ kind: 'coverage_fetch', code: 128 });
  });

  test('isRevCoveredBy identifies ancestry inspection failures', async () => {
    const repo = toRepoPath(repoOnMain());
    const head = git(repo, 'rev-parse', 'HEAD');
    const failure = await isRevCoveredBy(repo, 'refs/heads/missing', head, 'origin').catch(
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(GitFailure);
    expect(failure).toMatchObject({ kind: 'coverage_ancestry', code: 128 });
  });

  test('isRevCoveredBy does not fetch into a path git cannot read', async () => {
    const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'merge-signals-none-')));
    await expect(
      isRevCoveredBy(toRepoPath(root), 'HEAD', 'f'.repeat(40), 'origin')
    ).rejects.toMatchObject({ kind: 'not_repository' });
  });

  test('commitOf tells no such commit from a git that could not answer', async () => {
    const repo = toRepoPath(repoOnMain());
    const head = git(repo, 'rev-parse', 'HEAD');
    expect(await commitOf(repo, 'refs/heads/main')).toBe(head);
    for (const rev of [
      'missing',
      '-missing',
      'f'.repeat(40),
      git(repo, 'rev-parse', 'HEAD^{tree}'),
    ])
      expect(await commitOf(repo, rev)).toBeUndefined();

    writeFileSync(join(repo, '.git', 'config'), '[invalid');
    await expect(commitOf(repo, 'refs/heads/main')).rejects.toBeInstanceOf(GitFailure);
    await expect(commitOf(repo, 'missing')).rejects.toBeInstanceOf(GitFailure);
  });

  test('a revision that begins with a dash is read as a revision', async () => {
    const repo = toRepoPath(repoOnMain());
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-ref', 'refs/heads/-dash', head);
    expect(await commitOf(repo, '-dash')).toBe(head);
    expect(await isAncestor(repo, '-dash', 'HEAD')).toBe(true);
  });

  test('countCommitsNotReachedBy counts only commits none of the given tips reaches', async () => {
    const { local } = cloneWithRemoteFeature();
    const repo = toRepoPath(local);
    const published = git(local, 'rev-parse', 'refs/heads/feature');

    expect(await countCommitsNotReachedBy(repo, ['refs/heads/feature'], [published])).toBe(0);
    commit(local, 'two.txt', 'two\n');
    expect(await countCommitsNotReachedBy(repo, ['refs/heads/feature'], [published])).toBe(1);
    // A tracking ref is not a tip: only what the caller passes covers anything.
    expect(await countCommitsNotReachedBy(repo, ['refs/heads/feature'], [])).toBeGreaterThan(1);
    // A tip this clone lacks covers nothing and is no error.
    expect(
      await countCommitsNotReachedBy(repo, ['refs/heads/feature'], [published, 'f'.repeat(40)])
    ).toBe(1);
  });

  test('countCommitsNotReachedBy sees a detached worktree HEAD no branch carries', async () => {
    const { local } = cloneWithRemoteFeature();
    const published = git(local, 'rev-parse', 'refs/heads/feature');
    const worktree = join(local, '..', 'detached');
    git(local, 'worktree', 'add', '-q', '--detach', worktree, 'feature');
    commit(worktree, 'detached.txt', 'detached\n');

    expect(
      await countCommitsNotReachedBy(
        toWorktreePath(worktree),
        ['HEAD', 'refs/heads/feature'],
        [published]
      )
    ).toBe(1);
  });

  test('countCommitsNotReachedBy throws rather than reading an unknown rev as zero', async () => {
    const { local } = cloneWithRemoteFeature();

    await expect(
      countCommitsNotReachedBy(toRepoPath(local), ['refs/heads/missing'], [])
    ).rejects.toThrow('Failed to count unpushed commits');
  });
});

/**
 * A bare remote with a pushed `feature` branch, a `local` clone that has it checked
 * out, and a second clone (`elsewhere`) on the same branch that can push past it.
 */
function cloneWithRemoteFeature(): { local: string; elsewhere: string } {
  const seed = repoOnMain();
  const root = trackTempRoot(mkdtempSync(join(tmpdir(), 'merge-signals-remote-')));
  const remote = join(root, 'remote.git');
  git(root, 'clone', '-q', '--bare', seed, remote);
  const local = join(root, 'local');
  git(root, 'clone', '-q', remote, local);
  git(local, 'checkout', '-q', '-b', 'feature');
  commit(local, 'one.txt', 'one\n');
  git(local, 'push', '-q', 'origin', 'feature');
  const elsewhere = join(root, 'elsewhere');
  git(root, 'clone', '-q', '-b', 'feature', remote, elsewhere);
  return { local, elsewhere };
}
