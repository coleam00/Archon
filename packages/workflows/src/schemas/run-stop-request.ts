/**
 * A request to stop a running run, from anyone but the executor that owns it: an operator's
 * cancel (`archon workflow cancel`) or abandon of a run above it, or the parent whose fan-out
 * no longer has its item. It is recorded on the running run; the executor that owns the run
 * stops its nodes, ends what they left running (holding the run when that cannot be confirmed
 * gone), and records `cancelled` itself. Until then the run stays `running`, so admission keeps
 * counting it, and surfaces show it stopping.
 */
import { z } from 'zod';
import type { WorkflowRun } from './workflow-run';

export const STOP_REQUEST_METADATA_KEY = 'stop_requested';

/** Persisted under `STOP_REQUEST_METADATA_KEY`; any resume clears it (`resumeTransition`). */
export const runStopRequestSchema = z.object({
  at: z.string().datetime(),
  /** Who asked, as the cancel or abandon recorded them; null when nobody said, or the engine did. */
  by: z.string().nullable(),
  /** `fan_out_orphan`: the sub-run's item left its parent's `fan_out:` list. */
  reason: z.enum(['operator', 'fan_out_orphan']),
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
 * A run's status as a surface shows it: `running, stopping since <at>` while a stop request
 * waits for its executor, else the status itself.
 */
export function runStatusText(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): string {
  const stop = runStopRequest(run);
  return stop === undefined ? run.status : `${run.status}, stopping since ${stop.at}`;
}

/** The stop request a running run carries: it is stopping. Undefined otherwise. */
export function runStopRequest(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): RunStopRequest | undefined {
  return run.status === 'running' ? readRunStopRequest(run.metadata) : undefined;
}
