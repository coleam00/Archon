import { isGeneratedTaskBranch, type IsolationEnvironmentRow } from '@archon/isolation';
import {
  countCommitsNotReachedBy,
  execFileAsync,
  getDefaultRemote,
  hasUncommittedChangesStrict,
  localBranchExists,
  toBranchName,
  toWorktreePath,
  worktreeExists,
} from '@archon/git';
import type { RepoPath } from '@archon/git';
import * as isolationEnvDb from '../../db/isolation-environments';
import {
  getEnvUse,
  type FailedRunRelease,
  type WaitingHandoff,
} from '../../db/isolation-env-users';
import { loadRepoConfig } from '../../config/config-loader';
import { retainsWorkspace } from '../../platforms/registry';

export interface LiveRunBlocker {
  reason: 'live_run';
  display: string;
  runId: string;
  runStatus: string;
}

/**
 * A start handed the environment's checkout that has not been admitted yet, or open asks
 * or waits that will hand it to one. Never settleable.
 */
export type HandoffBlocker = { reason: 'pending_handoff'; display: string } & WaitingHandoff;

/** Something that will still use the environment's checkout. */
export type UseBlocker = LiveRunBlocker | HandoffBlocker;

/**
 * The use lock removers report, with the refusal text chat, the CLI, and the sweeps
 * share: a workflow run that can still claim the environment — running, pending,
 * paused, or failed-but-resumable — or else a start handed its checkout that still
 * waits. Both come from one read (getEnvUse), so ownership moving between them cannot
 * fall between two reads. Historical conversation references are data, not locks.
 * A lookup failure throws; callers must refuse removal rather than read it as "no use".
 */
export async function getUseBlocker(envId: string): Promise<UseBlocker | null> {
  const { owner, handoff } = await getEnvUse(envId);
  if (owner) return toLiveRunBlocker(owner);
  return handoff ? toHandoffBlocker(handoff) : null;
}

/**
 * A running, pending or paused run on the environment, or a start that waits for its
 * checkout: what a removal re-reads once its claim is set (see removeEnvironment). A
 * failed run is left out, because the caller's own check already decided whether its
 * lock holds. Resuming it is refused while the claim is set: `resumeWorkflowRun` locks the
 * checkout's records and reads `claimCheckoutReleased`, the predicate that also refuses a
 * pending run's claim.
 */
export async function getActiveUseBlocker(envId: string): Promise<UseBlocker | null> {
  const { releasedOwner, handoff } = await getEnvUse(envId, { kind: 'settled' });
  if (releasedOwner) return toLiveRunBlocker(releasedOwner);
  return handoff ? toHandoffBlocker(handoff) : null;
}

/** The identifiers a log line records for a use lock. */
export function useBlockerLogFields(blocker: UseBlocker): Record<string, string> {
  if (blocker.reason === 'live_run') return { runId: blocker.runId, runStatus: blocker.runStatus };
  const { reason: _reason, display: _display, ...handoff } = blocker;
  return handoff;
}

function toHandoffBlocker(handoff: WaitingHandoff): HandoffBlocker {
  return { reason: 'pending_handoff', display: handoffDisplay(handoff), ...handoff };
}

function handoffDisplay(handoff: WaitingHandoff): string {
  const from = `run ${handoff.fromRunId.slice(0, 8)}`;
  switch (handoff.waitingFor) {
    case 'capacity':
      return `start request ${handoff.requestId} handed this checkout by ${from} is queued (archon trigger withdraw ${handoff.requestId} releases it)`;
    case 'preparation':
      return `a start handed this checkout by ${from} is being prepared (receipt ${handoff.receiptId}, binding ${handoff.bindingId})`;
    case 'asks':
      return `${from} left open asks that will hand over this checkout (answer or withdraw them; archon workflow runs --item ${handoff.itemKey} lists them)`;
    case 'waits':
      return `${from} left open waits that will hand over this checkout (archon workflow runs --item ${handoff.itemKey} lists them)`;
  }
}

function toLiveRunBlocker(run: { id: string; status: string }): LiveRunBlocker {
  return {
    reason: 'live_run',
    display: `run ${run.id.slice(0, 8)} is ${run.status}`,
    runId: run.id,
    runStatus: run.status,
  };
}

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

export type FailedRunReleaseReason = 'merged' | 'PR closed' | 'stale';

export interface ReleasedFailedRun {
  runId: string;
  reason: FailedRunReleaseReason;
}

export type CleanupRunLock =
  | { kind: 'free' }
  | { kind: 'locked'; blocker: UseBlocker }
  | ({ kind: 'released' } & ReleasedFailedRun)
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
 * The run lock a cleanup sweep must respect. Running, pending, and paused runs
 * always lock. A failed run locks until the sweep's settlement releases it (#4090):
 * Git integration, a merged or explicitly included closed PR, or inactivity past
 * the stale window. The run row is left as it is.
 *
 * Removal force-deletes a branch Archon created, so neither age nor `on-remote`
 * removes an environment whose worktree HEAD or branch holds a commit on no remote
 * ref, whether or not a run owns it: that work stays until an operator removes it
 * explicitly. Merged or closed-PR settlement already proved coverage of both local tips.
 *
 * A start handed the checkout that still waits, or asks or waits that will hand it on,
 * lock whatever the settlement: no outcome of the run that handed it releases the stage
 * it started. Runs, the settled runs and waiting starts come from one read, for the
 * reason getUseBlocker gives.
 */
export async function getCleanupRunLock(
  env: { id: string; working_path: string; branch_name: string | null },
  repoPath: RepoPath,
  settlement: CleanupSettlement
): Promise<CleanupRunLock> {
  const release = failedRunRelease(settlement);
  const { owner, releasedOwner, handoff } = await getEnvUse(env.id, release);
  // A non-settleable owner locks; a settleable one locks unless a release applies to
  // every owner (releasedOwner is what is left once it applies).
  const lock =
    owner && release && isolationEnvDb.isSettleableRunStatus(owner.status) ? releasedOwner : owner;
  if (lock) return { kind: 'locked', blocker: toLiveRunBlocker(lock) };
  if (handoff) return { kind: 'locked', blocker: toHandoffBlocker(handoff) };
  const commits =
    'remoteTips' in settlement
      ? await countUnpushedCommits(env, repoPath, await settlement.remoteTips(repoPath))
      : 0;
  if (commits > 0) return toUnpushedLock(env, owner?.id ?? null, commits);
  // Without a release every owner locked above, so an `on-remote` settlement has none here.
  return owner && settlement.kind !== 'on-remote'
    ? { kind: 'released', runId: owner.id, reason: RELEASE_REASONS[settlement.kind] }
    : { kind: 'free' };
}

/** What a settlement releases of a failed owner's lock: nothing for `on-remote`. */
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
      : `${count}; remove it explicitly with archon complete ${env.branch_name ?? '<branch>'} --force`,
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

/** Reads the commits every ref of a repository's remote points at. */
export type RemoteTipsReader = (repo: RepoPath) => Promise<string[]>;

/**
 * The commits every ref the repository's remote advertises points at: branches, tags,
 * and refs a forge keeps for a pull request's head (`refs/pull/*`,
 * `refs/merge-requests/*`), which hold a commit on the remote as surely as a branch
 * does. Network: never call in a claim.
 */
export async function listRemoteTips(repo: RepoPath): Promise<string[]> {
  const remote = await readTipsRemote(repo);
  return remote ? listAdvertisedTips(repo, remote) : [];
}

/**
 * A reader for one sweep: the first read of a repository fetches its remote (`git fetch`,
 * the same fetch a run start does), then lists the advertised tips; later reads reuse
 * them. The fetch keeps what the sweep judges against current: the merge judgment's
 * remote-tracking base, and the objects of the advertised branch tips, without which a
 * published commit would read as unpushed. A sweep reads it before it judges a
 * repository's environments, so a failed fetch or listing keeps them all and reports why.
 * A failure is not retried within the sweep.
 */
export function sweepRemoteTips(): RemoteTipsReader {
  const read = new Map<RepoPath, Promise<string[]>>();
  return repo => {
    let tips = read.get(repo);
    if (!tips) {
      tips = fetchAndListTips(repo);
      read.set(repo, tips);
    }
    return tips;
  };
}

async function fetchAndListTips(repo: RepoPath): Promise<string[]> {
  const remote = await readTipsRemote(repo);
  if (!remote) return [];
  // `--no-prune` overrides a configured fetch.prune or remote.<name>.prune: cleanup never deletes refs.
  await execFileAsync('git', ['-C', repo, 'fetch', '--quiet', '--no-prune', '--', remote], {
    timeout: 5 * 60 * 1000,
  });
  return listAdvertisedTips(repo, remote);
}

/**
 * `worktree.remote`, else `origin` or the only remote. A repository with no remote, or
 * several and none chosen, has no tips to read: its unpushed commits stay counted, so
 * the worktree is retained for them.
 */
async function readTipsRemote(repo: RepoPath): Promise<string | null> {
  return (await loadRepoConfig(repo)).worktree?.remote?.trim() || (await getDefaultRemote(repo));
}

async function listAdvertisedTips(repo: RepoPath, remote: string): Promise<string[]> {
  const live = ['-C', repo, 'ls-remote', '--quiet', '--', remote];
  return (await execFileAsync('git', live, { timeout: 10000 })).stdout
    .split('\n')
    .map(line => line.split('\t')[0])
    .filter(Boolean);
}

/** Why an environment cannot be removed. */
export type RemovalBlocker =
  | { reason: 'uncommitted_changes'; display: string }
  | UseBlocker
  | { reason: 'unpushed_commits'; display: string; runId: string | null };

export type RemovalCheck =
  | { blocker: RemovalBlocker }
  | { blocker: null; released: ReleasedFailedRun | null };

/**
 * Whether a sweep may remove the environment. Checks uncommitted changes first
 * (avoids a DB query when changes are present), then the run lock. Historical
 * conversation references are data, not locks; see getLiveRunOwningEnv.
 */
export async function checkRemoval(
  env: { id: string; working_path: string; branch_name: string },
  repoPath: RepoPath,
  settlement: CleanupSettlement
): Promise<RemovalCheck> {
  const workingPath = toWorktreePath(env.working_path);
  if ((await worktreeExists(workingPath)) && (await hasUncommittedChangesStrict(workingPath))) {
    return { blocker: { reason: 'uncommitted_changes', display: 'has uncommitted changes' } };
  }
  const lock = await getCleanupRunLock(env, repoPath, settlement);
  switch (lock.kind) {
    case 'free':
      return { blocker: null, released: null };
    case 'released':
      return { blocker: null, released: { runId: lock.runId, reason: lock.reason } };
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
 * (on its generated branch, from a platform that does not keep workspaces), which leaves
 * the sweep's own judgment.
 */
export async function checkOnRemoteRemoval(
  env: IsolationEnvironmentRow,
  repoPath: RepoPath,
  remoteTips: RemoteTipsReader
): Promise<RemovalCheck | null> {
  if (!isGeneratedTaskBranch(env) || retainsWorkspace(env.created_by_platform)) return null;
  return checkRemoval(env, repoPath, { kind: 'on-remote', remoteTips });
}
