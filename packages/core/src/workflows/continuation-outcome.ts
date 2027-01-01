/**
 * A wake pass's outcome for one run, as `archon workflow wake --json` prints it and as a host
 * that ran a continuation itself reports it: `WakeAdmission` (`./continuation-resume`) with an
 * accepted continuation settled, and every error serialized to its message. The CLI's
 * `settle` returns this type, so a new admission kind it does not settle fails its type-check.
 */
import { resourceBlockerSchema } from '@archon/workflows/schemas/resource-start';
import { cancelledByNodeSchema } from '@archon/workflows/schemas/run-terminal-reason';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import { resumeRefusedStateSchema } from '@archon/workflows/store';
import { z } from 'zod';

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
  /** The run's user lacks a connection its workflow requires; a later wake retries a paused run. */
  outcome({ kind: z.literal('requirement_unmet'), message: z.string() }),
  /** Git does not link the run's worktree to its project; a later wake retries a paused run. */
  outcome({ kind: z.literal('checkout_unlinked'), message: z.string() }),
  /** The run's AI configuration or login cannot be used; a later wake retries a paused run. */
  outcome({ kind: z.literal('ai_not_ready'), message: z.string() }),
  outcome({ kind: z.literal('failed'), error: z.string() }),
]);
export type SettledOutcome = z.infer<typeof settledOutcomeSchema>;
