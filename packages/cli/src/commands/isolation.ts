/**
 * `archon complete`: finish a branch's lifecycle by removing its worktree and local branch.
 * Listing and cleaning up worktrees are operator operations (`isolation-operations` in core).
 */
import type { IsolationEnvironmentRow } from '@archon/isolation/types';
import { getCodebase } from '@archon/core/db/codebases';
import * as isolationDb from '@archon/core/db/isolation-environments';
import { loadRepoConfig } from '@archon/core';
import { createLogger } from '@archon/paths';
import {
  toRepoPath,
  toBranchName,
  execFileAsync,
  hasUncommittedChangesStrict,
  worktreeExists,
  toWorktreePath,
  getDefaultBranch,
  getUniqueCommitCount,
  isPatchEquivalent,
} from '@archon/git';
import { readCheckoutHolders } from '@archon/core/db/isolation-env-users';
import {
  removeEnvironment,
  type RemoveEnvironmentResult,
} from '@archon/core/services/cleanup/remove-environment';
import { readBranchPrEvidence, readLocalTips } from '@archon/core/services/cleanup/merge-verdict';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.isolation');
  return cachedLog;
}

type CompletionEnvironment = IsolationEnvironmentRow & { codebase_default_cwd: string };
type CompletionOptions = Parameters<typeof isolationCompleteCommand>[1];
type CompletionOutcome = 'completed' | 'failed' | 'notFound';
type RepoConfig = Awaited<ReturnType<typeof loadRepoConfig>>;

async function checkCompletionWorktree(
  env: CompletionEnvironment,
  branch: string,
  blockers: string[]
): Promise<void> {
  try {
    const workingPath = toWorktreePath(env.working_path);
    if ((await worktreeExists(workingPath)) && (await hasUncommittedChangesStrict(workingPath))) {
      blockers.push('uncommitted changes in worktree');
    }
  } catch (error) {
    getLog().warn({ err: error as Error, branch }, 'isolation.complete_uncommitted_check_failed');
    blockers.push('could not verify uncommitted changes (worktree path may be missing)');
  }
}

async function checkCompletionLiveRun(
  env: CompletionEnvironment,
  branch: string,
  blockers: string[]
): Promise<void> {
  try {
    const { holder } = await readCheckoutHolders(env.id);
    if (holder) blockers.push(holder.display);
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_live_run_check_failed');
    blockers.push(`could not check for a run that owns this environment (${err.message})`);
  }
}

async function checkCompletionPullRequests(
  env: CompletionEnvironment,
  branch: string,
  remote: string,
  blockers: string[]
): Promise<void> {
  try {
    const repoPath = toRepoPath(env.codebase_default_cwd);
    const branchName = toBranchName(branch);
    const worktreePath = toWorktreePath(env.working_path);
    const evidence = await readBranchPrEvidence(
      { repoPath, branchName, remote, worktreePath },
      await readLocalTips(repoPath, branchName, worktreePath)
    );
    // NO_OPEN's hasUnknownCommit is not a blocker here: the unique-commit and unpushed
    // checks already refuse local-only work.
    if (evidence.state === 'OPEN') {
      blockers.push(`open PR on ${remote} for ${branch} or containing its commits`);
    } else if (evidence.state === 'UNAVAILABLE') {
      blockers.push(`could not check for open PRs on ${remote} — refusing to delete unverified`);
    }
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_pr_check_failed');
    blockers.push(
      `could not check for open PRs on ${remote} (${err.message}) — refusing to delete unverified`
    );
  }
}

async function checkMissingRemoteBranch(
  env: CompletionEnvironment,
  branch: string,
  remote: string,
  repoConfig: RepoConfig | undefined,
  blockers: string[]
): Promise<void> {
  try {
    const configuredBase = repoConfig?.worktree?.baseBranch;
    const baseBranch = configuredBase
      ? toBranchName(configuredBase)
      : await getDefaultBranch(toRepoPath(env.codebase_default_cwd), remote);
    const remoteBaseRef = `${remote}/${baseBranch}`;
    if (
      await isPatchEquivalent(
        toRepoPath(env.codebase_default_cwd),
        toBranchName(branch),
        remoteBaseRef,
        { throwOnExpectedError: true }
      )
    ) {
      console.log(
        `  Note: no ${remote}/${branch} on the remote; content is already on ` +
          `${remoteBaseRef} (squash-merged, or merged locally and never pushed).`
      );
    } else {
      blockers.push(
        `no ${remote}/${branch} on the remote (deleted or never pushed) ` +
          `and content not found on ${remoteBaseRef}`
      );
    }
  } catch (patchCheckError) {
    const patchCheckErr = patchCheckError as Error;
    getLog().warn(
      { err: patchCheckErr, branch },
      'isolation.complete_remote_deleted_branch_check_failed'
    );
    blockers.push(
      `could not verify whether ${branch}'s content is already on the base branch ` +
        `(${patchCheckErr.message})`
    );
  }
}

async function isCompletionRemoteRefMissing(
  env: CompletionEnvironment,
  branch: string,
  remote: string
): Promise<boolean> {
  try {
    await execFileAsync(
      'git',
      [
        '-C',
        env.codebase_default_cwd,
        'show-ref',
        '--verify',
        '--quiet',
        `refs/remotes/${remote}/${branch}`,
      ],
      { timeout: 15000 }
    );
    return false;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 1) return true;
    getLog().warn({ err: error, branch }, 'isolation.complete_remote_ref_check_failed');
    return false;
  }
}

async function checkCompletionUnpushedCommits(
  env: CompletionEnvironment,
  branch: string,
  remote: string,
  uniqueCommitCount: number | undefined,
  repoConfig: RepoConfig | undefined,
  blockers: string[]
): Promise<void> {
  try {
    // Missing revisions are handled below, so every failed log remains a refusal.
    const unpushedResult = await execFileAsync(
      'git',
      [
        '-C',
        env.codebase_default_cwd,
        'log',
        '--ignore-missing',
        `${remote}/${branch}..${branch}`,
        '--oneline',
      ],
      { timeout: 15000 }
    );
    const unpushedLines = unpushedResult.stdout.trim().split('\n').filter(Boolean);
    if (unpushedLines.length > 0) {
      blockers.push(`${unpushedLines.length} commit(s) not pushed to remote`);
    }
    if (uniqueCommitCount === undefined || uniqueCommitCount === 0) return;
    if (await isCompletionRemoteRefMissing(env, branch, remote)) {
      await checkMissingRemoteBranch(env, branch, remote, repoConfig, blockers);
      return;
    }
    blockers.push(`${String(uniqueCommitCount)} commit(s) unique to this branch`);
  } catch (error) {
    const err = error as Error;
    if (uniqueCommitCount !== undefined && uniqueCommitCount > 0) {
      blockers.push(`${String(uniqueCommitCount)} commit(s) unique to this branch`);
    }
    blockers.push(
      `could not verify unpushed commits (${err.message}) — refusing to delete unverified`
    );
    getLog().warn({ err, branch }, 'isolation.complete_unpushed_check_failed');
  }
}

async function checkCompletionCommits(
  env: CompletionEnvironment,
  branch: string,
  remote: string,
  repoConfig: RepoConfig | undefined,
  configError: Error | undefined,
  blockers: string[]
): Promise<void> {
  let uniqueCommitCount: number | undefined;
  try {
    if (configError) throw configError;
    uniqueCommitCount = await getUniqueCommitCount(
      toRepoPath(env.codebase_default_cwd),
      toBranchName(branch),
      remote
    );
  } catch (error) {
    // A config load failure is reported here, as a commit check it could not run.
    const err = error as Error;
    getLog().warn({ err, branch }, 'isolation.complete_unique_commit_check_failed');
    blockers.push(
      `could not determine unique commits (${err.message}) — refusing to delete unverified`
    );
  }

  await checkCompletionUnpushedCommits(
    env,
    branch,
    remote,
    uniqueCommitCount,
    repoConfig,
    blockers
  );
}

async function getCompletionBlockers(
  env: CompletionEnvironment,
  branch: string
): Promise<string[]> {
  const blockers: string[] = [];
  // A config that fails to load is reported by the commit check; the other checks use origin.
  let repoConfig: RepoConfig | undefined;
  let configError: Error | undefined;
  try {
    repoConfig = await loadRepoConfig(env.codebase_default_cwd);
  } catch (error) {
    configError = error as Error;
  }
  const remote = repoConfig?.worktree?.remote ?? 'origin';
  // Collect every blocker in safety-check order before attempting removal.
  await checkCompletionWorktree(env, branch, blockers);
  await checkCompletionLiveRun(env, branch, blockers);
  await checkCompletionPullRequests(env, branch, remote, blockers);
  await checkCompletionCommits(env, branch, remote, repoConfig, configError, blockers);
  return blockers;
}

function reportCompletionResult(
  branch: string,
  result: RemoveEnvironmentResult
): CompletionOutcome {
  for (const warning of result.warnings) {
    console.warn(`  Warning: ${warning}`);
  }

  const { outcome } = result;
  if (outcome.kind !== 'removed') {
    console.error(`  Blocked: ${branch} — ${outcome.reason}`);
    if (outcome.reason === 'has uncommitted changes') {
      console.error('    Use --force to override.');
    }
    return 'failed';
  }
  console.log(`  Completed: ${branch}`);
  return 'completed';
}

class CompletionRefusal extends Error {}

async function resolveCompletionEnvironment(branch: string): Promise<CompletionEnvironment | null> {
  const matches = (await isolationDb.listActive()).filter(
    candidate => candidate.branch_name === branch
  );
  if (matches.length > 1) {
    throw new CompletionRefusal(
      'multiple active environments match this branch; refusing ambiguous deletion'
    );
  }
  const selected = matches[0];
  if (selected && selected.provider !== 'worktree') {
    throw new CompletionRefusal('not a worktree environment');
  }
  if (!selected) return null;
  const codebase = await getCodebase(selected.codebase_id);
  if (!codebase) throw new CompletionRefusal('environment codebase not found');
  return { ...selected, codebase_default_cwd: codebase.default_cwd };
}

async function completeBranch(
  branch: string,
  options: CompletionOptions
): Promise<CompletionOutcome> {
  let env: CompletionEnvironment | null;
  try {
    env = await resolveCompletionEnvironment(branch);
  } catch (error) {
    const err = error as Error;
    if (err instanceof CompletionRefusal) {
      console.error(`  Failed: ${branch} — ${err.message}`);
      return 'failed';
    }
    getLog().error({ err, branch }, 'isolation.lookup_failed');
    console.error(`  Failed: ${branch} — DB lookup error: ${err.message}`);
    return 'failed';
  }

  if (!env) {
    console.log(`  Not found: ${branch} (no active isolation environment)`);
    return 'notFound';
  }

  if (!options.force) {
    const blockers = await getCompletionBlockers(env, branch);
    if (blockers.length > 0) {
      console.error(`  Blocked: ${branch}`);
      for (const blocker of blockers) {
        console.error(`    ✗ ${blocker}`);
      }
      console.error('  Use --force to override.');
      return 'failed';
    }
  }

  try {
    // `complete --force` overrides both refusals: uncommitted work and a holder.
    const result: RemoveEnvironmentResult = await removeEnvironment(env, {
      discardUncommittedWork: options.force,
      overrideHolders: options.force,
      deleteRemoteBranch: options.deleteRemote ?? true,
    });
    return reportCompletionResult(branch, result);
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, branch, envId: env.id }, 'isolation.complete_failed');
    console.error(`  Failed: ${branch} — ${err.message}`);
    return 'failed';
  }
}

/**
 * Complete branch lifecycle: remove worktree and local branch, then retire the registration
 */
export async function isolationCompleteCommand(
  branchNames: string[],
  options: { force?: boolean; deleteRemote?: boolean }
): Promise<void> {
  const counts = { completed: 0, failed: 0, notFound: 0 };
  for (const branch of branchNames) {
    counts[await completeBranch(branch, options)]++;
  }

  console.log(
    `\nComplete: ${counts.completed} completed, ${counts.failed} failed, ${counts.notFound} not found`
  );
  if (counts.failed > 0) {
    throw new Error(`Failed to complete ${String(counts.failed)} branch(es)`);
  }
}
