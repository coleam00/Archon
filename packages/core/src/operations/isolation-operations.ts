/**
 * The isolation operations: list every project's environments, clean up stale ones by age,
 * and clean up merged worktrees. Each is the implementation of its declaration in
 * `./operator-declarations`; the operator table (`./operator-operations`) holds them, and
 * every surface (CLI, HTTP, the OS cleanup timer through the CLI) reaches them through it.
 *
 * The sweeps over every project live here. What each candidate is judged by stays with its
 * owner: `cleanupMergedWorktrees` for a merged sweep, `checkRemoval` and `removeEnvironment`
 * for a stale worktree, `reapContainerEnvironments` for containers. Every result names a
 * project's remote with its credentials masked, since results leave core over HTTP.
 */
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { toRepoPath } from '@archon/git';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { z } from 'zod';
import { loadStoreSelection } from '../config/store-selection';
import * as isolationDb from '../db/isolation-environments';
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../platforms/registry';
import {
  listContainerEnvironments,
  reapContainerEnvironments,
} from '../services/cleanup/containers';
import { reconcileGhosts } from '../services/cleanup/ghosts';
import { getLog } from '../services/cleanup/log';
import { cleanupMergedWorktrees } from '../services/cleanup/merged-sweep';
import { removeEnvironment } from '../services/cleanup/remove-environment';
import {
  containerCleanupReportSchema,
  containerEnvSummarySchema,
  mergedCleanupOutcomeSchema,
  releasedFailedRunSchema,
} from '../services/cleanup/reports';
import { checkRemoval, sweepRemoteTips, type RemoteTipsReader } from '../services/cleanup/run-lock';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { operatorDeclarations } from './operator-declarations';

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/** A codebase that has active environments, as the sweeps name it. */
export interface EnvironmentCodebase {
  codebaseId: string;
  repositoryUrl: string | null;
  defaultCwd: string;
}

type EnvironmentWithAge = Awaited<ReturnType<typeof isolationDb.listByCodebaseWithAge>>[number];

export interface CodebaseEnvironments extends EnvironmentCodebase {
  environments: readonly (EnvironmentWithAge & { cleanupSkipReason?: string })[];
}

export interface EnvironmentListData {
  codebases: readonly CodebaseEnvironments[];
  totalEnvironments: number;
  ghostsReconciled: number;
}

/** Unique codebases of active-with-codebase rows, in the order they first appear. */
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

/** A project as every result names it: its remote masked, and its checkout path. */
const projectSchema = z.object({
  codebaseId: z.string(),
  repositoryUrl: z.string().nullable(),
  path: z.string(),
});
type Project = z.infer<typeof projectSchema>;

function projectOf(codebase: EnvironmentCodebase): Project {
  return {
    codebaseId: codebase.codebaseId,
    repositoryUrl:
      codebase.repositoryUrl === null ? null : maskRemoteCredentials(codebase.repositoryUrl),
    path: codebase.defaultCwd,
  };
}

/** Worktree listing and cleanup read the isolation records, which only the SQL store keeps. */
async function refuseFileStore(): Promise<void> {
  if ((await loadStoreSelection()) === 'files')
    throw new FileStoreUnsupportedError('Worktree listing and cleanup');
}

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

/**
 * The isolation operations refuse only an input that does not fit. A project or an
 * environment that could not be cleaned is reported in the result, not refused: the sweep
 * did the work it was asked to do.
 */
export const isolationRefusals = refusalSet({
  name: 'IsolationRefusal',
  schema: inputInvalidRefusalSchema,
  kinds: { input_invalid: 'invalid' },
  described: { invalid: 'The input does not fit the operation' },
});

// These read no injected deps; `object`, not `unknown`, so the table's deps stay the others'.
const operation = operationOver<object>();
const NO_REFUSALS = { set: isolationRefusals, codes: [] } as const;

// ---------------------------------------------------------------------------
// environments
// ---------------------------------------------------------------------------

export const listIsolationEnvironmentsResultSchema = z.object({
  /** Each project with active environments, and its environments. */
  projects: z.array(
    projectSchema.extend({
      environments: z.array(
        z.object({
          id: z.string(),
          branchName: z.string(),
          workflowId: z.string(),
          workflowType: z.string(),
          workingPath: z.string(),
          createdByPlatform: z.string().nullable(),
          daysSinceActivity: z.number(),
          /** Why a cleanup keeps this environment whatever else holds. */
          cleanupSkipReason: z.string().optional(),
        })
      ),
    })
  ),
  totalEnvironments: z.number(),
  /** Records whose worktree was missing on disk, retired while listing. */
  ghostsReconciled: z.number(),
  /** Container environments of folder projects, with the run that owns each. */
  containers: z.array(containerEnvSummarySchema),
});

/** Every project's active environments, after retiring records whose worktree is gone. */
const environments = operation(operatorDeclarations.environments, {
  input: z.strictObject({}),
  result: listIsolationEnvironmentsResultSchema,
  refusals: NO_REFUSALS,
  run: async () => {
    await refuseFileStore();
    const listed = await listEnvironments();
    return {
      ok: true,
      result: {
        projects: listed.codebases.map(codebase => ({
          ...projectOf(codebase),
          environments: codebase.environments.map(env => ({
            id: env.id,
            branchName: env.branch_name,
            workflowId: env.workflow_id,
            workflowType: env.workflow_type,
            workingPath: env.working_path,
            createdByPlatform: env.created_by_platform,
            daysSinceActivity: env.days_since_activity,
            ...(env.cleanupSkipReason === undefined
              ? {}
              : { cleanupSkipReason: env.cleanupSkipReason }),
          })),
        })),
        totalEnvironments: listed.totalEnvironments,
        ghostsReconciled: listed.ghostsReconciled,
        containers: [...(await listContainerEnvironments())],
      },
    };
  },
});

// ---------------------------------------------------------------------------
// cleanupStale
// ---------------------------------------------------------------------------

const staleTarget = {
  envId: z.string(),
  codebaseId: z.string(),
  branchName: z.string(),
  workingPath: z.string(),
  /** What the removal warned about, such as a branch it could not delete. */
  warnings: z.array(z.string()),
};

/** What happened to one stale worktree. */
export const staleWorktreeCleanupSchema = z.discriminatedUnion('outcome', [
  z.object({
    ...staleTarget,
    outcome: z.literal('cleaned'),
    /** The failed run whose lock the age released, when one held it. */
    released: releasedFailedRunSchema.optional(),
  }),
  z.object({ ...staleTarget, outcome: z.literal('skipped'), reason: z.string() }),
  z.object({ ...staleTarget, outcome: z.literal('failed'), reason: z.string() }),
]);
export type StaleWorktreeCleanup = z.infer<typeof staleWorktreeCleanupSchema>;

export const cleanupStaleResultSchema = z.object({
  days: z.number(),
  /** What listing before the sweep did: ghosts retired, and records kept for their platform. */
  reconciliation: z.object({
    ghostsReconciled: z.number(),
    unknownPlatform: z.array(z.object({ branchName: z.string(), reason: z.string() })),
  }),
  worktrees: z.object({
    environments: z.array(staleWorktreeCleanupSchema),
    cleaned: z.number(),
    skipped: z.number(),
    failed: z.number(),
  }),
  containers: containerCleanupReportSchema,
});
export type CleanupStaleResult = z.infer<typeof cleanupStaleResultSchema>;

type StaleEnvironment = Awaited<ReturnType<typeof isolationDb.findStaleEnvironments>>[number];

/**
 * Decide and remove one stale worktree through the owners the server's stale sweep uses
 * (checkRemoval, removeEnvironment and its typed outcome), so the two sweeps cannot disagree
 * on what may be removed or how a result counts. A failure is this environment's alone.
 */
async function cleanupStaleWorktree(
  env: StaleEnvironment,
  days: number,
  remoteTips: RemoteTipsReader
): Promise<StaleWorktreeCleanup> {
  const target = {
    envId: env.id,
    codebaseId: env.codebase_id,
    branchName: env.branch_name,
    workingPath: env.working_path,
  };
  try {
    const check = await checkRemoval(env, toRepoPath(env.codebase_default_cwd), {
      kind: 'stale',
      staleDays: days,
      remoteTips,
    });
    if (check.blocker) {
      getLog().info({ envId: env.id, reason: check.blocker.reason }, 'skip_stale_blocked');
      return { ...target, warnings: [], outcome: 'skipped', reason: check.blocker.display };
    }
    const { outcome, warnings } = await removeEnvironment(env, { release: check.release });
    switch (outcome.kind) {
      case 'removed':
        return {
          ...target,
          warnings,
          outcome: 'cleaned',
          ...(check.released ? { released: check.released } : {}),
        };
      case 'refused':
      case 'held':
        return { ...target, warnings, outcome: 'skipped', reason: outcome.reason };
      case 'incomplete':
        return { ...target, warnings, outcome: 'failed', reason: outcome.reason };
      default: {
        const unhandled: never = outcome;
        throw new Error(`unhandled removal outcome ${JSON.stringify(unhandled)}`);
      }
    }
  } catch (error) {
    const err = error as Error;
    getLog().warn({ err, envId: env.id, path: env.working_path }, 'stale_cleanup_failed');
    return { ...target, warnings: [], outcome: 'failed', reason: err.message };
  }
}

/**
 * Remove worktrees inactive for `days` or more and containers created that long ago.
 * Candidates come from findStaleEnvironments(days), which differs from the server sweep's
 * selection; each is then decided and removed by the same owners (cleanupStaleWorktree).
 * The listing first retires ghosts and names the records kept for an unknown platform.
 */
export async function sweepStaleCleanup(days: number): Promise<CleanupStaleResult> {
  const listed = await listEnvironments();
  const unknownPlatform = listed.codebases.flatMap(codebase =>
    codebase.environments.flatMap(env =>
      env.cleanupSkipReason === undefined
        ? []
        : [{ branchName: env.branch_name, reason: env.cleanupSkipReason }]
    )
  );

  const stale = (await isolationDb.findStaleEnvironments(days)).filter(
    env => env.provider === 'worktree'
  );
  const remoteTips = sweepRemoteTips();
  const environments: StaleWorktreeCleanup[] = [];
  for (const env of stale) environments.push(await cleanupStaleWorktree(env, days, remoteTips));
  const count = (outcome: StaleWorktreeCleanup['outcome']): number =>
    environments.filter(env => env.outcome === outcome).length;

  return {
    days,
    reconciliation: { ghostsReconciled: listed.ghostsReconciled, unknownPlatform },
    worktrees: {
      environments,
      cleaned: count('cleaned'),
      skipped: count('skipped'),
      failed: count('failed'),
    },
    // A paused run's container is awaited state, never reaped.
    containers: await reapContainerEnvironments(days),
  };
}

/** Remove eligible worktrees and containers by age. */
const cleanupStale = operation(operatorDeclarations.cleanupStale, {
  input: z.strictObject({ days: z.number().int().min(0) }),
  result: cleanupStaleResultSchema,
  refusals: NO_REFUSALS,
  run: async (_deps, { days }) => {
    await refuseFileStore();
    return { ok: true, result: await sweepStaleCleanup(days) };
  },
});

// ---------------------------------------------------------------------------
// cleanupMerged
// ---------------------------------------------------------------------------

/** One project's merged cleanup: its outcome, or the error that stopped its sweep. */
export const mergedCleanupProjectSchema = z.intersection(
  projectSchema,
  z.union([mergedCleanupOutcomeSchema, z.object({ kind: z.literal('failed'), error: z.string() })])
);
export type MergedCleanupProject = z.infer<typeof mergedCleanupProjectSchema>;

const totalsSchema = z.object({
  cleaned: z.number(),
  skipped: z.number(),
  failed: z.number(),
  /** Records of a gone repository left as they were: nothing checked them. */
  notChecked: z.number(),
});
type MergedCleanupTotals = z.infer<typeof totalsSchema>;

export const cleanupMergedResultSchema = z.object({
  projects: z.array(mergedCleanupProjectSchema),
  totals: totalsSchema,
});
export type CleanupMergedResult = z.infer<typeof cleanupMergedResultSchema>;

/** How one project's report counts toward the totals. */
function mergedCleanupCounts(report: MergedCleanupProject): MergedCleanupTotals {
  switch (report.kind) {
    case 'failed':
      return { cleaned: 0, skipped: 0, failed: 1, notChecked: 0 };
    case 'swept':
      return {
        cleaned: report.result.removed.length,
        skipped: report.result.skipped.length,
        failed: report.result.errors.length,
        notChecked: 0,
      };
    case 'repository-gone': {
      if (!report.released) {
        return { cleaned: 0, skipped: 0, failed: 0, notChecked: report.environments.length };
      }
      const count = (...kinds: string[]): number =>
        report.releases.filter(release => kinds.includes(release.kind)).length;
      return {
        cleaned: count('released'),
        skipped: count('held', 'refused'),
        failed: count('failed'),
        notChecked: 0,
      };
    }
  }
}

/**
 * Sweep every project with an active worktree for merged worktrees, one after another. A
 * project whose sweep throws is reported as failed and the next one still runs. A gone
 * repository's records are released only on `releaseGone`: code cannot tell a deleted
 * repository from an unmounted disk.
 */
export async function sweepMergedCleanup(options: {
  includeClosed?: boolean;
  releaseGone?: boolean;
}): Promise<CleanupMergedResult> {
  // Read-only: the sweep, not the listing's ghost reconciliation, owns a record whose
  // repository is gone.
  const codebases = await listWorktreeCodebases();
  const projects: MergedCleanupProject[] = [];
  for (const codebase of codebases) {
    const project = projectOf(codebase);
    try {
      projects.push({
        ...project,
        ...(await cleanupMergedWorktrees(codebase.codebaseId, codebase.defaultCwd, options)),
      });
    } catch (error) {
      const err = error as Error;
      getLog().warn({ err, codebaseId: codebase.codebaseId }, 'merged_cleanup_failed');
      projects.push({ ...project, kind: 'failed', error: err.message });
    }
  }
  const totals: MergedCleanupTotals = { cleaned: 0, skipped: 0, failed: 0, notChecked: 0 };
  for (const project of projects) {
    const counts = mergedCleanupCounts(project);
    for (const key of ['cleaned', 'skipped', 'failed', 'notChecked'] as const)
      totals[key] += counts[key];
  }
  return { projects, totals };
}

/** Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote. */
const cleanupMerged = operation(operatorDeclarations.cleanupMerged, {
  input: z.strictObject({
    /** Also remove worktrees covered by closed pull requests. */
    includeClosed: z.boolean().optional(),
    /** Release the records of a project whose checkout is gone. */
    releaseGone: z.boolean().optional(),
  }),
  result: cleanupMergedResultSchema,
  refusals: NO_REFUSALS,
  run: async (_deps, { includeClosed = false, releaseGone = false }) => {
    await refuseFileStore();
    return { ok: true, result: await sweepMergedCleanup({ includeClosed, releaseGone }) };
  },
});

/** The isolation operations; each is an entry on the operator table. */
export const isolationOperationEntries = { environments, cleanupStale, cleanupMerged } as const;
