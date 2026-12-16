/**
 * The isolation operations: list every project's environments, clean up stale ones by age,
 * clean up merged worktrees, and complete one named branch. Each is the implementation of its
 * declaration in `./operator-declarations`; the operator table (`./operator-operations`)
 * holds them, and every surface (CLI, HTTP, chat, the OS cleanup timer through the CLI)
 * reaches them through it.
 *
 * The sweeps over every project live here. What each candidate is judged by stays with its
 * owner: `cleanupMergedWorktrees` for a merged sweep, `checkRemoval` and `removeEnvironment`
 * for a stale worktree, `reapContainerEnvironments` for containers, and
 * `readCompletionBlockers` and `removeEnvironment` for a completed branch. Every result names
 * a project's remote with its credentials masked, since results leave core over HTTP.
 */
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { toRepoPath } from '@archon/git';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { z } from 'zod';
import { loadStoreSelection } from '../config/store-selection';
import { getCodebase } from '../db/codebases';
import * as isolationDb from '../db/isolation-environments';
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../platforms/registry';
import {
  listContainerEnvironments,
  reapContainerEnvironments,
} from '../services/cleanup/containers';
import { checkoutExists } from '../services/cleanup/checkout-presence';
import {
  completionBlockerSchema,
  readCompletionBlockers,
  type CompletionBlocker,
  type CompletionEnvironment,
} from '../services/cleanup/completion-checks';
import { reconcileGhosts } from '../services/cleanup/ghosts';
import { getLog } from '../services/cleanup/log';
import { cleanupMergedWorktrees } from '../services/cleanup/merged-sweep';
import {
  removeEnvironment,
  type RemoveEnvironmentResult,
} from '../services/cleanup/remove-environment';
import { keptGoneCheckouts } from '../services/cleanup/repository-gone';
import {
  containerCleanupReportSchema,
  containerEnvSummarySchema,
  keptGoneCheckoutsSchema,
  mergedCleanupOutcomeSchema,
  releasedFailedRunSchema,
} from '../services/cleanup/reports';
import { checkRemoval, sweepRemoteTips, type RemoteTipsReader } from '../services/cleanup/run-lock';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { notPermittedRefusalSchema } from './run-authorization';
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
 * Every project's active environments, read only: a record whose worktree directory is gone
 * is listed as it is. Retiring it is a cleanup's to do (the stale sweep, or the merged sweep,
 * which releases a gone repository's records only on `releaseGone`); a listing that retired
 * it could erase a record of an unmounted disk from the report that would release it.
 */
export async function listEnvironments(): Promise<CodebaseEnvironments[]> {
  getRegisteredPlatformPolicies();
  const codebases = extractCodebases(await isolationDb.listAllActiveWithCodebase());
  const listed: CodebaseEnvironments[] = [];
  // One read per codebase: listAllActiveWithCodebase() has no days_since_activity.
  for (const codebase of codebases) {
    const envs = await isolationDb.listByCodebaseWithAge(codebase.codebaseId);
    if (envs.length === 0) continue;
    listed.push({
      ...codebase,
      environments: envs.map(env => {
        const reason = unknownPlatformReason(env.created_by_platform);
        return reason ? { ...env, cleanupSkipReason: reason } : env;
      }),
    });
  }
  return listed;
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
 * The isolation operations refuse an input that does not fit, and the table refuses a cleanup
 * or a completion by a caller who may not remove worktrees. A sweep reports a project or an
 * environment it could not clean in its result, not as a refusal: it did the work it was
 * asked to do. A completion names one branch, so whatever keeps that branch is a refusal.
 */
export const isolationRefusalSchema = z.discriminatedUnion('code', [
  /** Only the operator or an admin may remove worktrees. */
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  /** No active environment has the branch. */
  z.object({ code: z.literal('unknown_branch'), message: z.string() }),
  /** Several projects' active environments have the branch. */
  z.object({ code: z.literal('branch_ambiguous'), message: z.string() }),
  /** The branch's environment is a container, not a worktree. */
  z.object({ code: z.literal('not_a_worktree'), message: z.string() }),
  /** The completion checks, or a holder, keep the branch; `force` overrides every one. */
  z.object({
    code: z.literal('completion_blocked'),
    message: z.string(),
    blockers: z.array(completionBlockerSchema),
  }),
  /** The removal is not this caller's to make, forced or not (an unregistered platform). */
  z.object({ code: z.literal('not_removable'), message: z.string() }),
  /** The removal left part of the checkout behind; the message says what was done. */
  z.object({ code: z.literal('removal_incomplete'), message: z.string() }),
]);
export type IsolationRefusal = z.infer<typeof isolationRefusalSchema>;

export const isolationRefusals = refusalSet({
  name: 'IsolationRefusal',
  schema: isolationRefusalSchema,
  kinds: {
    not_permitted: 'forbidden',
    input_invalid: 'invalid',
    unknown_branch: 'unknown',
    branch_ambiguous: 'conflict',
    not_a_worktree: 'invalid',
    completion_blocked: 'conflict',
    not_removable: 'conflict',
    removal_incomplete: 'failed',
  },
  described: {
    forbidden: 'Only the operator or an admin can complete a branch or clean up worktrees',
    invalid: 'The input does not fit the operation, or the branch is not a worktree',
    unknown: 'No active environment has the branch',
    conflict:
      'The branch is ambiguous, its completion checks or a holder keep it, or it is not removable',
    failed: 'The removal did not finish; the refusal says what was already done',
  },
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
  /** Container environments of folder projects, with the run that owns each. */
  containers: z.array(containerEnvSummarySchema),
});

/** Every project's active environments and the container environments, read only. */
const isolationList = operation(operatorDeclarations.isolationList, {
  input: z.strictObject({}),
  result: listIsolationEnvironmentsResultSchema,
  refusals: NO_REFUSALS,
  run: async () => {
    await refuseFileStore();
    const listed = await listEnvironments();
    return {
      ok: true,
      result: {
        projects: listed.map(codebase => ({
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
        totalEnvironments: listed.reduce(
          (total, codebase) => total + codebase.environments.length,
          0
        ),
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

/**
 * One project's stale cleanup: what reconciling its records did (ghosts retired, records
 * kept for an unregistered platform), its stale worktrees and its containers.
 * `repositoryGone` holds the worktree records of a project whose checkout is missing: age
 * says nothing about whether a disk is unplugged, so they are kept, with the reason and the
 * merged cleanup call that releases them. `error` names the step that stopped the
 * project's pass; what is reported beside it was done. The next project is swept either way.
 */
export const staleCleanupProjectSchema = projectSchema.extend({
  repositoryGone: keptGoneCheckoutsSchema.optional(),
  ghostsReconciled: z.number(),
  unknownPlatform: z.array(z.object({ branchName: z.string(), reason: z.string() })),
  worktrees: z.array(staleWorktreeCleanupSchema),
  containers: containerCleanupReportSchema,
  error: z.string().optional(),
});
export type StaleCleanupProject = z.infer<typeof staleCleanupProjectSchema>;

export const cleanupStaleResultSchema = z.object({
  days: z.number(),
  projects: z.array(staleCleanupProjectSchema),
  /**
   * Worktrees and containers over every project. `failed` also counts each project whose
   * pass stopped; `notChecked` counts the records of projects whose checkout is missing.
   */
  totals: z.object({
    cleaned: z.number(),
    skipped: z.number(),
    failed: z.number(),
    notChecked: z.number(),
  }),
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
 * Reconcile one project's records into its report. A project whose checkout is missing is
 * not reconciled: its worktree records are kept in `repositoryGone`, as the merged sweep
 * reports a gone repository. Otherwise its ghosts (worktrees missing on disk that nothing
 * holds) are retired, and the records kept for an unregistered platform are named.
 */
async function reconcileProject(
  codebase: EnvironmentCodebase,
  report: StaleCleanupProject
): Promise<'present' | 'gone'> {
  const envs = await isolationDb.listByCodebaseWithAge(codebase.codebaseId);
  if (!(await checkoutExists(codebase.defaultCwd))) {
    getLog().warn(
      { codebaseId: codebase.codebaseId, repoPath: codebase.defaultCwd },
      'isolation.stale_cleanup_repository_gone'
    );
    report.repositoryGone = keptGoneCheckouts(
      codebase.defaultCwd,
      envs.filter(env => env.provider === 'worktree')
    );
    return 'gone';
  }
  const ghosts = await reconcileGhosts(envs);
  report.ghostsReconciled = ghosts.size;
  report.unknownPlatform = envs.flatMap(env => {
    const reason = ghosts.has(env.id) ? undefined : unknownPlatformReason(env.created_by_platform);
    return reason === undefined ? [] : [{ branchName: env.branch_name, reason }];
  });
  return 'present';
}

/** Record the step that stopped a project's pass, beside what it already did. */
function stopProject(codebase: EnvironmentCodebase, report: StaleCleanupProject, error: unknown) {
  const err = error as Error;
  getLog().warn({ err, codebaseId: codebase.codebaseId }, 'stale_cleanup_project_failed');
  report.error = err.message;
}

/**
 * Remove worktrees inactive for `days` or more and containers created that long ago, project
 * by project. Every project is reconciled first, then the candidates are read, so a retired
 * ghost is not one. Candidates come from findStaleEnvironments(days), which differs from the
 * server sweep's selection; each is decided and removed by the same owners
 * (cleanupStaleWorktree). The worktrees of a project whose checkout is missing are not
 * candidates; its containers still are. A project whose reconciliation or container reap
 * throws keeps what it did in its report, with the error, and the next project is swept.
 */
export async function sweepStaleCleanup(days: number): Promise<CleanupStaleResult> {
  getRegisteredPlatformPolicies();
  const codebases = extractCodebases(await isolationDb.listAllActiveWithCodebase());
  const reports = codebases.map(
    (codebase): StaleCleanupProject => ({
      ...projectOf(codebase),
      ghostsReconciled: 0,
      unknownPlatform: [],
      worktrees: [],
      containers: { removed: [], skipped: [], errors: [] },
    })
  );
  const checkouts: ('present' | 'gone' | 'stopped')[] = [];
  for (const [index, codebase] of codebases.entries()) {
    const report = reports[index] as StaleCleanupProject;
    checkouts.push(
      await reconcileProject(codebase, report).catch((error: unknown) => {
        stopProject(codebase, report, error);
        return 'stopped' as const;
      })
    );
  }

  const stale = (await isolationDb.findStaleEnvironments(days)).filter(
    env => env.provider === 'worktree'
  );
  const remoteTips = sweepRemoteTips();
  for (const [index, codebase] of codebases.entries()) {
    const checkout = checkouts[index];
    if (checkout === 'stopped') continue;
    const report = reports[index] as StaleCleanupProject;
    const candidates =
      checkout === 'present' ? stale.filter(env => env.codebase_id === codebase.codebaseId) : [];
    await sweepStaleProject(codebase, report, { candidates, days, remoteTips });
  }
  return { days, projects: reports, totals: staleTotals(reports) };
}

/**
 * Remove one reconciled project's stale worktree candidates and reap its containers. A throw
 * stops the project, beside what it already did.
 */
async function sweepStaleProject(
  codebase: EnvironmentCodebase,
  report: StaleCleanupProject,
  sweep: { candidates: StaleEnvironment[]; days: number; remoteTips: RemoteTipsReader }
): Promise<void> {
  try {
    for (const env of sweep.candidates)
      report.worktrees.push(await cleanupStaleWorktree(env, sweep.days, sweep.remoteTips));
    // A paused run's container is awaited state, never reaped.
    report.containers = await reapContainerEnvironments(sweep.days, codebase.codebaseId);
  } catch (error) {
    stopProject(codebase, report, error);
  }
}

/** Worktrees and containers over every project; a stopped project counts as one failure. */
function staleTotals(reports: readonly StaleCleanupProject[]): CleanupStaleResult['totals'] {
  const totals = { cleaned: 0, skipped: 0, failed: 0, notChecked: 0 };
  for (const report of reports) {
    for (const env of report.worktrees) totals[env.outcome] += 1;
    totals.cleaned += report.containers.removed.length;
    totals.skipped += report.containers.skipped.length;
    totals.failed += report.containers.errors.length + (report.error === undefined ? 0 : 1);
    totals.notChecked += report.repositoryGone?.environments.length ?? 0;
  }
  return totals;
}

/** Remove eligible worktrees and containers by age. */
const isolationCleanupStale = operation(operatorDeclarations.isolationCleanupStale, {
  input: z.strictObject({
    days: z
      .number()
      .int()
      .min(0)
      .describe(
        'Remove worktrees inactive for this many days or more, and containers created that long ago'
      ),
  }),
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
const isolationCleanupMerged = operation(operatorDeclarations.isolationCleanupMerged, {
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

// ---------------------------------------------------------------------------
// complete
// ---------------------------------------------------------------------------

export const completeBranchResultSchema = z.object({
  branch: z.string(),
  codebaseId: z.string(),
  workingPath: z.string(),
  /** Whether the local branch was deleted; null when deletion was not attempted. */
  branchDeleted: z.boolean().nullable(),
  /** What the removal warned about, such as the remote branch it kept. */
  warnings: z.array(z.string()),
  /** What the checks let through and why, such as a missing remote branch already on base. */
  notes: z.array(z.string()),
});
export type CompleteBranchResult = z.infer<typeof completeBranchResultSchema>;

type CompleteBranchOutcome =
  | { ok: true; result: CompleteBranchResult }
  | { ok: false; refusal: Exclude<IsolationRefusal, { code: 'not_permitted' | 'input_invalid' }> };

/**
 * The one active worktree environment of `branch`, over every project. A codebase that is
 * gone takes its environments with it (the foreign key cascades), so a missing codebase is a
 * branch with no environment.
 */
async function resolveCompletionEnvironment(
  branch: string
): Promise<CompletionEnvironment | Extract<CompleteBranchOutcome, { ok: false }>> {
  const matches = (await isolationDb.listActive()).filter(env => env.branch_name === branch);
  const unknown = isolationRefusals.refuse({
    code: 'unknown_branch',
    message: `No active environment has branch ${branch}`,
  });
  if (matches.length > 1)
    return isolationRefusals.refuse({
      code: 'branch_ambiguous',
      message: `Multiple active environments have branch ${branch}; refusing ambiguous deletion`,
    });
  const selected = matches[0];
  if (!selected) return unknown;
  if (selected.provider !== 'worktree')
    return isolationRefusals.refuse({
      code: 'not_a_worktree',
      message: `Branch ${branch} is a ${selected.provider} environment, not a worktree`,
    });
  const codebase = await getCodebase(selected.codebase_id);
  if (!codebase) return unknown;
  return { ...selected, codebase_default_cwd: codebase.default_cwd };
}

function blocked(branch: string, blockers: CompletionBlocker[]): CompleteBranchOutcome {
  return isolationRefusals.refuse({
    code: 'completion_blocked',
    message: [
      `Completing ${branch} is blocked:`,
      ...blockers.map(blocker => `- ${blocker.message}`),
      'Pass force (--force) to remove anyway.',
    ].join('\n'),
    blockers,
  });
}

/** What an incomplete removal already did, for the operator who retries it. */
function incompleteMessage(branch: string, removal: RemoveEnvironmentResult): string {
  const worktree = removal.worktreeRemoved
    ? 'its worktree was removed but the directory is not clean'
    : 'its worktree was not removed';
  const localBranch = `its local branch was ${{ true: 'deleted', false: 'not deleted', null: 'not attempted' }[String(removal.branchDeleted)]}`;
  const warnings = removal.warnings.length > 0 ? ` Warnings: ${removal.warnings.join('; ')}.` : '';
  return `Completing ${branch} did not finish: ${worktree}, and ${localBranch}. Its registration stays active; completing it again finishes the removal.${warnings}`;
}

/**
 * Complete one branch: find its worktree, refuse what the completion checks find unless
 * `force`, and remove its worktree and local branch through `removeEnvironment`. `force`
 * skips the checks and overrides uncommitted work and holders; ownership checks still apply.
 * The remote branch is kept. A removal that throws stays a throw.
 */
export async function completeBranch(input: {
  branch: string;
  force?: true;
}): Promise<CompleteBranchOutcome> {
  const { branch } = input;
  const force = input.force === true;
  const env = await resolveCompletionEnvironment(branch);
  if ('ok' in env) return env;

  const check = force ? { blockers: [], notes: [] } : await readCompletionBlockers(env);
  if (check.blockers.length > 0) return blocked(branch, check.blockers);

  const removal = await removeEnvironment(env, {
    discardUncommittedWork: force,
    overrideHolders: force,
    deleteRemoteBranch: true,
  });
  const { outcome } = removal;
  switch (outcome.kind) {
    case 'removed':
      return {
        ok: true,
        result: {
          branch,
          codebaseId: env.codebase_id,
          workingPath: env.working_path,
          branchDeleted: removal.branchDeleted,
          warnings: removal.warnings,
          notes: check.notes,
        },
      };
    case 'held':
      return blocked(branch, [{ reason: 'held', message: outcome.reason }]);
    case 'refused':
      if (outcome.reason === 'has uncommitted changes')
        return blocked(branch, [{ reason: 'uncommitted_work', message: outcome.reason }]);
      if (outcome.reason === 'already destroyed')
        return isolationRefusals.refuse({
          code: 'unknown_branch',
          message: `Branch ${branch}'s environment is gone`,
        });
      return isolationRefusals.refuse({
        code: 'not_removable',
        message: `Branch ${branch} kept: ${outcome.reason}`,
      });
    case 'incomplete':
      return isolationRefusals.refuse({
        code: 'removal_incomplete',
        message: incompleteMessage(branch, removal),
      });
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled removal outcome ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Remove a branch's worktree and local branch, keeping its remote branch. */
const isolationComplete = operation(operatorDeclarations.isolationComplete, {
  input: z.strictObject({
    branch: z.string().min(1).describe('The branch whose worktree and local branch to remove'),
    force: z
      .literal(true)
      .optional()
      .describe('Remove even when the completion checks or a holder refuse it'),
  }),
  result: completeBranchResultSchema,
  refusals: {
    set: isolationRefusals,
    codes: [
      'unknown_branch',
      'branch_ambiguous',
      'not_a_worktree',
      'completion_blocked',
      'not_removable',
      'removal_incomplete',
    ],
  },
  run: async (_deps, input) => {
    await refuseFileStore();
    return completeBranch(input);
  },
});

/** The isolation operations; each is an entry on the operator table. */
export const isolationOperationEntries = {
  isolationList,
  isolationCleanupStale,
  isolationCleanupMerged,
  isolationComplete,
} as const;
