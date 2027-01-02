/**
 * A wake pass's outcome for one run, as `archon workflow wake --json` prints it and as a host
 * that ran a continuation itself reports it: `WakeAdmission` (`./continuation-resume`) with an
 * accepted continuation settled, and every error serialized to its message. The CLI's
 * `settle` returns this type, so a new admission kind it does not settle fails its type-check.
 */
import { continuationRefusalReasonSchema } from '@archon/workflows/schemas/continuation-refusal';
import { resourceBlockerSchema } from '@archon/workflows/schemas/resource-start';
import { cancelledByNodeSchema } from '@archon/workflows/schemas/run-terminal-reason';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import { resumeRefusedStateSchema } from '@archon/workflows/store';
import { z } from 'zod';

/** A run another Archon home continues: `host` names the machine it last ran on, when it says. */
export const otherHomeShape = {
  kind: z.literal('other_home'),
  host: z.string().optional(),
  message: z.string(),
};

const outcome = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z.object({ runId: z.string(), deferError: z.string().optional(), ...shape });

const accepted = <Shape extends z.ZodRawShape>(shape: Shape) =>
  outcome({ kind: z.literal('accepted'), ...shape });

/** How an accepted continuation that neither paused nor handed off ended. */
const endedOutcomeSchemas = [
  accepted({ status: z.literal('completed') }),
  // A cancel node's end is not a failure.
  accepted({ status: z.literal('cancelled_by_node'), cancelledByNode: cancelledByNodeSchema }),
  accepted({ status: z.literal('failed'), error: z.string() }),
] as const;
export type EndedOutcome = z.infer<(typeof endedOutcomeSchemas)[number]>;

// `kind: 'accepted'` repeats across statuses, so no single key discriminates the union.
export const settledOutcomeSchema = z.union([
  accepted({ status: z.literal('paused') }),
  ...endedOutcomeSchemas,
  accepted({
    status: z.literal('handed_off'),
    observedStatus: workflowRunStatusSchema.exclude(['failed', 'cancelled']).nullable(),
  }),
  outcome({ kind: z.literal('unavailable'), reason: z.string() }),
  outcome({ kind: z.literal('not-accepted') }),
  /** The run's resource is full; it stays paused and keeps its place as a capacity waiter. */
  outcome({
    kind: z.literal('waiting_for_capacity'),
    blocker: resourceBlockerSchema,
    message: z.string(),
  }),
  /** The run's resource is full; it stays failed or not-ready paused and holds no place. */
  outcome({
    kind: z.literal('resource_busy'),
    blocker: resourceBlockerSchema,
    refusal: resumeRefusedStateSchema.exclude(['waiting']),
    message: z.string(),
  }),
  outcome({ kind: z.literal('run_limit_full'), message: z.string() }),
  /** Attention shows a paused run refused for one of these, and a later wake retries it. */
  outcome({ kind: continuationRefusalReasonSchema, message: z.string() }),
  /** The run is another Archon home's, which continues it. */
  outcome(otherHomeShape),
  outcome({ kind: z.literal('failed'), error: z.string() }),
]);
export type SettledOutcome = z.infer<typeof settledOutcomeSchema>;
