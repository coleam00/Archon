/**
 * A run's own fields as every read of a run lists them: each run of an item read
 * (`itemRunSchema` extends them), of the run list (`run-summary.ts`) and of the ended-run list,
 * and `runResult()` (`run-result-document.ts`).
 */
import { z } from 'zod';
import { runPack, runPackSchema } from './run-pack';
import { readRunStopReason } from './schemas/run-metadata';
import {
  cancelledByNodeSchema,
  readCancelledByNode,
  runStopReasonSchema,
} from './schemas/run-terminal-reason';
import { workflowRunStatusSchema } from './schemas/run-status';
import { registeredProjectSchema } from './schemas/registered-project';
import { parseRunUsage } from './schemas/run-usage';
import { displayedRunOutcome, type WorkflowRun } from './schemas/workflow-run';

/**
 * The project of a listed run. `key` is null for a registered project with no key of its own (a
 * stored path such as `.`), as `projectList` reports it.
 */
export const listedProjectSchema = registeredProjectSchema.extend({ key: z.string().nullable() });
export type ListedProject = z.infer<typeof listedProjectSchema>;

/** The totals stored on a run's row: until the run ends, null or left from when it last stopped. */
export const runRowSpendSchema = z.object({
  usd: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
});

export function runRowSpend(run: Pick<WorkflowRun, 'metadata'>): z.infer<typeof runRowSpendSchema> {
  const usage = parseRunUsage(run.metadata);
  return {
    usd: usage.costUsd ?? null,
    inputTokens: usage.tokens?.input ?? null,
    outputTokens: usage.tokens?.output ?? null,
  };
}

export const runFieldsSchema = z.object({
  id: z.string(),
  /** The name the run started under: `owner/plugin:<entrypoint>` for an installed pack's workflow. */
  workflow: z.string(),
  /** Match your own pack's runs by `pack.key` and `pack.workflow`; null outside a pack or on older runs. */
  pack: runPackSchema.nullable(),
  status: workflowRunStatusSchema,
  /** The outcome the run completed with, of either form; null until it completes. */
  outcome: z.string().nullable(),
  startedAt: z.string().datetime(),
  /** Null while the run has not ended. */
  completedAt: z.string().datetime().nullable(),
  /** The run's own `cancel:` node that ended it, and its reason; null for every other run. */
  cancelledByNode: cancelledByNodeSchema.nullable(),
  /**
   * Why the run stopped, as its owning process recorded it; `signal` when a signal stopped it.
   * Absent when none was recorded. A failed run that was abandoned later can keep it, so read it
   * with `status`.
   */
  stopReason: runStopReasonSchema.pick({ reason: true, signal: true }).optional(),
});

export function runFields(run: WorkflowRun): z.infer<typeof runFieldsSchema> {
  const stop = readRunStopReason(run.metadata);
  return {
    id: run.id,
    workflow: run.workflow_name,
    pack: runPack(run),
    status: run.status,
    outcome: displayedRunOutcome(run),
    startedAt: run.started_at.toISOString(),
    completedAt: run.completed_at?.toISOString() ?? null,
    cancelledByNode: readCancelledByNode(run.metadata) ?? null,
    ...(stop === undefined
      ? {}
      : {
          stopReason: {
            reason: stop.reason,
            ...(stop.signal === undefined ? {} : { signal: stop.signal }),
          },
        }),
  };
}
