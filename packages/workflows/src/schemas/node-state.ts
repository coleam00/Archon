import { z } from 'zod';

export const nodeStateSchema = z.enum(['pending', 'running', 'completed', 'failed', 'skipped']);

export type NodeState = z.infer<typeof nodeStateSchema>;

const boundaryProvenanceSchema = z.object({
  includeId: z.string(),
  workflow: z.string(),
});

export type BoundaryProvenance = z.infer<typeof boundaryProvenanceSchema>;

const skipProvenance = { boundary: boundaryProvenanceSchema.optional() };

export const skipCauseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('condition'), expr: z.string(), ...skipProvenance }),
  z.object({ kind: z.literal('condition_parse_error'), expr: z.string(), ...skipProvenance }),
  z.object({ kind: z.literal('timeout'), ...skipProvenance }),
  z.object({ kind: z.literal('upstream_failed'), origin: z.string(), ...skipProvenance }),
  z.object({ kind: z.literal('upstream_skipped'), origin: z.string(), ...skipProvenance }),
]);

export type SkipCause = z.infer<typeof skipCauseSchema>;

export const nodeSkipReasonSchema = z.enum([
  'prior_success',
  'when_condition',
  'when_condition_parse_error',
  'trigger_rule',
  'timeout',
]);

export type NodeSkipReason = z.infer<typeof nodeSkipReasonSchema>;

/**
 * Where a node suspended, as recorded on its execution record. `child_workflow` is written
 * by a `workflow:` node waiting on its sub-run. `fan_out` is written by a fan-out that stops
 * with work left: a sub-run waits, or an operator paused the run between two items.
 * `iteration` is written by a `loop` or `loop_group` an operator paused between two rounds,
 * with the record's `loopCheckpoint`. A wait records `point: 'wait'` beside this enum.
 * `approval`, `interactive_loop` and `writeback` were written by the approval gate 0.20
 * removed; they stay so the records an older version wrote still parse.
 */
export const suspendReasonSchema = z.enum([
  'approval',
  'interactive_loop',
  'writeback',
  'child_workflow',
  'fan_out',
  'iteration',
]);
export type SuspendReason = z.infer<typeof suspendReasonSchema>;
