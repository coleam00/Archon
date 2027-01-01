/**
 * An operator's pause of a running run (`archon workflow pause`). The request is recorded
 * on the running run; the executor that owns it pauses the run before its next node, loop
 * round or list item (`OperatorPauseBoundary`).
 */
import { z } from 'zod';
import { claimHolderText } from './attention-claim';
import { itemActFields } from './item-act';
import { isOperatorPaused } from './pause-cause';
import type { WorkflowRun } from './workflow-run';

export const OPERATOR_PAUSE_METADATA_KEY = 'operator_pause';

// The record is written through a JSON merge, and SQLite's drops null values, so an absent
// field reads as null. A record from before `byProof` has none, and a proof a newer binary
// names reads as not said.
const storedActSchema = z
  .object({
    ...itemActFields,
    by: itemActFields.by.optional(),
    byProof: itemActFields.byProof.optional().catch(null),
    fromRun: itemActFields.fromRun.optional(),
  })
  .transform(act => ({
    ...act,
    by: act.by ?? null,
    byProof: act.byProof ?? null,
    fromRun: act.fromRun ?? null,
  }));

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

/**
 * Who asked for the pause and through what; the channel alone when nobody is named. The run
 * API serves it, because the web console cannot import the engine.
 */
export function operatorPauseWho({ by, byProof, via }: OperatorPause['requested']): string {
  return by === null ? via : `${claimHolderText(by, byProof)} via ${via}`;
}

/** One line for a surface that describes the run: who asked, through what, and when. */
export function describeOperatorPause(pause: OperatorPause): string {
  const who = operatorPauseWho(pause.requested);
  return pause.state === 'paused'
    ? `paused by an operator (${who}) at ${pause.pausedAt ?? pause.requested.at}`
    : `pause requested by an operator (${who}) at ${pause.requested.at}; takes effect when the running nodes, loop rounds and list items finish`;
}
