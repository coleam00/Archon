/**
 * An operator's request (`archon workflow cancel`) to stop a run a live process executes, or a
 * sub-run below it. It is recorded on the run; the executor that owns the run stops its nodes,
 * ends what they left running (holding the run when that cannot be confirmed gone), and records
 * `cancelled` itself. Until then the run keeps its status, so admission keeps counting it, and
 * surfaces show it stopping: also a paused run, whose gate paused the row while a node beside
 * it still ran.
 */
import { z } from 'zod';
import type { WorkflowRun } from './workflow-run';

export const STOP_REQUEST_METADATA_KEY = 'stop_requested';

/** Persisted under `STOP_REQUEST_METADATA_KEY`; any resume clears it (`resumeTransition`). */
export const runStopRequestSchema = z.object({
  at: z.string().datetime(),
  /** Who asked, as the cancel recorded them; null when nobody said. */
  by: z.string().nullable(),
});
export type RunStopRequest = z.infer<typeof runStopRequestSchema>;

/** The stop request recorded in `metadata`, whatever the run's status now. */
export function readRunStopRequest(
  metadata: Record<string, unknown> | undefined
): RunStopRequest | undefined {
  const parsed = runStopRequestSchema.safeParse(metadata?.[STOP_REQUEST_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * A run's status as a surface shows it: `running, stopping since <at>` or `paused, stopping
 * since <at>` while a stop request waits for its executor, else the status itself.
 */
export function runStatusText(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): string {
  const stop = runStopRequest(run);
  return stop === undefined ? run.status : `${run.status}, stopping since ${stop.at}`;
}

/**
 * The stop request an unfinished run carries: it is stopping. The one answer to whether a run
 * was asked to stop. Undefined for an ended run, which may keep the record.
 */
export function runStopRequest(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): RunStopRequest | undefined {
  return run.status === 'running' || run.status === 'paused'
    ? readRunStopRequest(run.metadata)
    : undefined;
}
