/**
 * Shared isolation business logic — list and cleanup merged.
 *
 * CLI and command-handler are thin formatting adapters over these functions.
 */
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../platforms/registry';
import * as isolationDb from '../db/isolation-environments';
import { reconcileGhosts } from '../services/cleanup/ghosts';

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
 * The codebases that have an active worktree, read without reconciling anything: the
 * merged sweep's inventory. The sweep decides first whether a codebase's repository is
 * there; a gone repository's records are its to report or release, never to retire
 * unreported. Containers are left out: the merged sweep acts on worktrees only.
 */
export async function listWorktreeCodebases(): Promise<EnvironmentCodebase[]> {
  const active = await isolationDb.listAllActiveWithCodebase();
  return extractCodebases(active.filter(env => env.provider === 'worktree'));
}

/**
 * List all active isolation environments, grouped by codebase.
 * Reconciles ghost entries (worktree missing on disk) before returning.
 */
export async function listEnvironments(): Promise<EnvironmentListData> {
  getRegisteredPlatformPolicies();
  const codebases = extractCodebases(await isolationDb.listAllActiveWithCodebase());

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
    totalGhosts += ghosts.size;
    const liveEnvs =
      ghosts.size > 0 ? await isolationDb.listByCodebaseWithAge(codebase.codebaseId) : envs;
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
