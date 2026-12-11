/**
 * Shared isolation business logic — list and cleanup merged.
 *
 * CLI and command-handler are thin formatting adapters over these functions.
 */
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../platforms/registry';
import { createLogger } from '@archon/paths';
import {
  holderLogFields,
  retireMissingCheckout,
  type IsolationEnvironmentRow,
} from '@archon/isolation/types';
import * as isolationDb from '../db/isolation-environments';
import { checkoutExists } from '../services/cleanup/checkout-presence';

// Lazy logger — NEVER at module scope
let cachedLog: ReturnType<typeof createLogger> | undefined;
function getLog(): ReturnType<typeof createLogger> {
  if (!cachedLog) cachedLog = createLogger('operations');
  return cachedLog;
}

// ---------------------------------------------------------------------------
// Return types
// ---------------------------------------------------------------------------

export interface CodebaseEnvironments {
  codebaseId: string;
  repositoryUrl: string | null;
  defaultCwd: string;
  environments: readonly (Awaited<ReturnType<typeof isolationDb.listByCodebaseWithAge>>[number] & {
    cleanupSkipReason?: string;
  })[];
}

export interface EnvironmentListData {
  codebases: readonly CodebaseEnvironments[];
  totalEnvironments: number;
  ghostsReconciled: number;
}

export {
  cleanupMergedWorktrees,
  type CleanupOperationResult,
  type MergedCleanupOutcome,
} from '../services/cleanup/merged-sweep';
export type { GoneCheckoutRelease } from '../services/cleanup/repository-gone';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Reconcile DB state with filesystem — mark environments as destroyed
 * if their worktree path no longer exists on disk.
 *
 * Retirement goes through the checkout lease, so an env something holds is left active
 * even with its directory gone: marking it destroyed invalidates a run's resume handle.
 * A failed run holds here too: no outcome is judged here, and the per-item sweeps
 * release its hold once they settle one. The env stays visible in `isolation list` with
 * its missing path, which is the operator's signal to act.
 */
async function reconcileGhosts(envs: readonly IsolationEnvironmentRow[]): Promise<number> {
  let reconciled = 0;
  for (const env of envs) {
    if (env.provider !== 'worktree') continue;
    const reason = unknownPlatformReason(env.created_by_platform);
    if (reason) {
      getLog().warn({ envId: env.id, reason }, 'isolation.cleanup_skipped');
      continue;
    }
    try {
      if (await checkoutExists(env.working_path)) continue;
      const removal = await retireMissingCheckout(isolationDb, env);
      if (removal.kind === 'held') {
        getLog().info(
          { envId: env.id, path: env.working_path, ...holderLogFields(removal.holder) },
          'isolation.ghost_kept_for_holder'
        );
      } else {
        getLog().info({ envId: env.id, path: env.working_path }, 'isolation.ghost_reconciled');
        reconciled++;
      }
    } catch (error) {
      const err = error as Error;
      getLog().warn(
        { err, envId: env.id, path: env.working_path },
        'isolation.ghost_reconciliation_failed'
      );
    }
  }
  return reconciled;
}

/** A codebase that has active environments, as the listings name it. */
export type EnvironmentCodebase = Pick<
  CodebaseEnvironments,
  'codebaseId' | 'repositoryUrl' | 'defaultCwd'
>;

/**
 * Extract unique codebases from active-with-codebase results.
 */
function extractCodebases(
  allEnvs: readonly {
    codebase_id: string;
    codebase_repository_url: string | null;
    codebase_default_cwd: string;
  }[]
): EnvironmentCodebase[] {
  const map = new Map<string, EnvironmentCodebase>();
  for (const env of allEnvs) {
    if (!map.has(env.codebase_id)) {
      map.set(env.codebase_id, {
        codebaseId: env.codebase_id,
        repositoryUrl: env.codebase_repository_url,
        defaultCwd: env.codebase_default_cwd,
      });
    }
  }
  return Array.from(map.values());
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/**
 * The codebases that have active environments, read without reconciling anything. The
 * merged sweep starts from this: a worktree missing because its whole repository is gone
 * is the sweep's to report or release, not reconcileGhosts' to retire unreported.
 */
export async function listEnvironmentCodebases(): Promise<EnvironmentCodebase[]> {
  return extractCodebases(await isolationDb.listAllActiveWithCodebase());
}

/**
 * List all active isolation environments, grouped by codebase.
 * Reconciles ghost entries (worktree missing on disk) before returning.
 */
export async function listEnvironments(): Promise<EnvironmentListData> {
  getRegisteredPlatformPolicies();
  const codebases = await listEnvironmentCodebases();

  if (codebases.length === 0) {
    return { codebases: [], totalEnvironments: 0, ghostsReconciled: 0 };
  }

  let totalEnvironments = 0;
  let totalGhosts = 0;
  const result: CodebaseEnvironments[] = [];

  // N+1 pattern: listAllActiveWithCodebase() already returns all rows, but
  // listByCodebaseWithAge() is needed for the days_since_activity field which
  // isn't included in the initial query. A future optimisation could add a
  // single JOIN query returning all fields to eliminate the per-codebase fetches.
  for (const codebase of codebases) {
    const envs = await isolationDb.listByCodebaseWithAge(codebase.codebaseId);
    if (envs.length === 0) continue;

    const ghosts = await reconcileGhosts(envs);
    totalGhosts += ghosts;
    const liveEnvs =
      ghosts > 0 ? await isolationDb.listByCodebaseWithAge(codebase.codebaseId) : envs;
    if (liveEnvs.length === 0) continue;

    result.push({
      ...codebase,
      environments: liveEnvs.map(env => {
        const reason = unknownPlatformReason(env.created_by_platform);
        return reason ? { ...env, cleanupSkipReason: reason } : env;
      }),
    });
    totalEnvironments += liveEnvs.length;
  }

  return { codebases: result, totalEnvironments, ghostsReconciled: totalGhosts };
}
