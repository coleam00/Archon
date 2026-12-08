/**
 * Isolation commands - list, cleanup, and complete worktrees
 */
import {
  holderLogFields,
  type CheckoutHolder,
  type IsolationEnvironmentRow,
} from '@archon/isolation/types';
import { getCodebase } from '@archon/core/db/codebases';
import * as isolationDb from '@archon/core/db/isolation-environments';
import { loadRepoConfig } from '@archon/core';
import { createLogger } from '@archon/paths';
import { maskRemoteCredentials } from '@archon/paths/git-remote';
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
import {
  getIsolationProvider,
  readWorktreeBranchCreated,
  readWorktreeCreationId,
} from '@archon/isolation';
import { readCheckoutHolders } from '@archon/core/db/isolation-env-users';
import { cleanupContainerEnvironments } from '@archon/core/services/cleanup-service';
import { listContainerEnvironments } from '@archon/core/services/cleanup/containers';
import {
  removeEnvironment,
  type RemoveEnvironmentResult,
} from '@archon/core/services/cleanup/remove-environment';
import { readBranchPrEvidence, readLocalTips } from '@archon/core/services/cleanup/merge-verdict';
import {
  getCleanupRunLock,
  sweepRemoteTips,
  type RemoteTipsReader,
} from '@archon/core/services/cleanup/run-lock';
import {
  listEnvironments,
  cleanupMergedWorktrees,
  type CleanupOperationResult,
  type MergedCleanupOutcome,
} from '@archon/core/operations/isolation-operations';
import { writeJsonLine } from '../utils/stdout';

/** Lazy-initialized logger (deferred so test mocks can intercept createLogger) */
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('cli.isolation');
  return cachedLog;
}

function shownRemote({ repositoryUrl }: { repositoryUrl: string | null }): string | null {
  return repositoryUrl === null ? null : maskRemoteCredentials(repositoryUrl);
}

/**
 * List all active isolation environments
 */
export async function isolationListCommand(): Promise<void> {
  const { codebases, totalEnvironments, ghostsReconciled } = await listEnvironments();

  if (codebases.length === 0) {
    console.log('No codebases registered.');
    console.log('Use /clone or --branch to create worktrees.');
    return;
  }

  for (const codebase of codebases) {
    console.log(`\n${shownRemote(codebase) ?? codebase.defaultCwd}:`);
    printWorktreeEnvironments(codebase.environments);
  }

  if (ghostsReconciled > 0) {
    console.log(
      `\nReconciled ${String(ghostsReconciled)} ghost environment(s) (missing from disk).`
    );
  }

  if (totalEnvironments === 0) {
    console.log('No active isolation environments.');
  } else {
    console.log(`\nTotal: ${String(totalEnvironments)} worktree environment(s)`);
  }

  // Container isolation environments (folder-project container backend). These are
  // not worktrees — they're labeled Docker containers + upper volumes. A paused
  // run's container shows here (awaiting approve/resume) and is never auto-pruned.
  const containers = await listContainerEnvironments();
  if (containers.length === 0) return;

  printContainerEnvironments(containers);
}

function printWorktreeEnvironments(
  environments: Awaited<ReturnType<typeof listEnvironments>>['codebases'][number]['environments']
): void {
  for (const env of environments) {
    const age =
      env.days_since_activity !== null ? `${Math.floor(env.days_since_activity)}d ago` : 'unknown';
    const platform = env.created_by_platform ?? 'unknown';

    console.log(`  ${env.branch_name ?? env.workflow_id}`);
    console.log(`    Path: ${env.working_path}`);
    console.log(`    Type: ${env.workflow_type} | Platform: ${platform} | Last activity: ${age}`);
    if (env.cleanupSkipReason) console.log(`    Cleanup skipped: ${env.cleanupSkipReason}`);
  }
}

function printContainerEnvironments(
  containers: Awaited<ReturnType<typeof listContainerEnvironments>>
): void {
  console.log('\nContainer environments (folder projects):');
  for (const c of containers) {
    let runPart = 'no run (orphan)';
    if (c.runStatus === 'lookup-failed') {
      runPart = 'run lookup failed';
    } else if (c.runId) {
      runPart = `run ${c.runId.slice(0, 8)} (${c.runStatus})`;
    }
    console.log(`  ${c.envId.slice(0, 8)} — ${c.codebaseName}`);
    console.log(`    Path: ${c.workingPath}`);
    console.log(`    ${runPart} | Age: ${c.ageDays}d`);
  }
  console.log(`\nTotal: ${String(containers.length)} container environment(s)`);
}

async function reportCleanupReconciliation(): Promise<void> {
  const { ghostsReconciled, codebases } = await listEnvironments();
  if (ghostsReconciled > 0) {
    console.log(`Reconciled ${String(ghostsReconciled)} ghost environment(s) (missing from disk).`);
  }

  for (const codebase of codebases) {
    for (const env of codebase.environments) {
      if (env.cleanupSkipReason) {
        console.log(`Skipped: ${env.branch_name ?? env.workflow_id} (${env.cleanupSkipReason})`);
      }
    }
  }
}

type StaleEnvironment = Awaited<ReturnType<typeof isolationDb.findStaleEnvironments>>[number];

function skipInUse(env: StaleEnvironment, holder: CheckoutHolder): 'skipped' {
  getLog().info({ envId: env.id, ...holderLogFields(holder) }, `skip_stale_${holder.reason}`);
  console.log(`  Status: Skipped — ${holder.display}`);
  return 'skipped';
}

async function cleanupStaleWorktree(
  env: StaleEnvironment,
  daysStale: number,
  provider: ReturnType<typeof getIsolationProvider>,
  remoteTips: RemoteTipsReader
): Promise<'cleaned' | 'skipped' | 'failed'> {
  console.log(`\nCleaning: ${env.branch_name ?? env.workflow_id}`);
  console.log(`  Path: ${env.working_path}`);

  try {
    // Same lock the cleanup-service sweeps use: a run that can still claim the
    // environment blocks removal, even when the conversation recency filter
    // marks the env stale. A failed run past the window no longer does.
    const lock = await getCleanupRunLock(env, toRepoPath(env.codebase_default_cwd), {
      kind: 'stale',
      staleDays: daysStale,
      remoteTips,
    });
    if (lock.kind === 'locked') return skipInUse(env, lock.blocker);
    if (lock.kind === 'unpushed') {
      getLog().warn(
        { envId: env.id, ...(lock.runId ? { runId: lock.runId } : {}) },
        'skip_stale_unpushed_commits'
      );
      console.log(`  Status: Skipped — ${lock.display}`);
      return 'skipped';
    }

    // The claim reads the holders again with the same release, so a run that started since
    // the lock above keeps the checkout.
    const removal = await isolationDb.withCheckoutRemoval(
      env,
      { release: lock.release },
      async markDestroyed => {
        const result = await provider.destroy(env.working_path, {
          // A stale environment's branch is deleted only when the environment created it;
          // an existing branch it checked out may hold commits that exist nowhere else.
          branchName:
            env.branch_name && readWorktreeBranchCreated(env.metadata)
              ? toBranchName(env.branch_name)
              : undefined,
          canonicalRepoPath: toRepoPath(env.codebase_default_cwd),
          creationId: readWorktreeCreationId(env.metadata) ?? undefined,
        });

        if (!result.worktreeRemoved || !result.directoryClean) {
          throw new Error(
            `Worktree removal incomplete; environment retained. ${result.warnings.join('; ')}`
          );
        }
        await markDestroyed();
        return result;
      }
    );
    if (removal.kind === 'held') return skipInUse(env, removal.holder);
    for (const warning of removal.result.warnings) console.log(`  Warning: ${warning}`);
    console.log(
      lock.kind === 'released'
        ? `  Status: Cleaned (failed run ${lock.runId.slice(0, 8)} released: ${lock.reason})`
        : '  Status: Cleaned'
    );
    return 'cleaned';
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, envId: env.id, path: env.working_path }, 'worktree_destroy_failed');
    console.error(`  Status: Failed - ${err.message}`);
    return 'failed';
  }
}

function printContainerCleanupReport(
  containerReport: Awaited<ReturnType<typeof cleanupContainerEnvironments>>
): void {
  const containerTotal =
    containerReport.removed.length + containerReport.skipped.length + containerReport.errors.length;
  if (containerTotal > 0) {
    console.log('\nContainer environments:');
    for (const id of containerReport.removed) {
      console.log(`  Removed: ${id.slice(0, 8)}`);
    }
    for (const s of containerReport.skipped) {
      console.log(`  Skipped: ${s.id.slice(0, 8)} — ${s.reason}`);
    }
    for (const e of containerReport.errors) {
      console.error(`  Failed: ${e.id.slice(0, 8)} — ${e.error}`);
    }
    console.log(
      `Container cleanup: ${String(containerReport.removed.length)} removed, ` +
        `${String(containerReport.skipped.length)} skipped, ` +
        `${String(containerReport.errors.length)} failed`
    );
  }
}

/**
 * Cleanup stale isolation environments.
 * Note: This command has its own stale-finding logic (per-env worktree destroy)
 * distinct from the cleanup-service's cleanupStaleWorktrees (which uses different
 * criteria). Kept here because the display-heavy flow doesn't map cleanly to
 * the operations layer's batch-oriented API.
 */
export async function isolationCleanupCommand(daysStale = 7): Promise<0 | 1> {
  await reportCleanupReconciliation();

  console.log(
    `Finding eligible worktrees inactive for ${String(daysStale)}+ days and eligible containers created ${String(daysStale)}+ days ago...`
  );

  const staleEnvs = (await isolationDb.findStaleEnvironments(daysStale)).filter(
    env => env.provider === 'worktree'
  );

  if (staleEnvs.length === 0) {
    console.log('No stale worktree environments found.');
  } else {
    console.log(`Found ${String(staleEnvs.length)} stale worktree environment(s):`);
  }

  const provider = getIsolationProvider();
  const remoteTips = sweepRemoteTips();
  const counts = { cleaned: 0, skipped: 0, failed: 0 };
  for (const env of staleEnvs) {
    counts[await cleanupStaleWorktree(env, daysStale, provider, remoteTips)]++;
  }

  console.log(
    `\nCleanup complete: ${String(counts.cleaned)} cleaned, ${String(counts.skipped)} skipped, ${String(counts.failed)} failed`
  );

  // Reap orphaned container environments (terminal / run-less, older than the
  // threshold). Paused runs' containers are deliberately skipped (awaited state).
  const containerReport = await cleanupContainerEnvironments(daysStale);
  printContainerCleanupReport(containerReport);
  return counts.failed > 0 || containerReport.errors.length > 0 ? 1 : 0;
}

function printCleanupOperationResult(result: CleanupOperationResult): void {
  for (const branch of result.removed) {
    console.log(`  Cleaned: ${branch}`);
  }
  for (const { branchName, runId, reason } of result.releasedFailedRuns) {
    console.log(`  Released failed run ${runId.slice(0, 8)} (${reason}): ${branchName}`);
  }
  for (const { branchName, message } of result.warnings) {
    console.log(`  Warning: ${branchName}: ${message}`);
  }
  for (const skip of result.skipped) {
    console.log(`  Skipped: ${skip.branchName} (${skip.reason})`);
  }

  for (const failure of result.errors) {
    console.error(`  Failed: ${failure.branchName} (${failure.error})`);
  }
}

type MergedCleanupReport = { codebaseId: string; repositoryUrl: string | null; path: string } & (
  | MergedCleanupOutcome
  | { kind: 'failed'; error: string }
);

async function cleanupMergedCodebase(
  codebase: Awaited<ReturnType<typeof listEnvironments>>['codebases'][number],
  options: { includeClosed?: boolean }
): Promise<MergedCleanupReport> {
  const identity = {
    codebaseId: codebase.codebaseId,
    repositoryUrl: shownRemote(codebase),
    path: codebase.defaultCwd,
  };
  try {
    const outcome = await cleanupMergedWorktrees(codebase.codebaseId, codebase.defaultCwd, options);
    return { ...identity, ...outcome };
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, codebaseId: codebase.codebaseId }, 'merged_cleanup_failed');
    return { ...identity, kind: 'failed', error: err.message };
  }
}

function printMergedCleanupReport(report: MergedCleanupReport): void {
  switch (report.kind) {
    case 'swept':
      printCleanupOperationResult(report.result);
      return;
    case 'repository-gone':
      console.log(
        `  Repository gone: ${report.path} does not exist; its environments were not checked.`
      );
      for (const { branchName, workingPath } of report.environments) {
        console.log(`    ${branchName}: ${workingPath}`);
      }
      console.log(
        '  To release a record, delete its worktree directory once nothing in it is needed, ' +
          'then run `archon isolation list`.'
      );
      return;
    case 'failed':
      console.error(`  Error processing codebase: ${report.error}`);
  }
}

function mergedCleanupFailures(report: MergedCleanupReport): number {
  if (report.kind === 'failed') return 1;
  return report.kind === 'swept' ? report.result.errors.length : 0;
}

function printMergedCleanupSummary(reports: readonly MergedCleanupReport[]): void {
  const totals = { cleaned: 0, skipped: 0, failed: 0, repositoryGone: 0 };
  for (const report of reports) {
    totals.failed += mergedCleanupFailures(report);
    if (report.kind === 'repository-gone') totals.repositoryGone += report.environments.length;
    if (report.kind === 'swept') {
      totals.cleaned += report.result.removed.length;
      totals.skipped += report.result.skipped.length;
    }
  }
  const notChecked =
    totals.repositoryGone > 0
      ? `, ${String(totals.repositoryGone)} not checked (repository gone)`
      : '';
  console.log(
    `\nMerged cleanup complete: ${String(totals.cleaned)} cleaned, ${String(totals.skipped)} skipped, ${String(totals.failed)} failed${notChecked}`
  );
}

/** Sweep every codebase in turn, printing each report as it lands unless `quiet`. */
async function sweepMergedCodebases(
  codebases: Awaited<ReturnType<typeof listEnvironments>>['codebases'],
  options: { includeClosed?: boolean },
  quiet: boolean
): Promise<MergedCleanupReport[]> {
  const reports: MergedCleanupReport[] = [];
  for (const codebase of codebases) {
    if (!quiet) console.log(`\nChecking ${shownRemote(codebase) ?? codebase.defaultCwd}...`);
    const report = await cleanupMergedCodebase(codebase, options);
    if (!quiet) printMergedCleanupReport(report);
    reports.push(report);
  }
  return reports;
}

/**
 * Cleanup worktrees covered by Git integration or an eligible PR
 * Retains remote branches for operator inspection
 */
export async function isolationCleanupMergedCommand(
  options: { includeClosed?: boolean; json?: boolean } = {}
): Promise<0 | 1> {
  const { json = false, ...sweepOptions } = options;
  if (!json)
    console.log(
      "Finding worktrees covered by Git integration or eligible pull requests, and ended runs' worktrees whose commits are all on the remote..."
    );

  const { codebases } = await listEnvironments();

  if (codebases.length === 0 && !json) {
    console.log('No codebases with active environments found.');
    return 0;
  }

  const reports = await sweepMergedCodebases(codebases, sweepOptions, json);
  if (json) await writeJsonLine({ codebases: reports });
  else printMergedCleanupSummary(reports);
  return reports.some(report => mergedCleanupFailures(report) > 0) ? 1 : 0;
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

  if (result.skippedReason) {
    console.error(`  Blocked: ${branch} — ${result.skippedReason}`);
    if (result.skippedReason === 'has uncommitted changes') {
      console.error('    Use --force to override.');
    }
    return 'failed';
  }
  if (!result.worktreeRemoved) {
    const parts: string[] = [];
    if (result.branchDeleted) parts.push('branch deleted');
    parts.push('DB updated');
    console.error(
      `  Partial: ${branch} — worktree was not removed from disk (${parts.join(', ')})`
    );
    for (const warning of result.warnings) {
      console.error(`    ⚠ ${warning}`);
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
