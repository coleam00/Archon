/**
 * An operator's request, on a resume, to do finished steps again with everything that depends on
 * them. It is stored as the `data` of the run's `workflow_rerun_requested` event, which the
 * resume's claim writes (`resumeTransition`). `planRerun` decides what runs again for it.
 */
import { z } from 'zod';
import { actorText } from './attention-claim';
import { itemActFields, storedActSchema } from './item-act';
import type { WorkflowEventRow } from './workflow-event';

export const RERUN_REQUESTED_EVENT_TYPE = 'workflow_rerun_requested';

const rerunFields = {
  /** The steps the operator named; what depends on them runs again too. */
  steps: z.array(z.string().min(1)).min(1),
  /** Why, in the operator's words; null when they gave no reason. */
  reason: z.string().nullable(),
};

export const rerunRequestSchema = z.object({ ...rerunFields, requested: storedActSchema });
export type RerunRequest = z.infer<typeof rerunRequestSchema>;

/** The request as a read of the run answers it. */
export const runRerunSchema = z.object({ ...rerunFields, requested: z.object(itemActFields) });

/** The requests a run's events hold, oldest first. One that cannot be read is left out. */
export function readRerunRequests(
  events: readonly Pick<WorkflowEventRow, 'event_type' | 'data'>[]
): RerunRequest[] {
  return events.flatMap(({ event_type, data }) => {
    if (event_type !== RERUN_REQUESTED_EVENT_TYPE) return [];
    const parsed = rerunRequestSchema.safeParse(data);
    return parsed.success ? [parsed.data] : [];
  });
}

/** One line for a surface that describes the run: the steps, who asked, through what, when and why. */
export function describeRerunRequest({ steps, reason, requested }: RerunRequest): string {
  return (
    `${steps.join(', ')} and what depends on ${steps.length === 1 ? 'it' : 'them'}, ` +
    `asked by ${actorText(requested)} at ${requested.at}${reason === null ? '' : `: ${reason}`}`
  );
}
