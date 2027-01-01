/**
 * What a run waits for, as a document names it: the wait it is paused at, the resource other runs
 * keep it out of, and the resume a failed run waits for. It reads the row alone; who has to act on
 * a wait, and the ref that answers a question, is attention's to say (`run-needs.ts`).
 */
import { z } from 'zod';
import { capacityWaitSchema, type CapacityWait } from './capacity-wait';
import { eventWaitRef } from './run-queue-items';
import {
  pausedWait,
  pendingScheduledResume,
  scheduledWorkflowResumeSchema,
  workflowWaitStepName,
  type WorkflowWaitContext,
} from './schemas/run-wait';
import type { WorkflowRun } from './schemas/workflow-run';

const waitFields = {
  /** The node that waits; for one in a loop, `<loop>.<node>`. */
  node: z.string(),
  since: z.string().datetime(),
};
const until = z.string().datetime();

const runWaitSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('question'),
    ...waitFields,
    /** When the question expires; null when it does not. */
    deadline: z.string().datetime().nullable(),
    /** Set once it was answered and the run is still to continue. */
    answeredAt: z.string().datetime().nullable(),
  }),
  z.object({ kind: z.literal('usage_limit'), ...waitFields, until }),
  z.object({
    kind: z.literal('event'),
    ...waitFields,
    event: z.string(),
    until,
    /** Set once the event arrived and the run is still to continue. */
    signaledAt: z.string().datetime().nullable(),
  }),
  z.object({ kind: z.literal('time'), ...waitFields, until }),
  z.object({
    kind: z.literal('sub_runs'),
    ...waitFields,
    runIds: z.array(z.string()),
    /** Fan-out items that have no run yet. */
    unspawnedItems: z.number().int(),
  }),
]);
type RunWait = z.infer<typeof runWaitSchema>;

const { resumeAt, deadlineAt, attempt, maxAttempts } = scheduledWorkflowResumeSchema.shape;

export const runWaitsSchema = z.object({
  /** What the run is paused at; null for a run paused at no wait, such as by an operator. */
  on: runWaitSchema.nullable(),
  /** The ref that signals the event in `on`; null for every other wait. */
  ref: z.string().nullable(),
  /** The resource other runs keep the run out of, though it is ready to continue. */
  capacity: capacityWaitSchema.nullable(),
  /** The resume a run that failed on a usage limit waits for. */
  resume: z.object({ resumeAt, deadlineAt, attempt, maxAttempts }).nullable(),
});
type RunWaits = z.infer<typeof runWaitsSchema>;

/** What `run` waits for; `capacity` is what `readCapacityWaitNow` read, null too when unread. */
export function runWaits(run: WorkflowRun, capacity: CapacityWait | null): RunWaits {
  const wait = pausedWait(run);
  const resume = pendingScheduledResume(run);
  return {
    on: wait === undefined ? null : runWait(wait),
    ref: eventWaitRef(run) ?? null,
    capacity,
    resume:
      resume === undefined
        ? null
        : {
            resumeAt: resume.resumeAt,
            deadlineAt: resume.deadlineAt,
            attempt: resume.attempt,
            maxAttempts: resume.maxAttempts,
          },
  };
}

function runWait(wait: WorkflowWaitContext): RunWait {
  const at = { node: workflowWaitStepName(wait), since: wait.waitingSince };
  switch (wait.kind) {
    case 'attention':
      return {
        kind: 'question',
        ...at,
        deadline: wait.deadlineAt ?? null,
        answeredAt: wait.answeredAt ?? null,
      };
    case 'quota':
      return { kind: 'usage_limit', ...at, until: wait.resumeAt };
    case 'event':
      return {
        kind: 'event',
        ...at,
        event: wait.event,
        until: wait.resumeAt,
        signaledAt: wait.signaledAt ?? null,
      };
    case 'time':
      return { kind: 'time', ...at, until: wait.resumeAt };
    case 'children':
      return {
        kind: 'sub_runs',
        ...at,
        runIds: wait.childRunIds,
        unspawnedItems: wait.unspawnedItems ?? 0,
      };
  }
}
