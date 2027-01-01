/**
 * An operator's pause of a running run (`archon workflow pause`). The request is recorded
 * on the running run; the executor that owns it pauses the run before its next node, loop
 * round or list item (`OperatorPauseBoundary`).
 */
import { z } from 'zod';
import { actorText } from './attention-claim';
import { itemActFields, storedActSchema } from './item-act';
import { isOperatorPaused } from './pause-cause';
import type { WorkflowRun } from './workflow-run';

export const OPERATOR_PAUSE_METADATA_KEY = 'operator_pause';

/**
 * Persisted under `OPERATOR_PAUSE_METADATA_KEY`. The request writes it without
 * `pausedAt`; the executor's running-to-paused transition sets it; any resume clears the
 * whole record, so a request a gate pause overtook ends with that gate's resume.
 */
const operatorPauseRecordSchema = z.object({
  requested: storedActSchema,
  pausedAt: z.string().datetime().optional(),
});
export type OperatorPauseRecord = z.infer<typeof operatorPauseRecordSchema>;

export function readOperatorPauseRecord(
  metadata: Record<string, unknown> | undefined
): OperatorPauseRecord | undefined {
  const parsed = operatorPauseRecordSchema.safeParse(metadata?.[OPERATOR_PAUSE_METADATA_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * The operator pause a run is in, as surfaces show it: `requested` while the run still
 * runs what it had started, `paused` once the executor stopped.
 */
export const operatorPauseSchema = z.object({
  state: z.enum(['requested', 'paused']),
  requested: z.object(itemActFields),
  pausedAt: z.string().datetime().nullable(),
});
export type OperatorPause = z.infer<typeof operatorPauseSchema>;

/** The operator pause `run` is in, or null when it is in none. */
export function operatorPause(
  run: Pick<WorkflowRun, 'status'> & { metadata?: Record<string, unknown> }
): OperatorPause | null {
  const record = readOperatorPauseRecord(run.metadata);
  if (record === undefined) return null;
  if (run.status === 'running' && record.pausedAt === undefined)
    return { state: 'requested', requested: record.requested, pausedAt: null };
  if (isOperatorPaused(run) && record.pausedAt !== undefined)
    return { state: 'paused', requested: record.requested, pausedAt: record.pausedAt };
  return null;
}

/** One line for a surface that describes the run: who asked, through what, and when. */
export function describeOperatorPause(pause: OperatorPause): string {
  const { at } = pause.requested;
  const who = actorText(pause.requested);
  return pause.state === 'paused'
    ? `paused by an operator (${who}) at ${pause.pausedAt ?? at}`
    : `pause requested by an operator (${who}) at ${at}; takes effect when the running nodes, loop rounds and list items finish`;
}
