/**
 * What the cleanup sweeps report, as schemas: the one definition of each report shape, which
 * the sweeps produce (their types are inferred here) and the isolation and run cleanup
 * operations return over every surface, so the two cannot drift. Plain zod and nothing else, so a test that
 * mocks a sweep's module still loads these.
 */
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import { RUN_FILES_KEPT_REASONS, type RunEventRetention } from '@archon/workflows/store';
import { z } from 'zod';

export const failedRunReleaseReasonSchema = z.enum(['merged', 'PR closed', 'stale']);
export type FailedRunReleaseReason = z.infer<typeof failedRunReleaseReasonSchema>;

/** A failed run whose lock a sweep released, and why. */
export const releasedFailedRunSchema = z.object({
  runId: z.string(),
  reason: failedRunReleaseReasonSchema,
});
export type ReleasedFailedRun = z.infer<typeof releasedFailedRunSchema>;

const goneRecord = { branchName: z.string(), workingPath: z.string() };

/**
 * What happened to one record of a gone repository: released (and its directory removed,
 * already gone, or kept outside the base), kept because something held it, refused for an
 * unregistered platform, or failed.
 */
export const goneCheckoutReleaseSchema = z.discriminatedUnion('kind', [
  z.object({
    ...goneRecord,
    kind: z.literal('released'),
    directory: z.enum(['removed', 'already-gone', 'kept-outside-base']),
  }),
  z.object({ ...goneRecord, kind: z.literal('held'), reason: z.string() }),
  z.object({ ...goneRecord, kind: z.literal('refused'), reason: z.string() }),
  z.object({ ...goneRecord, kind: z.literal('failed'), error: z.string() }),
]);
export type GoneCheckoutRelease = z.infer<typeof goneCheckoutReleaseSchema>;

/**
 * The records of a repository whose checkout is missing, kept and not checked: code cannot
 * tell a deleted repository from an unmounted disk. `reason` says why; `release` is the one
 * operation call, with its input, that releases them on the operator's request.
 */
export const keptGoneCheckoutsSchema = z.object({
  reason: z.string(),
  release: z.object({
    operation: z.literal('isolationCleanupMerged'),
    input: z.object({ releaseGone: z.literal(true) }),
  }),
  environments: z.array(z.object(goneRecord)),
});
export type KeptGoneCheckouts = z.infer<typeof keptGoneCheckoutsSchema>;

/** What a merged sweep of one codebase did, by branch. */
export const cleanupOperationResultSchema = z.object({
  errors: z.array(z.object({ branchName: z.string(), error: z.string() })),
  removed: z.array(z.string()),
  warnings: z.array(z.object({ branchName: z.string(), message: z.string() })),
  /** What a removal reports that needs no action, such as a remote branch it kept. */
  notes: z.array(z.object({ branchName: z.string(), message: z.string() })),
  skipped: z.array(z.object({ branchName: z.string(), reason: z.string() })),
  /** Removed environments that a failed run no longer locked. */
  releasedFailedRuns: z.array(releasedFailedRunSchema.extend({ branchName: z.string() })),
});
export type CleanupOperationResult = z.infer<typeof cleanupOperationResultSchema>;

/**
 * One codebase's merged cleanup: swept, or, because its checkout is gone, not checked
 * (`released: false`) or released on the operator's `releaseGone` (`released: true`).
 */
export const mergedCleanupOutcomeSchema = z.union([
  z.object({ kind: z.literal('swept'), result: cleanupOperationResultSchema }),
  keptGoneCheckoutsSchema.extend({
    kind: z.literal('repository-gone'),
    released: z.literal(false),
  }),
  z.object({
    kind: z.literal('repository-gone'),
    released: z.literal(true),
    releases: z.array(goneCheckoutReleaseSchema),
  }),
]);
export type MergedCleanupOutcome = z.infer<typeof mergedCleanupOutcomeSchema>;

/** What a merged cleanup of every project came to. */
export const mergedCleanupTotalsSchema = z.object({
  cleaned: z.number(),
  skipped: z.number(),
  failed: z.number(),
  /** Records of a gone repository left as they were: nothing checked them. */
  notChecked: z.number(),
});
export type MergedCleanupTotals = z.infer<typeof mergedCleanupTotalsSchema>;

/**
 * An active container environment and the run that owns it: `runStatus` is null for an
 * orphan, and `lookup-failed` when the owning run could not be read.
 */
export const containerEnvSummarySchema = z.object({
  envId: z.string(),
  codebaseName: z.string(),
  workingPath: z.string(),
  ageDays: z.number(),
  runId: z.string().nullable(),
  runStatus: z.union([workflowRunStatusSchema, z.literal('lookup-failed')]).nullable(),
});
export type ContainerEnvSummary = z.infer<typeof containerEnvSummarySchema>;

/** What a container reap did, by environment id. */
export const containerCleanupReportSchema = z.object({
  removed: z.array(z.string()),
  skipped: z.array(z.object({ id: z.string(), reason: z.string() })),
  errors: z.array(z.object({ id: z.string(), error: z.string() })),
});
export type ContainerCleanupReport = z.infer<typeof containerCleanupReportSchema>;

/** Which kind of file a run writes: its artifacts, its log, or its frozen workflow source. */
export const runFileKindSchema = z.enum(['artifacts', 'logs', 'source']);
export type RunFileKind = z.infer<typeof runFileKindSchema>;

/** A path that is not where its name says: listed, never followed, measured or removed. */
export const linkedPathSchema = z.object({ path: z.string(), linksTo: z.string() });
export type LinkedPath = z.infer<typeof linkedPathSchema>;

const orphanRunFile = {
  path: z.string(),
  bytes: z.number(),
  /** The project root the path belongs to. */
  project: z.string(),
  /** Which kind of run file it is; a source store entry is `source`. */
  file: runFileKindSchema,
};

export const orphanRunFileSchema = z.object({
  ...orphanRunFile,
  /** A run's own path, or a shared source store entry no kept run links to. */
  kind: z.enum(['run', 'source-entry']),
});
export type OrphanRunFile = z.infer<typeof orphanRunFileSchema>;

/** What the orphan scan (`findOrphanRunFiles`) found. */
export const orphanRunFilesSchema = z.object({
  orphans: z.array(orphanRunFileSchema),
  /**
   * Paths that are not where their names say (`containment`), never followed or removed:
   * owner directories, project roots and run directories left unscanned, and run-id paths,
   * owned or not, that are or hold links out of the workspace (`removalCandidate`).
   */
  linked: z.array(linkedPathSchema),
  /**
   * Paths no run or waiting start owns that changed within `ORPHAN_MIN_AGE_MS`, left for now,
   * and when (an ISO time) the last of them is old enough to list. A removal that failed part way changes
   * its path, so its leftovers land here first.
   */
  deferred: z.object({
    paths: z.array(z.object(orphanRunFile)),
    readyAt: z.string().nullable(),
  }),
  /**
   * Run-id paths that could not be classified (`removalCandidate` failed, such as a link
   * cycle, or a folder that a run which may still be live has locked), with the error.
   * Nothing is listed for them, so nothing removes them, and the scan goes on with the other
   * runs, as retention does per run.
   */
  failed: z.array(z.object({ path: z.string(), file: runFileKindSchema, error: z.string() })),
});
export type OrphanRunFiles = z.infer<typeof orphanRunFilesSchema>;

/**
 * Why a retention pass left a run's files: a store guard, a path of it that is a link the
 * pass does not follow (`containment`), or a database other Archon homes may share
 * (`runRetentionPass` decides that once per pass, and on such a database it replaces a
 * store guard's reason).
 */
export const retentionKeptReasonSchema = z.enum([
  ...RUN_FILES_KEPT_REASONS,
  'outside_workspace',
  'shared_database',
]);
export type RetentionKeptReason = z.infer<typeof retentionKeptReasonSchema>;

/**
 * Why a pass could not find an eligible run's files: no storage root can be built for it
 * (no trusted root, or an id that is not a run id).
 */
export const retentionUnlocatedReasonSchema = z.enum(['no_storage_root']);
export type RetentionUnlocatedReason = z.infer<typeof retentionUnlocatedReasonSchema>;

/** What one retention pass (`runRetentionPass`) did, or in a dry run would do. */
export const retentionReportSchema = z.object({
  days: z.number(),
  /**
   * False for a dry run: the bytes are what the pass would free, and nothing was removed. A
   * dry run checks each path can be removed, so a path removal would refuse is in `failed`
   * and its bytes are not counted. To look inside a folder the run locked, it opens the folder
   * and puts its mode back.
   */
  applied: z.boolean(),
  /**
   * Per project storage root, the runs whose files were (or would be) all removed, and the
   * bytes removed, counting those of a run whose removal failed part way. `byKind` splits
   * `bytes` by the kind of run file; the shared source store entries a pass frees are
   * `source`.
   */
  projects: z.array(
    z.object({
      root: z.string(),
      runs: z.number(),
      bytes: z.number(),
      byKind: z.record(runFileKindSchema, z.number()),
      /** The run paths that are (or would be) gone after the pass; `byKind` counts their bytes. */
      runPaths: z.array(z.string()),
      /**
       * In a dry run, the shared source store entries the sweep of this project would free.
       * An applied pass lists none: its sweep renames each entry aside before removing it.
       */
      sourceEntries: z.array(z.string()),
    })
  ),
  /** Runs past the window whose files stay, with why. */
  kept: z.array(
    z.object({
      runId: z.string(),
      reason: retentionKeptReasonSchema,
      detail: z.string().optional(),
    })
  ),
  /**
   * Paths that could not be checked, removed or measured, with the run and the error. A run
   * with a failed path is not counted in `projects`; the run id stands in for a path that
   * could not be built. A failure of a project's shared source store belongs to no one run.
   */
  failed: z.array(z.object({ runId: z.string().optional(), path: z.string(), error: z.string() })),
  /** Runs whose files this pass could not find, with why; none of them is marked retired. */
  unlocated: z.array(z.object({ runId: z.string(), reason: retentionUnlocatedReasonSchema })),
  /**
   * Event rows of runs past the window that were (or would be) removed for good; a failure
   * part way is in `failed` under the path `events`, with the rows removed before it here.
   * The file store keeps every event: its logs are append-only.
   */
  events: z.union([
    z.object({ removed: z.number() }),
    z.object({ kept: z.literal('append_only_store') }),
  ]),
});
export type RetentionReport = z.infer<typeof retentionReportSchema>;

/** Convert a store event-retention result into the public cleanup report shape. */
export function eventRetentionReport(counted: RunEventRetention): RetentionReport['events'] {
  return counted.kind === 'append_only'
    ? { kept: 'append_only_store' }
    : { removed: counted.events };
}
