/**
 * The isolation operations: list every project's environments, clean up stale ones by age,
 * clean up merged worktrees, and complete one named branch. Each is the implementation of its
 * declaration in `./operator-declarations`; the operator table (`./operator-operations`)
 * holds them, and every surface (CLI, HTTP, chat, the OS cleanup timer through the CLI)
 * reaches them through it.
 *
 * The sweeps over every project live here. What each candidate is judged by stays with its
 * owner: `cleanupMergedWorktrees` for a merged sweep, `judgeSweptBranch`, `judgeStaleness`,
 * `checkRemoval` and `removeEnvironment` for a stale worktree, `reapContainerEnvironments` for
 * containers, and `completeBranch` (`./isolation-complete`) for a completed branch. Every
 * result names a project's remote with its credentials masked, since results leave core over
 * HTTP.
 */
import { maskRemoteCredentials } from '@archon/paths/git-remote';
import { toRepoPath } from '@archon/git';
import { FileStoreUnsupportedError } from '@archon/workflows/file-store';
import { z } from 'zod';
import { loadStoreSelection } from '../config/store-selection';
import * as isolationDb from '../db/isolation-environments';
import { getRegisteredPlatformPolicies, unknownPlatformReason } from '../platforms/registry';
import { branchPullRequestReads } from '../services/branch-pull-requests';
import {
  listContainerEnvironments,
  reapContainerEnvironments,
} from '../services/cleanup/containers';
import { checkoutExists } from '../services/cleanup/checkout-presence';
import { completionBlockerSchema } from '../services/cleanup/completion-checks';
import { reconcileGhosts } from '../services/cleanup/ghosts';
import { getLog } from '../services/cleanup/log';
import { cleanupMergedWorktrees } from '../services/cleanup/merged-sweep';
import { removeEnvironment } from '../services/cleanup/remove-environment';
import { keptGoneCheckouts } from '../services/cleanup/repository-gone';
import {
  containerCleanupReportSchema,
  containerEnvSummarySchema,
  keptGoneCheckoutsSchema,
  mergedCleanupOutcomeSchema,
  releasedFailedRunSchema,
} from '../services/cleanup/reports';
import { checkRemoval, sweepRemoteTips } from '../services/cleanup/run-lock';
import {
  judgeStaleness,
  judgeSweptBranch,
  type SweepReads,
} from '../services/cleanup/stale-verdict';
import { cleanupFailureMessage } from '../services/cleanup/unverified-checkout';
import {
  assertAbsoluteDefaultCwd,
  relativePathProblem,
  storedCheckoutProblemSchema,
  type StoredCheckoutProblem,
} from '../utils/codebase-path';
import { completeBranch, completeBranchResultSchema } from './isolation-complete';
import { inputInvalidRefusalSchema, operationOver, refusalSet } from './operation';
import { notPermittedRefusalSchema, notPermittedRefusals } from './run-authorization';
import { operatorDeclarations } from './operator-declarations';

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

/** A codebase that has active environments, as the sweeps name it. */
export interface EnvironmentCodebase {
  codebaseId: string;
  name: string;
  repositoryUrl: string | null;
  /** As stored, so it can be relative: a sweep checks it before it uses the checkout. */
  defaultCwd: string;
}

type EnvironmentWithAge = Awaited<ReturnType<typeof isolationDb.listByCodebaseWithAge>>[number];

export interface CodebaseEnvironments extends EnvironmentCodebase {
  /** Why the stored path cannot be used; absent when it is absolute. */
  problem?: StoredCheckoutProblem;
  environments: readonly (EnvironmentWithAge & { cleanupSkipReason?: string })[];
}

/** Unique codebases of active-with-codebase rows, in the order they first appear. */
function extractCodebases(
  allEnvs: readonly {
    codebase_id: string;
    codebase_name: string;
    codebase_repository_url: string | null;
    codebase_default_cwd: string;
  }[]
): EnvironmentCodebase[] {
  const map = new Map<string, EnvironmentCodebase>();
  for (const env of allEnvs) {
    if (!map.has(env.codebase_id)) {
      map.set(env.codebase_id, {
        codebaseId: env.codebase_id,
        name: env.codebase_name,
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
 * Every project's active environments but its containers, which `listContainerEnvironments`
 * lists with the run that owns each. Read only: a record whose worktree directory is gone
 * is listed as it is. Retiring it is a cleanup's to do (the stale sweep, or the merged sweep,
 * which releases a gone repository's records only on `releaseGone`); a listing that retired
 * it could erase a record of an unmounted disk from the report that would release it.
 * A project whose stored path is relative is listed with its `problem`, also when containers
 * are all it has, since cleanup leaves those alone for that reason too. Checkouts are not
 * read, so one that cannot be read never stops the listing.
 */
export async function listEnvironments(): Promise<CodebaseEnvironments[]> {
  getRegisteredPlatformPolicies();
  const codebases = extractCodebases(await isolationDb.listAllActiveWithCodebase());
  const listed: CodebaseEnvironments[] = [];
  // One read per codebase: listAllActiveWithCodebase() has no days_since_activity.
  for (const codebase of codebases) {
    const envs = (await isolationDb.listByCodebaseWithAge(codebase.codebaseId)).filter(
      env => env.provider !== 'container'
    );
    const problem = relativePathProblem(codebase.defaultCwd, codebase.name);
    if (envs.length === 0 && !problem) continue;
    listed.push({
      ...codebase,
      ...(problem ? { problem } : {}),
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
  notPermittedRefusalSchema,
  inputInvalidRefusalSchema,
  z.object({ code: z.literal('unknown_branch'), message: z.string() }),
  z.object({ code: z.literal('branch_ambiguous'), message: z.string() }),
  z.object({ code: z.literal('not_a_worktree'), message: z.string() }),
  z.object({
    code: z.literal('completion_blocked'),
    message: z.string(),
    blockers: z.array(completionBlockerSchema),
  }),
  z.object({ code: z.literal('not_removable'), message: z.string() }),
  z.object({ code: z.literal('removal_incomplete'), message: z.string() }),
]);
export type IsolationRefusal = z.infer<typeof isolationRefusalSchema>;

export const isolationRefusals = refusalSet({
  name: 'IsolationRefusal',
  schema: isolationRefusalSchema,
  byCode: {
    ...notPermittedRefusals,
    unknown_branch: {
      kind: 'unknown',
      meaning: 'No active environment has this branch.',
    },
    branch_ambiguous: {
      kind: 'conflict',
      meaning:
        'Several active environments have this branch, so which one is meant is not known. Nothing was removed.',
    },
    not_a_worktree: {
      kind: 'invalid',
      meaning:
        "The branch's environment is not a worktree but, for example, a container. Nothing was removed.",
    },
    completion_blocked: {
      kind: 'conflict',
      meaning:
        'The completion checks, or something that holds the checkout, keep the branch. blockers lists each reason; force overrides them all.',
    },
    not_removable: {
      kind: 'conflict',
      meaning:
        "The worktree is not this install's to remove, with or without force: its ownership cannot be proved, or a platform that is not registered here created it. The message says which.",
    },
    removal_incomplete: {
      kind: 'failed',
      meaning:
        'The removal stopped part way. The message says what was removed and what stays; once that is cleared, completing the branch again finishes it.',
    },
  },
});

// These read no injected deps; `object`, not `unknown`, so the table's deps stay the others'.
const operation = operationOver<object>();
const NO_REFUSALS = { set: isolationRefusals, codes: [] } as const;

// ---------------------------------------------------------------------------
// environments
// ---------------------------------------------------------------------------

export const listIsolationEnvironmentsResultSchema = z.object({
  /**
   * Each project with active environments other than containers, and those environments; also
   * each project with a `problem` whose only environments are containers, with none.
   */
  projects: z.array(
    projectSchema.extend({
      /** Why every cleanup leaves this project alone until it is repaired. */
      problem: storedCheckoutProblemSchema.optional(),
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
          ...(codebase.problem === undefined ? {} : { problem: codebase.problem }),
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
 * merged cleanup call that releases them. `error` says what stopped the project's pass; what
 * is reported beside it was done. A relative stored path stops it before anything is done, and
 * its `error` names the repair. The next project is swept either way.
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
 * Decide and remove one worktree by age through the owners the server's stale sweep uses
 * (judgeSweptBranch and judgeStaleness, then checkRemoval, then removeEnvironment and its
 * typed outcome), so this keeps what that sweep keeps at the same age. A merged branch gives
 * no extra right here: it still has to be old. A failure is this environment's alone.
 */
async function cleanupStaleWorktree(
  env: StaleEnvironment,
  checkout: string,
  { days, reads }: { days: number; reads: SweepReads }
): Promise<StaleWorktreeCleanup> {
  const target = {
    envId: env.id,
    codebaseId: env.codebase_id,
    branchName: env.branch_name,
    workingPath: env.working_path,
  };
  try {
    const repoPath = toRepoPath(checkout);
    const verdict = await judgeSweptBranch(env, repoPath, reads);
    const staleness = await judgeStaleness(env, verdict, days);
    if (staleness.kind !== 'stale') {
      getLog().info({ envId: env.id, reason: staleness.reason }, 'skip_not_stale');
      return { ...target, warnings: [], outcome: 'skipped', reason: staleness.reason };
    }
    const check = await checkRemoval(env, repoPath, {
      kind: 'stale',
      staleDays: days,
      remoteTips: reads.remoteTips,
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
    const reason = await cleanupFailureMessage(env, checkout, err);
    return { ...target, warnings: [], outcome: 'failed', reason };
  }
}

/**
 * Reconcile one project's records into its report. Throws on a relative stored path, before
 * any record is judged against it. A project whose checkout is missing is not reconciled: its
 * worktree records are kept in `repositoryGone`, as the merged sweep reports a gone repository.
 * Otherwise its ghosts (worktrees missing on disk that nothing holds) are retired, and the
 * records kept for an unregistered platform are named.
 */
async function reconcileProject(
  codebase: EnvironmentCodebase,
  report: StaleCleanupProject
): Promise<'present' | 'gone'> {
  assertAbsoluteDefaultCwd(codebase.defaultCwd, codebase.name);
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
 * ghost is not one. findStaleEnvironments(days) only picks the candidates, by creation date and,
 * unlike the server's sweep, by conversation activity; the judgment both sweeps share decides
 * each one (cleanupStaleWorktree). The worktrees of a project whose checkout is missing are not
 * candidates; its containers still are. A project whose reconciliation or container reap
 * throws keeps what it did in its report, with the error, and the next project is swept. A
 * project whose stored path is relative stops at reconciliation, so nothing of it is touched,
 * its containers included.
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
  const reads: SweepReads = {
    readBranchPullRequests: branchPullRequestReads(),
    remoteTips: sweepRemoteTips(),
  };
  for (const [index, codebase] of codebases.entries()) {
    const checkout = checkouts[index];
    if (checkout === 'stopped') continue;
    const report = reports[index] as StaleCleanupProject;
    const candidates =
      checkout === 'present' ? stale.filter(env => env.codebase_id === codebase.codebaseId) : [];
    await sweepStaleProject(codebase, report, { candidates, days, reads });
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
  sweep: { candidates: StaleEnvironment[]; days: number; reads: SweepReads }
): Promise<void> {
  try {
    for (const env of sweep.candidates)
      report.worktrees.push(await cleanupStaleWorktree(env, codebase.defaultCwd, sweep));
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
 * project whose sweep throws, or whose stored path is relative, is reported as failed and the
 * next one still runs. A gone repository's records are released only on `releaseGone`: code
 * cannot tell a deleted repository from an unmounted disk.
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
      assertAbsoluteDefaultCwd(codebase.defaultCwd, codebase.name);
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
