import { lstat } from 'fs/promises';
import { isMissingPathError } from '@archon/paths/missing-path';
import { GitFailure } from './errors';
import { execFileAsync } from './exec';
import { GIT_TIMEOUT_MS, GIT_TREE_TIMEOUT_MS } from './git-timeouts';
import { SHORT_LOCK_WAIT_MS, waitOutGitLocks } from './lock-wait';

/**
 * How much a removal overrides. `none`: git refuses uncommitted work and a lock.
 * `uncommitted` (`--force`): only a lock still refuses. `locked` (`--force --force`):
 * neither does.
 */
export type RemovalForce = 'none' | 'uncommitted' | 'locked';

/** The `git worktree` and `git branch` commands that read every worktree's admin entry. */
export type WorktreeCommand =
  /** The porcelain listing, each field ended by NUL. */
  | { run: 'list' }
  /** `checkout` is an existing branch or a commit: an add that made its branch could not be repeated. */
  | { run: 'add'; path: string; checkout: string; detach?: boolean; lockReason?: string }
  | { run: 'lock'; path: string; reason: string }
  | { run: 'unlock'; path: string }
  /**
   * `force` as a function is asked right before every attempt, so a caller that reads the
   * checkout to decide never discards work written during the wait. It throws to refuse.
   */
  | { run: 'remove'; path: string; force: RemovalForce | (() => Promise<RemovalForce>) }
  | { run: 'force-delete-branch'; branch: string }
  | { run: 'list-merged-branches'; into: string };

/** A checkout, or a repository's common Git directory. */
type HostRepo = string | { gitDir: string };

/** A repository whose git runs somewhere else, such as in a container, through `git`. */
export interface RepoWithRunner {
  path: string;
  git: (args: string[], timeout: number) => Promise<{ stdout: string }>;
}

/**
 * Run a `git worktree` or `git branch` command that reads worktree admin entries and return
 * its stdout. The engine runs these only here (`scripts/check-git-exec.ts` refuses one
 * elsewhere).
 *
 * `git worktree add` writes its admin entry one file at a time, and each of these commands
 * reads every worktree's entry and fails on one that another start has half written. This
 * waits that out for at most `SHORT_LOCK_WAIT_MS`; a failure that lasts keeps git's message.
 *
 * Git dies with exit 128 on such an entry, before it changes anything, so only exit 128 is
 * repeated. Other refusals exit 128 too (a locked worktree, uncommitted work): repeating one
 * changes nothing and only reports it later. Why a repeat is safe, by command:
 * - `list`, `list-merged-branches`: they only read.
 * - `lock`, `unlock`: a refusal leaves the lock as it was. `already locked` stays a failure,
 *   because the lock may be an operator's or an unfinished setup's.
 * - `remove`: a removal that got partway exits 255, so it runs once and keeps its own error
 *   instead of the `is not a working tree` a repeat would report.
 * - `force-delete-branch`: 128 comes before the ref is touched; a missing or checked-out
 *   branch exits 1.
 * - `add`: a post-checkout hook can exit 128 as well, after the checkout exists. It is
 *   repeated only while nothing is at its path, which this host must be able to see.
 *
 * `git fetch` reads the entries too, and neither this function nor the check covers it. On a
 * half-written entry it exits 1, or 128 when it writes a local branch. A fetch is repeated
 * only where it goes through `fetchWithRetry`, and not every engine fetch does.
 *
 * `worktree prune`, `branch --no-track`, `branch --set-upstream-to`, `checkout -b` and
 * `checkout --detach` succeed whatever another entry holds.
 */
export async function runWorktreeCommand(repo: HostRepo, command: WorktreeCommand): Promise<string>;
export async function runWorktreeCommand(
  repo: HostRepo | RepoWithRunner,
  command: Exclude<WorktreeCommand, { run: 'add' }>
): Promise<string>;
export async function runWorktreeCommand(
  repo: HostRepo | RepoWithRunner,
  command: WorktreeCommand
): Promise<string> {
  const { path, git } = runnerFor(repo);
  // The first decision is made outside the wait: reading a large checkout could use up the
  // whole budget and leave no repeat.
  let force = command.run === 'remove' ? await decideForce(command.force) : 'none';
  let attempt = 0;
  const { stdout } = await waitOutGitLocks(
    async () => {
      if (command.run === 'remove' && ++attempt > 1) force = await decideForce(command.force);
      return git(argsFor(command, force), timeoutFor(command));
    },
    { event: `worktree_${command.run.replaceAll('-', '_')}`, path },
    SHORT_LOCK_WAIT_MS,
    async error =>
      diedUnclassified(error) && (command.run !== 'add' || (await nothingAt(command.path)))
  );
  return stdout;
}

function runnerFor(repo: HostRepo | RepoWithRunner): RepoWithRunner {
  if (typeof repo === 'object' && 'git' in repo) return repo;
  const [path, ...location] =
    typeof repo === 'string' ? [repo, '-C', repo] : [repo.gitDir, '--git-dir', repo.gitDir];
  return {
    path,
    git: (args, timeout) => execFileAsync('git', [...location, ...args], { timeout }),
  };
}

async function decideForce(
  force: RemovalForce | (() => Promise<RemovalForce>)
): Promise<RemovalForce> {
  return typeof force === 'function' ? force() : force;
}

const FORCE_FLAGS: Record<RemovalForce, readonly string[]> = {
  none: [],
  uncommitted: ['--force'],
  // Git asks for a second `--force` before it removes a locked worktree.
  locked: ['--force', '--force'],
};

function argsFor(command: WorktreeCommand, force: RemovalForce): string[] {
  switch (command.run) {
    case 'list':
      return ['worktree', 'list', '--porcelain', '-z'];
    case 'add':
      return [
        'worktree',
        'add',
        ...(command.lockReason === undefined ? [] : ['--lock', '--reason', command.lockReason]),
        ...(command.detach ? ['--detach'] : []),
        command.path,
        command.checkout,
      ];
    case 'lock':
      return ['worktree', 'lock', '--reason', command.reason, command.path];
    case 'unlock':
      return ['worktree', 'unlock', command.path];
    case 'remove':
      return ['worktree', 'remove', ...FORCE_FLAGS[force], command.path];
    case 'force-delete-branch':
      return ['branch', '-D', command.branch];
    case 'list-merged-branches':
      return ['branch', '--merged', command.into];
  }
}

function timeoutFor(command: WorktreeCommand): number {
  switch (command.run) {
    case 'list':
      return 10_000;
    case 'lock':
    case 'unlock':
      return 15_000;
    case 'list-merged-branches':
      return GIT_TIMEOUT_MS;
    case 'add':
    case 'remove':
    case 'force-delete-branch':
      return GIT_TREE_TIMEOUT_MS;
  }
}

/**
 * Whether git died (exit 128) for a reason nobody has classified: a missing repository is an
 * answer, not a wait. A runner's failure may be a plain error; `docker exec` passes git's
 * exit code through and uses others for its own failures.
 */
function diedUnclassified(error: unknown): boolean {
  if (error instanceof GitFailure && error.kind !== 'unclassified') return false;
  return error instanceof Error && 'code' in error && error.code === 128;
}

/** A path that cannot be read counts as taken, and so does a dangling link. */
async function nothingAt(path: string): Promise<boolean> {
  return lstat(path).then(() => false, isMissingPathError);
}
