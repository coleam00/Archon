/**
 * An end: the statement that nothing more will happen on an item, made by an operator or, for
 * an outcome a workflow lists in `returns.ends`, by the engine as the run completes (`via:
 * engine`, from that run). It is a fact about the item, like a ruling; nothing records one by
 * age. It holds until work starts on the item again: a new step, a start of a step queued on
 * the item, or a resume of one of its steps. A run of a workflow that observes the item is no
 * step, and a binding not yet prepared opens the end only once it is prepared as a step.
 * Opening the item writes nothing; the rule reads the runs and starts that exist now. While
 * it holds, the item is at rest and its stop is not in the attention queue.
 */
import { z } from 'zod';
import { itemActFields } from './item-act';
import { workflowRunStatusSchema } from './run-status';
import { withdrawCommand } from '../trigger-commands';

export const itemEndSchema = z.object({
  kind: z.literal('ended'),
  id: z.string().min(1),
  reason: z.string().min(1),
  ...itemActFields,
});
export type ItemEnd = z.infer<typeof itemEndSchema>;

/** An end row the store could not read; the rest of the item still reads. */
export const itemEndDegradedSchema = z.object({
  type: z.literal('degraded'),
  reason: z.literal('end_unreadable'),
  endId: z.string(),
});
export type ItemEndDegraded = z.infer<typeof itemEndDegradedSchema>;

/**
 * What keeps an item from being ended: work on it that is still active or waiting. `run`
 * is one of the item's steps or a run below one of them; `queued_start` a start of a step.
 */
export const itemEndBlockerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('run'),
    runId: z.string(),
    status: workflowRunStatusSchema,
  }),
  z.object({ kind: z.literal('queued_start'), requestId: z.string() }),
  z.object({ kind: z.literal('open_ask'), ref: z.string() }),
  z.object({ kind: z.literal('open_wait'), runId: z.string() }),
]);
export type ItemEndBlocker = z.infer<typeof itemEndBlockerSchema>;

/** What the blocker is, as one clause naming item `key`: `Run r on item k is running`. */
export function blockerSubject(key: string, blocker: ItemEndBlocker): string {
  switch (blocker.kind) {
    case 'run':
      return `Run ${blocker.runId} on item ${key} is ${blocker.status}`;
    case 'queued_start':
      return `Start ${blocker.requestId} on item ${key} is queued`;
    case 'open_ask':
      return `Ask ${blocker.ref} on item ${key} is open`;
    case 'open_wait':
      return `Run ${blocker.runId} left an open wait on item ${key}`;
  }
}

function blockerText(key: string, blocker: ItemEndBlocker): string {
  const subject = blockerSubject(key, blocker);
  switch (blocker.kind) {
    case 'run':
      return `${subject}; let it end, or cancel or abandon it first.`;
    case 'queued_start':
      return `${subject}; \`${withdrawCommand(blocker.requestId)}\` withdraws it.`;
    case 'open_ask':
      return `${subject}; answer or withdraw it in \`archon workflow attention\`.`;
    case 'open_wait':
      return `${subject}; withdraw it in \`archon workflow attention\`.`;
  }
}

/** The item has work that is still active or waiting; an item is ended only when it has none. */
export class ItemEndRefusedError extends Error {
  constructor(
    readonly key: string,
    readonly blocker: ItemEndBlocker
  ) {
    super(`${blockerText(key, blocker)} An item is ended only while nothing on it is active.`);
    this.name = 'ItemEndRefusedError';
  }
}
