import {
  isGeneratedTaskBranch,
  type CheckoutHolder,
  type FailedRunRelease,
  type IsolationEnvironmentRow,
} from '@archon/isolation';
import {
  chooseRemote,
  countCommitsNotReachedBy,
  execFileAsync,
  fetchWithRetry,
  localBranchExists,
  readRemovalWork,
  readUncommittedWork,
  removalWorkReason,
  toBranchName,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { RemoteChoice, RepoPath } from '@archon/git';
import { isConversationCheckout, readCheckoutHolders } from '../../db/isolation-env-users';
import { loadRepoConfig } from '../../config/config-loader';
import { retainsWorkspace } from '../../platforms/registry';
import type { FailedRunReleaseReason, ReleasedFailedRun } from './reports';

/**
 * What a cleanup sweep has established about an environment's outcome. A failed
 * run's lock lasts only until one of the first three holds. `stale` and `on-remote`
 * prove nothing about the branch, so their removal also needs every local tip on a ref
 * the remote advertises now, read through `remoteTips` (countUnpushedCommits).
 * `on-remote` settles nothing about a run: every owner, a failed one included, locks.
 */
export type CleanupSettlement =
  | { kind: 'merged' }
  | { kind: 'pr-closed' }
  | { kind: 'stale'; staleDays: number; remoteTips: RemoteTipsReader }
  | { kind: 'on-remote'; remoteTips: RemoteTipsReader };

/**
 * `free` and `released` carry the settlement's release of a failed run, which the removal
 * claim (withCheckoutRemoval) must apply when it reads the holders again.
 */
export type CleanupRunLock =
  | { kind: 'free'; release: FailedRunRelease | undefined }
  | { kind: 'locked'; blocker: CheckoutHolder }
  | ({ kind: 'released'; release: FailedRunRelease } & ReleasedFailedRun)
  | { kind: 'unpushed'; runId: string | null; commits: number; display: string };

const RELEASE_REASONS: Record<
  Exclude<CleanupSettlement['kind'], 'on-remote'>,
  FailedRunReleaseReason
> = {
  merged: 'merged',
  'pr-closed': 'PR closed',
  stale: 'stale',
};

/**
 * The run lock a cleanup sweep must respect, read before its removal claim to report
 * early: the checkout's holders (readCheckoutHolders), with the sweep's settlement of a
 * failed run applied. Running, pending, and paused runs always hold. A failed run holds
 * until the settlement releases it (#4090): Git integration, a merged or explicitly
 * included closed PR, or inactivity past the stale window. The run row is left as it is.
 * A start handed the checkout, or asks or waits that will hand it on, hold whatever the
 * settlement: no outcome of the run that handed it releases the stage it started.
 * This read only reports early; the removal claim (withCheckoutRemoval) reads holders
 * again, and from the claim on every start onto the checkout refuses
 * (claimCheckoutReleased), so a run that slips past this read is seen or refused.
 *
 * Removal force-deletes a branch Archon created, so neither age nor `on-remote`
 * removes an environment whose worktree HEAD or branch holds a commit on no remote
 * ref, whether or not a run owns it: that work stays until an operator removes it
 * explicitly. Merged or closed-PR settlement already proved coverage of both local tips.
 */
export async function getCleanupRunLock(
  env: { id: string; working_path: string; branch_name: string | null },
  repoPath: RepoPath,
  settlement: CleanupSettlement
): Promise<CleanupRunLock> {
  const release = failedRunRelease(settlement);
  const { holder, releasedRun } = await readCheckoutHolders(env.id, { release });
  if (holder) return { kind: 'locked', blocker: holder };
  const commits =
    'remoteTips' in settlement
      ? await countUnpushedCommits(env, repoPath, (await settlement.remoteTips(repoPath)).commits)
      : 0;
  if (commits > 0) return toUnpushedLock(env, releasedRun?.id ?? null, commits);
  // `on-remote` releases nothing, so a run it found already holds above.
  return releasedRun && release && settlement.kind !== 'on-remote'
    ? {
        kind: 'released',
        release,
        runId: releasedRun.id,
        reason: RELEASE_REASONS[settlement.kind],
      }
    : { kind: 'free', release };
}

/** What a settlement releases of a failed run's hold: nothing for `on-remote`. */
function failedRunRelease(settlement: CleanupSettlement): FailedRunRelease | undefined {
  switch (settlement.kind) {
    case 'stale':
      return { kind: 'stale', staleDays: settlement.staleDays };
    case 'on-remote':
      return undefined;
    case 'merged':
    case 'pr-closed':
      return { kind: 'settled' };
  }
}

export function toUnpushedLock(
  env: { branch_name: string | null },
  runId: string | null,
  commits: number
): Extract<CleanupRunLock, { kind: 'unpushed' }> {
  const count = `${String(commits)} unpushed commit(s)`;
  return {
    kind: 'unpushed',
    runId,
    commits,
    display: runId
      ? `failed run ${runId.slice(0, 8)} has ${count}`
      : `${count}; remove it explicitly with archon isolation complete --branch ${env.branch_name ?? '<branch>'} --force`,
  };
}

/** The environment's local tips (worktree HEAD, branch ref) and the checkout to read them in. */
async function readLocalTips(
  env: { working_path: string; branch_name: string | null },
  repoPath: RepoPath
): Promise<{ path: RepoPath | ReturnType<typeof toWorktreePath>; revs: string[] }> {
  const branchRevs =
    env.branch_name && (await localBranchExists(repoPath, toBranchName(env.branch_name)))
      ? [`refs/heads/${env.branch_name}`]
      : [];
  const worktreePath = toWorktreePath(env.working_path);
  return (await worktreeExists(worktreePath))
    ? { path: worktreePath, revs: ['HEAD', ...branchRevs] }
    : { path: repoPath, revs: branchRevs };
}

/**
 * Commits on the environment's local tips (worktree HEAD, branch ref) that no ref in
 * `liveTips` (listRemoteTips) reaches. Remote-tracking refs are not read: one survives
 * the remote branch it records until a prune, so it cannot prove a commit is still on
 * the remote. With no tips (no remote) every commit counts, so the work is kept.
 */
export async function countUnpushedCommits(
  env: { working_path: string; branch_name: string | null },
  repoPath: RepoPath,
  liveTips: readonly string[]
): Promise<number> {
  const { path, revs } = await readLocalTips(env, repoPath);
  return countCommitsNotReachedBy(path, revs, liveTips);
}

/** What a repository's remote advertises now. */
export interface RemoteTips {
  /** The commits its refs point at (listRemoteTips). */
  commits: string[];
  /** The names of its branches, which say what a tracking ref cannot: that the branch exists. */
  branches: ReadonlySet<string>;
}
export type RemoteTipsReader = (repo: RepoPath) => Promise<RemoteTips>;

/**
 * The commits every ref the repository's remote advertises points at: branches, tags,
 * and refs a forge keeps for a pull request's head (`refs/pull/*`,
 * `refs/merge-requests/*`), which hold a commit on the remote as surely as a branch
 * does. Network: never call in a claim.
 */
export async function listRemoteTips(repo: RepoPath): Promise<string[]> {
  const choice = await readCleanupRemote(repo);
  return choice.kind === 'remote' ? (await listAdvertisedTips(repo, choice.name)).commits : [];
}

/**
 * A reader for one sweep: the first read of a repository fetches its remote (`git fetch`,
 * the same fetch a run start does), then lists the advertised tips; later reads reuse
 * them. The fetch keeps what the sweep judges against current: the merge judgment's
 * remote-tracking base, and the objects of the advertised branch tips, without which a
 * published commit would read as unpushed. A sweep reads it before it judges a
 * repository's environments, so a failed fetch or listing keeps them all and reports why.
 * A failure that outlasts the fetch's own repeats is not retried within the sweep.
 */
export function sweepRemoteTips(): RemoteTipsReader {
  const read = new Map<RepoPath, Promise<RemoteTips>>();
  return repo => {
    let tips = read.get(repo);
    if (!tips) {
      tips = fetchAndListTips(repo);
      read.set(repo, tips);
    }
    return tips;
  };
}

async function fetchAndListTips(repo: RepoPath): Promise<RemoteTips> {
  const choice = await readCleanupRemote(repo);
  if (choice.kind !== 'remote') return { commits: [], branches: new Set() };
  const remote = choice.name;
  // `--no-prune` overrides a configured fetch.prune or remote.<name>.prune: cleanup never deletes refs.
  await fetchWithRetry(repo, ['--quiet', '--no-prune', '--', remote]);
  return listAdvertisedTips(repo, remote);
}

/**
 * The remote cleanup reads tips from and reports a kept branch against, and the one
 * completion checks a branch against (`readCompletionBlockers`): `worktree.remote`, else
 * `chooseRemote`. A repository with no remote, or several and none chosen, has no tips to
 * read: its unpushed commits stay counted, so a sweep retains the worktree for them.
 */
export async function readCleanupRemote(repo: RepoPath): Promise<RemoteChoice> {
  const configured = (await loadRepoConfig(repo)).worktree?.remote;
  return configured ? { kind: 'remote', name: configured } : chooseRemote(repo);
}

async function listAdvertisedTips(repo: RepoPath, remote: string): Promise<RemoteTips> {
  const live = ['-C', repo, 'ls-remote', '--quiet', '--', remote];
  const { stdout } = await execFileAsync('git', live, { timeout: 10000 });
  const tips = { commits: [] as string[], branches: new Set<string>() };
  for (const line of stdout.split('\n').filter(Boolean)) {
    const [commit = '', ref = ''] = line.split('\t');
    tips.commits.push(commit);
    if (ref.startsWith('refs/heads/')) tips.branches.add(ref.slice('refs/heads/'.length));
  }
  return tips;
}

/** Why an environment cannot be removed. */
export type RemovalBlocker =
  | { reason: 'uncommitted_changes'; display: string }
  | CheckoutHolder
  | { reason: 'unpushed_commits'; display: string; runId: string | null };

export type RemovalCheck =
  | { blocker: RemovalBlocker }
  | {
      blocker: null;
      released: ReleasedFailedRun | null;
      /** The settlement's release of a failed run; the removal claim applies it too. */
      release: FailedRunRelease | undefined;
      /** Untouched `copyFiles` copies did not count as work; the removal may take them. */
      removeUntouchedCopies: boolean;
    };

/**
 * Whether a sweep may remove the environment. Checks uncommitted changes first
 * (avoids a DB query when changes are present), then the run lock. Historical
 * conversation references are data, not locks.
 */
export async function checkRemoval(
  env: { id: string; working_path: string; branch_name: string },
  repoPath: RepoPath,
  settlement: CleanupSettlement
): Promise<RemovalCheck> {
  const workingPath = toWorktreePath(env.working_path);
  // A merged or closed verdict has ruled out an open PR, so only it may let untouched
  // copyFiles copies go; every other settlement keeps the strict read.
  const removeUntouchedCopies = settlement.kind === 'merged' || settlement.kind === 'pr-closed';
  const work = !(await worktreeExists(workingPath))
    ? 'none'
    : removeUntouchedCopies
      ? await readUncommittedWork(workingPath)
      : await readRemovalWork(workingPath);
  if (work === 'status' || work === 'flagged_file') {
    return { blocker: { reason: 'uncommitted_changes', display: removalWorkReason(work) } };
  }
  const lock = await getCleanupRunLock(env, repoPath, settlement);
  switch (lock.kind) {
    case 'free':
      return { blocker: null, released: null, release: lock.release, removeUntouchedCopies };
    case 'released':
      return {
        blocker: null,
        released: { runId: lock.runId, reason: lock.reason },
        release: lock.release,
        removeUntouchedCopies,
      };
    case 'locked':
      return { blocker: lock.blocker };
    case 'unpushed':
      return {
        blocker: {
          reason: 'unpushed_commits',
          display: lock.display,
          runId: lock.runId,
        },
      };
  }
}

/**
 * A sweep's second chance at what completion release judges (see
 * assessCompletedRunWorktree), for a run's own worktree that no merge or PR evidence
 * covers: it may go once nothing uses it, it holds no uncommitted work, and every local
 * tip is on a ref of the remote. That covers a run whose completion could not prove it
 * (a failed lookup, a commit published later). Null when the worktree is not a run's own
 * (on its generated branch, from a platform that does not keep workspaces, kept by no
 * conversation), which leaves the sweep's own judgment.
 */
export async function checkOnRemoteRemoval(
  env: IsolationEnvironmentRow,
  repoPath: RepoPath,
  remoteTips: RemoteTipsReader
): Promise<RemovalCheck | null> {
  if (!isGeneratedTaskBranch(env) || retainsWorkspace(env.created_by_platform)) return null;
  if (await isConversationCheckout(env.id)) return null;
  return checkRemoval(env, repoPath, { kind: 'on-remote', remoteTips });
}
