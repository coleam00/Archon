/**
 * What the cleanup sweeps report, as schemas: the one definition of each report shape, which
 * the sweeps produce (their types are inferred here) and the isolation operations return
 * over every surface, so the two cannot drift. Plain zod and nothing else, so a test that
 * mocks a sweep's module still loads these.
 */
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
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
