/**
 * Cleanup service for isolation environments
 * Handles removal triggered by events, schedule, or commands.
 *
 * The cleanup jobs live under ./cleanup/. The scheduled and stale sweeps stay
 * here with the environment configuration they read, which is read once, when
 * this module initializes.
 */
import type { WorktreeStatusBreakdown } from '@archon/isolation';
import { isBranchMerged, isPatchEquivalent, toBranchName, toRepoPath } from '@archon/git';
import type { RepoPath, BranchName } from '@archon/git';
import type { PrLookup } from '@archon/isolation';
import { holderLogFields } from '@archon/isolation/types';
import {
  getRegisteredPlatformPolicies,
  retainsWorkspace,
  unknownPlatformReason,
} from '../platforms/registry';
import * as isolationEnvDb from '../db/isolation-environments';
import { readCheckoutHolders } from '../db/isolation-env-users';
import * as conversationDb from '../db/conversations';
import * as sessionDb from '../db/sessions';
import { SessionNotFoundError } from '../db/sessions';
import { ConversationNotFoundError } from '../types';
import { getLog } from './cleanup/log';
import { resolveRepoGitContext } from './cleanup/merge-verdict';
import { statusDiagnostic } from './cleanup/status-diagnostic';
import { checkRemoval, sweepRemoteTips } from './cleanup/run-lock';
import { removeEnvironment } from './cleanup/remove-environment';
import { reapContainerEnvironments, type ContainerCleanupReport } from './cleanup/containers';
import { recordCleanupRemoval, type CleanupOperationResult } from './cleanup/merged-sweep';
import { sweepScheduledEnvironment, type CleanupReport } from './cleanup/scheduled-sweep';
import { cleanupIntervalHours, readPositiveIntegerEnv } from './cleanup/cleanup-interval';

const STALE_THRESHOLD_DAYS = readPositiveIntegerEnv('STALE_THRESHOLD_DAYS', 14);
const CLEANUP_INTERVAL_HOURS = cleanupIntervalHours();
const SESSION_RETENTION_DAYS = readPositiveIntegerEnv('SESSION_RETENTION_DAYS', 30);

// Export configuration for use by other modules
export { STALE_THRESHOLD_DAYS, SESSION_RETENTION_DAYS };

// Module-level variable for scheduler
let cleanupIntervalId: NodeJS.Timeout | null = null;

/** Reap orphaned container environments older than `daysStale`; see reapContainerEnvironments. */
export function cleanupContainerEnvironments(
  daysStale = STALE_THRESHOLD_DAYS
): Promise<ContainerCleanupReport> {
  return reapContainerEnvironments(daysStale);
}

/**
 * Called when a platform conversation is closed (e.g., GitHub issue/PR closed)
 * Cleans up the associated isolation environment unless a workflow run can still
 * claim it. Conversation references are data, not locks (#2868).
 */
export async function onConversationClosed(
  platformType: string,
  platformConversationId: string,
  options?: { merged?: boolean }
): Promise<void> {
  getLog().info({ platformType, platformConversationId }, 'conversation_closed');

  // Find the conversation
  const conversation = await conversationDb.getConversationByPlatformId(
    platformType,
    platformConversationId
  );

  if (!conversation?.isolation_env_id) {
    getLog().debug({ platformType, platformConversationId }, 'no_isolation_env_to_cleanup');
    return;
  }

  const envId = conversation.isolation_env_id;

  // Deactivate any active sessions first
  const session = await sessionDb.getActiveSession(conversation.id);
  if (session) {
    try {
      await sessionDb.deactivateSession(session.id, 'conversation-closed');
      getLog().info(
        { sessionId: session.id, trigger: 'conversation-closed' },
        'session_deactivated'
      );
    } catch (error) {
      if (error instanceof SessionNotFoundError) {
        getLog().debug({ sessionId: session.id }, 'session_already_deactivated');
      } else {
        throw error;
      }
    }
  }

  // Get the environment
  const env = await isolationEnvDb.getById(envId);
  if (!env) {
    getLog().debug({ envId }, 'env_not_found_in_db');
    return;
  }

  const reason = unknownPlatformReason(env.created_by_platform);
  if (reason) {
    getLog().warn({ envId, reason }, 'cleanup_skipped');
    return;
  }

  // Live work is the only lock — the same rule the merged cleanup sweep follows.
  // Historical conversations referencing this env are data, not locks. This must
  // read before the null-out below: a top-level run attaches to its env ONLY
  // through this conversation's reference, so clearing first would erase the
  // pin and let the env be removed under a running or paused run.
  const { holder } = await readCheckoutHolders(envId);
  if (holder) {
    getLog().info({ envId, ...holderLogFields(holder) }, 'env_has_live_run');
    return;
  }

  const result = await removeEnvironment(env, {
    deleteRemoteBranch: options?.merged,
  });
  const { outcome } = result;
  // Already destroyed is the end state this cleanup wants; anything else kept the checkout.
  if (outcome.kind !== 'removed' && outcome.reason !== 'already destroyed') {
    throw new Error(`Conversation cleanup retained environment ${envId}: ${outcome.reason}`);
  }

  // Clear this conversation's reference (best-effort - conversation may be deleted).
  // `cwd` is cleared alongside it when it names the removed environment:
  // a chat turn uses `cwd` verbatim and refuses a missing directory.
  // Null means "no override": the conversation falls back to codebase.default_cwd,
  // the same end state
  // /setproject produces. A cwd pointing somewhere else is left untouched.
  const cwdBelongsToEnv = conversation.cwd === env.working_path;
  await conversationDb
    .updateConversation(conversation.id, {
      isolation_env_id: null,
      ...(cwdBelongsToEnv ? { cwd: null } : {}),
    })
    .catch(err => {
      if (!(err instanceof ConversationNotFoundError)) throw err;
    });
}

/**
 * Run full scheduled cleanup cycle
 * 1. Find and remove merged branches
 * 2. Find and remove stale environments
 * 3. Delete old inactive sessions
 * 4. Remove the files of ended runs past `retention.days`, keeping their rows
 */
export async function runScheduledCleanup(): Promise<CleanupReport> {
  // Fail before any sweep can mutate rows, even when there are no environments.
  getRegisteredPlatformPolicies();
  getLog().info('cleanup_started');
  const report: CleanupReport = {
    removed: [],
    skipped: [],
    errors: [],
    sessionsDeleted: 0,
    releasedFailedRuns: [],
  };

  try {
    const environments = await isolationEnvDb.listAllActiveWithCodebase();
    getLog().info({ count: environments.length }, 'active_environments_found');
    const sweep = {
      staleDays: STALE_THRESHOLD_DAYS,
      prStateCache: new Map<string, PrLookup>(),
      remoteTips: sweepRemoteTips(),
      report,
    };
    for (const env of environments) {
      try {
        await sweepScheduledEnvironment(env, sweep);
      } catch (error) {
        const err = error as Error;
        report.errors.push({ id: env.id, error: err.message });
        getLog().error({ err: error, envId: env.id }, 'env_cleanup_error');
        // Continue to next environment - don't crash the cleanup cycle
      }
    }
  } catch (error) {
    const err = error as Error;
    getLog().error({ err: error }, 'scheduled_cleanup_failed');
    report.errors.push({ id: 'scheduler', error: err.message });
  }

  // Clean up old inactive sessions
  try {
    report.sessionsDeleted = await sessionDb.deleteOldSessions(SESSION_RETENTION_DAYS);
  } catch (error) {
    const err = error as Error;
    getLog().error({ err: error }, 'session_cleanup_failed');
    report.errors.push({ id: 'session-cleanup', error: err.message });
  }

  try {
    // Loaded here, not at module load: the pass reads the workflow store, which pulls in
    // the whole engine, and is built only when retention is on.
    const { runConfiguredRetention } = await import('./cleanup/run-retention');
    report.retention = await runConfiguredRetention(async () =>
      (await import('../workflows/store-adapter')).createWorkflowStore()
    );
  } catch (error) {
    const err = error as Error;
    getLog().error({ err: error }, 'run_files_retention_failed');
    report.errors.push({ id: 'retention', error: err.message });
  }

  getLog().info(
    {
      removed: report.removed.length,
      skipped: report.skipped.length,
      errors: report.errors.length,
      sessionsDeleted: report.sessionsDeleted,
    },
    'cleanup_completed'
  );

  return report;
}

/**
 * Get detailed worktree status breakdown for a codebase
 * Includes git operations to detect merged branches
 */
export async function getWorktreeStatusBreakdown(
  codebaseId: string,
  mainRepoPath: string
): Promise<WorktreeStatusBreakdown> {
  getRegisteredPlatformPolicies();
  const environments = (await isolationEnvDb.listByCodebaseWithAge(codebaseId)).filter(
    env => env.provider === 'worktree'
  );

  const repoPath = toRepoPath(mainRepoPath);
  const breakdown: WorktreeStatusBreakdown = {
    total: environments.length,
    merged: 0,
    stale: 0,
    active: 0,
    mergedEnvs: [],
    staleEnvs: [],
    activeEnvs: [],
    inspectionFailedEnvs: [],
  };

  let remoteMainRef: BranchName;
  try {
    ({ remoteMainRef } = await resolveRepoGitContext(repoPath, mainRepoPath));
  } catch (error) {
    const reason = statusDiagnostic(error);
    getLog().warn({ codebaseId, reason }, 'worktree_status_base_ref_resolution_failed');
    return { ...breakdown, classificationUnavailable: { reason } };
  }

  for (const env of environments) {
    const reason = unknownPlatformReason(env.created_by_platform);
    if (reason) {
      breakdown.active++;
      breakdown.activeEnvs.push({ id: env.id, branchName: env.branch_name, reason });
      continue;
    }
    const retained = retainsWorkspace(env.created_by_platform);

    const inspection = await inspectWorktreeMerge(repoPath, env.branch_name, remoteMainRef);
    if (inspection.status === 'failed') {
      breakdown.inspectionFailedEnvs.push({
        id: env.id,
        branchName: env.branch_name,
        errors: inspection.errors,
      });
      continue;
    }
    if (inspection.status === 'merged') {
      breakdown.merged++;
      breakdown.mergedEnvs.push({ id: env.id, branchName: env.branch_name });
      continue;
    }

    const isStale = !retained && env.days_since_activity >= STALE_THRESHOLD_DAYS;
    if (isStale) {
      breakdown.stale++;
      breakdown.staleEnvs.push({
        id: env.id,
        branchName: env.branch_name,
        daysInactive: env.days_since_activity,
      });
      continue;
    }

    // Active
    breakdown.active++;
    breakdown.activeEnvs.push({ id: env.id, branchName: env.branch_name });
  }

  return breakdown;
}

async function inspectWorktreeMerge(
  repoPath: RepoPath,
  branchName: string,
  baseRef: BranchName
): Promise<{ status: 'merged' | 'unmerged' } | { status: 'failed'; errors: string[] }> {
  const errors: string[] = [];
  try {
    if (await isBranchMerged(repoPath, toBranchName(branchName), baseRef)) {
      return { status: 'merged' };
    }
  } catch (error) {
    const reason = statusDiagnostic(error);
    getLog().warn({ reason, branchName }, 'merge_check_error_in_breakdown');
    errors.push(`Ancestry: ${reason}`);
  }
  // Squash merges can be patch-equivalent even when ancestry inspection fails.
  try {
    if (
      await isPatchEquivalent(repoPath, toBranchName(branchName), baseRef, {
        throwOnExpectedError: true,
      })
    ) {
      return { status: 'merged' };
    }
  } catch (error) {
    const reason = statusDiagnostic(error);
    getLog().warn({ reason, branchName }, 'patch_check_error_in_breakdown');
    errors.push(`Patch equivalence: ${reason}`);
  }
  return errors.length > 0 ? { status: 'failed', errors } : { status: 'unmerged' };
}

/**
 * Clean up stale worktrees for a codebase
 * Respects uncommitted changes and live workflow runs
 */
export async function cleanupStaleWorktrees(
  codebaseId: string,
  mainRepoPath: string
): Promise<CleanupOperationResult> {
  const result: CleanupOperationResult = {
    errors: [],
    removed: [],
    skipped: [],
    warnings: [],
    releasedFailedRuns: [],
  };
  const repoPath = toRepoPath(mainRepoPath);
  const remoteTips = sweepRemoteTips();
  getRegisteredPlatformPolicies();
  const environments = (await isolationEnvDb.listByCodebaseWithAge(codebaseId)).filter(
    env => env.provider === 'worktree'
  );

  for (const env of environments) {
    const reason = unknownPlatformReason(env.created_by_platform);
    if (reason) {
      result.skipped.push({ branchName: env.branch_name, reason });
      continue;
    }
    if (retainsWorkspace(env.created_by_platform)) continue;

    // Check if stale
    if (env.days_since_activity < STALE_THRESHOLD_DAYS) continue;

    try {
      const check = await checkRemoval(env, repoPath, {
        kind: 'stale',
        staleDays: STALE_THRESHOLD_DAYS,
        remoteTips,
      });
      if (check.blocker) {
        result.skipped.push({ branchName: env.branch_name, reason: check.blocker.display });
        continue;
      }
      const removeResult = await removeEnvironment(env, { release: check.release });
      recordCleanupRemoval(result, env.branch_name, removeResult, check.released);
    } catch (error) {
      const err = error as Error;
      result.errors.push({ branchName: env.branch_name, error: err.message });
    }
  }

  return result;
}

/**
 * Start the cleanup scheduler
 * Runs cleanup cycle every CLEANUP_INTERVAL_HOURS
 */
export function startCleanupScheduler(): void {
  // Fail at host startup rather than in a timer callback hours later.
  getRegisteredPlatformPolicies();
  if (cleanupIntervalId) {
    getLog().warn('scheduler_already_running');
    return;
  }

  const intervalMs = CLEANUP_INTERVAL_HOURS * 60 * 60 * 1000;
  getLog().info({ intervalHours: CLEANUP_INTERVAL_HOURS }, 'scheduler_starting');

  // Run immediately on startup, then at interval
  void runScheduledCleanup().catch(err => {
    getLog().error({ err }, 'initial_cleanup_failed');
  });

  cleanupIntervalId = setInterval(() => {
    void runScheduledCleanup().catch(err => {
      getLog().error({ err }, 'scheduled_cleanup_failed');
    });
  }, intervalMs);

  getLog().info('scheduler_started');
}

/**
 * Stop the cleanup scheduler
 */
export function stopCleanupScheduler(): void {
  if (cleanupIntervalId) {
    clearInterval(cleanupIntervalId);
    cleanupIntervalId = null;
    getLog().info('scheduler_stopped');
  }
}
