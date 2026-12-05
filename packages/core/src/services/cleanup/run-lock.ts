import {
  isGeneratedTaskBranch,
  readUncommittedWork,
  type IsolationEnvironmentRow,
} from '@archon/isolation';
import {
  countCommitsMissingFromRemotes,
  execFileAsync,
  getDefaultRemote,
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
 * run's lock lasts only until one of the first three holds. `on-remote` settles nothing
 * about a run: the environment's branch is unmerged, and the sweep may remove it only
 * because every local tip is on a ref the remote advertises now (`liveTips`, see
 * listRemoteTips), so every owner, a failed one included, still locks.
 */
export type CleanupSettlement =
  | { kind: 'merged' }
  | { kind: 'pr-closed' }
  | { kind: 'stale'; staleDays: number }
  | { kind: 'on-remote'; liveTips: readonly string[] };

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
 * Removal force-deletes a branch Archon created, so age alone never removes an
 * environment whose worktree HEAD or branch holds a commit on no remote, whether
 * or not a run owns it: that work stays until an operator removes it explicitly.
 * Merged or closed-PR settlement already proved coverage of both local tips.
 *
 * The same holds for an `on-remote` settlement, which counts against the remote's
 * advertised refs alone (countOffRemote).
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
  const release: FailedRunRelease | undefined =
    settlement.kind === 'stale'
      ? settlement
      : settlement.kind === 'on-remote'
        ? undefined
        : { kind: 'settled' };
  const { owner, releasedOwner, handoff } = await getEnvUse(env.id, release);
  if (owner) {
    // A non-settleable owner locks; a settleable one locks unless a release applies
    // to every owner (releasedOwner is what is left once it applies).
    const lock =
      release && isolationEnvDb.isSettleableRunStatus(owner.status) ? releasedOwner : owner;
    if (lock) return { kind: 'locked', blocker: toLiveRunBlocker(lock) };
  }
  if (handoff) return { kind: 'locked', blocker: toHandoffBlocker(handoff) };
  if (settlement.kind === 'stale' || settlement.kind === 'on-remote') {
    const commits =
      settlement.kind === 'on-remote'
        ? await countOffRemote(env, repoPath, settlement.liveTips)
        : await countUnpushedCommits(env, repoPath);
    if (commits > 0) return toUnpushedLock(env, owner?.id ?? null, commits);
  }
  // Without a release every owner locked above, so an `on-remote` settlement has none here.
  return owner && settlement.kind !== 'on-remote'
    ? { kind: 'released', runId: owner.id, reason: RELEASE_REASONS[settlement.kind] }
    : { kind: 'free' };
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

/** Commits on `revs` that none of `not` reaches; a `not` tip this clone lacks covers nothing. */
async function countCommitsNotIn(
  path: string,
  revs: readonly string[],
  not: readonly string[]
): Promise<number> {
  if (revs.length === 0) return 0;
  const { stdout } = await execFileAsync(
    'git',
    ['-C', path, 'rev-list', '--count', '--ignore-missing', '--stdin'],
    { timeout: 10000, input: [...revs, '--not', ...not].join('\n') }
  );
  return parseInt(stdout.trim(), 10);
}

/** `liveTips` cover pushes no tracking ref records; a tip this clone lacks covers nothing. */
export async function countUnpushedCommits(
  env: { working_path: string; branch_name: string | null },
  repoPath: RepoPath,
  liveTips: readonly string[] = []
): Promise<number> {
  const { path, revs } = await readLocalTips(env, repoPath);
  const tracked = await countCommitsMissingFromRemotes(path, revs);
  if (tracked === 0 || liveTips.length === 0) return tracked;
  return countCommitsNotIn(path, revs, ['--remotes', ...liveTips]);
}

/** Reads the commits every ref of a repository's remote points at. */
export type RemoteTipsReader = (repo: RepoPath) => Promise<string[]>;

/**
 * The commits every ref the repository's remote advertises points at: branches, tags,
 * and refs a forge keeps for a pull request's head (`refs/pull/*`,
 * `refs/merge-requests/*`), which hold a commit on the remote as surely as a branch
 * does. Network: never call in a claim.
 */
async function listRemoteTips(repo: RepoPath): Promise<string[]> {
  // A repository with no remote, or several and none chosen, has no tips to read: its
  // unpushed commits stay counted, so the worktree is retained for them.
  const remote =
    (await loadRepoConfig(repo)).worktree?.remote?.trim() || (await getDefaultRemote(repo));
  if (!remote) return [];
  const live = ['-C', repo, 'ls-remote', '--quiet', '--', remote];
  return (await execFileAsync('git', live, { timeout: 10000 })).stdout
    .split('\n')
    .map(line => line.split('\t')[0])
    .filter(Boolean);
}

/** A reader that lists each repository's remote tips once, for one sweep. A failed read is not retried in it. */
export function sweepRemoteTips(): RemoteTipsReader {
  const read = new Map<RepoPath, Promise<string[]>>();
  return repo => {
    let tips = read.get(repo);
    if (!tips) {
      tips = listRemoteTips(repo);
      read.set(repo, tips);
    }
    return tips;
  };
}

/** The remote's tips, read only when tracking refs miss commits (see listRemoteTips). */
export async function readLiveRemoteTips(
  env: { working_path: string; branch_name: string | null },
  repo: RepoPath
): Promise<string[]> {
  if ((await countUnpushedCommits(env, repo)) === 0) return [];
  return listRemoteTips(repo);
}

/**
 * Whether the environment's worktree holds uncommitted work. An absent worktree holds
 * none; an untracked copy of the canonical checkout's file is not work (see
 * readUncommittedWork).
 */
export async function hasUncommittedWork(
  env: { working_path: string },
  repoPath: RepoPath
): Promise<boolean> {
  const path = toWorktreePath(env.working_path);
  return (await worktreeExists(path)) && (await readUncommittedWork(path, repoPath)).work;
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
  if (await hasUncommittedWork(env, repoPath)) {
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
  listTips: RemoteTipsReader
): Promise<RemovalCheck | null> {
  if (!isGeneratedTaskBranch(env) || retainsWorkspace(env.created_by_platform)) return null;
  return checkRemoval(env, repoPath, { kind: 'on-remote', liveTips: await listTips(repoPath) });
}

/**
 * Commits on the environment's local tips that no ref the remote advertises now reaches.
 * Tracking refs are not read: one survives the remote branch it records until a prune,
 * so it cannot prove the commit is still on the remote. With no tips (no remote, or none
 * readable) every commit counts, and the worktree is kept.
 */
async function countOffRemote(
  env: { working_path: string; branch_name: string | null },
  repoPath: RepoPath,
  liveTips: readonly string[]
): Promise<number> {
  const { path, revs } = await readLocalTips(env, repoPath);
  return countCommitsNotIn(path, revs, liveTips);
}
