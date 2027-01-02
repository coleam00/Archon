/**
 * What is shown beside a stop: what else stopped in its project around then, and the run that
 * caused it with what it handed over. Everything in it is recorded; nothing says that two stops
 * have one cause. `../stop-facts.ts` reads it and `../stop-facts-text.ts` words it.
 */
import { z } from 'zod';
import { startCauseSchema } from './resource-start';
import { workflowRunStatusSchema } from './run-status';

const failedRunStopSchema = z.object({
  kind: z.literal('run_failed'),
  runId: z.string(),
  /** Null, as `item` and `error` are, when the run does not read. */
  workflow: z.string().nullable(),
  /** The key of its item. */
  item: z.string().nullable(),
  at: z.string().datetime(),
  /** Why it failed, as attention says it; null when it recorded no reason. */
  error: z.string().nullable(),
});

export const refusedStartStopSchema = z.object({
  kind: z.literal('refused_start'),
  startId: z.string().nullable(),
  receiptId: z.string(),
  bindingId: z.string(),
  workflow: z.string().nullable(),
  item: z.string().nullable(),
  at: z.string().datetime(),
  /** Why it was refused, as attention says it; null when its refusal does not read. */
  error: z.string().nullable(),
});
export type RefusedStartStop = z.infer<typeof refusedStartStopSchema>;

const stopNearbySchema = z.discriminatedUnion('kind', [
  failedRunStopSchema,
  refusedStartStopSchema,
]);
export type StopNearby = z.infer<typeof stopNearbySchema>;

const stopsAroundSchema = z.object({
  /** The window, both ends in it; `runListEnded` with `failed` lists all of it. */
  from: z.string().datetime(),
  to: z.string().datetime(),
  /** How many there are; `stops` holds the nearest in time, oldest first. */
  total: z.number().int().nonnegative(),
  stops: z.array(stopNearbySchema),
});
export type StopsAround = z.infer<typeof stopsAroundSchema>;

/** The causes of a start that are a run (`startCauseSchema`). */
const runCauseKinds = startCauseSchema.options.flatMap(({ shape }) =>
  'runId' in shape ? [shape.kind.value] : []
);

const causingRunSchema = z.object({
  /** The refused start it caused; null when it caused the run that stopped. */
  start: z
    .object({
      startId: z.string().nullable(),
      receiptId: z.string(),
      bindingId: z.string(),
      workflow: z.string().nullable(),
    })
    .nullable(),
  how: z.enum(runCauseKinds),
  /** The node that fired the start, with `run_fired`, when it was recorded. */
  node: z.string().optional(),
  runId: z.string(),
  /** Null, as every field from here to `summary` is, when the run was deleted or does not read. */
  workflow: z.string().nullable(),
  status: workflowRunStatusSchema.nullable(),
  outcome: z.string().nullable(),
  /** Why it failed, when it did. */
  error: z.string().nullable(),
  /** The summary it declared (`returns.summary`); null when it recorded none. */
  summary: z.string().nullable(),
  /** What it handed over, an empty value as ''; null when the stored start does not read. */
  inputs: z.array(z.object({ name: z.string(), value: z.string() })).nullable(),
});
export type CausingRun = z.infer<typeof causingRunSchema>;

export const stopFactsSchema = z
  .object({
    /**
     * The other failed runs, sub-runs included, and refused starts of the project within a few
     * minutes of the stop, as they stand when it is read: a start refused then also when it was
     * retried, withdrawn or replaced since, and a failed run until it is resumed. Null for a stop
     * in no registered project.
     */
    around: stopsAroundSchema.nullable(),
    /**
     * The run whose end, failure, settled asks, step or restart caused the run that stopped, and the
     * one that caused each refused start the stop shows. Empty when no run did.
     */
    causedBy: z.array(causingRunSchema).nullable(),
    /** The parts that could not be read: each is null here, whatever it would say. */
    unread: z.array(z.enum(['around', 'causedBy'])),
  })
  .meta({
    id: 'AttentionStopFacts',
    description:
      'What is recorded beside a stop: `around`, what else failed or was refused in the project within a few minutes of it, and `causedBy`, the run that caused it, and each refused start it shows, with its outcome, summary and the inputs it handed over. It says what stopped at the time, never that the stops have one cause. Errors, the summary and inputs are masked, and long ones shortened. The attention stream and feed do not send an item again when only this changed: read the item by its ref to see it as it is now.',
  });
export type StopFacts = z.infer<typeof stopFactsSchema>;

/** On an attention item for something that stopped; this version always sets it. */
export const stopFactsField = { facts: stopFactsSchema.optional() };

/**
 * An attention item without the facts beside it, to tell whether the item itself changed: each new
 * failure in a burst changes the facts of every other stop in it.
 */
export function withoutStopFacts(item: object | undefined): object | undefined {
  if (item === undefined || !('facts' in item)) return item;
  const { facts: _facts, ...own } = item;
  return own;
}
