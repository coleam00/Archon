/**
 * What the `runResume` operation (`./run-operations`) takes and answers: the run to resume, the
 * finished steps of it to do again, and the runs it continued. Which steps can be done again is
 * the engine's to decide (`planRerun`).
 */
import type { RecordSurface } from '@archon/workflows/schemas/record-surface';
import type { RerunRequest } from '@archon/workflows/schemas/run-rerun';
import { workflowRunStatusSchema } from '@archon/workflows/schemas/run-status';
import type { IWorkflowStore } from '@archon/workflows/store';
import { z } from 'zod';
import { itemAct } from './item-act';
import type { RunActor } from './run-authorization';
import { RUN_TARGET_NEEDED, runTargetByItemSchema, runTargetByRunSchema } from './run-target';

const rerunFields = {
  rerun: z
    .array(z.string().trim().min(1))
    .min(1)
    .optional()
    .describe(
      'Finished steps to do again, with everything that depends on them; every other result is kept. Only an agent, bash or script step outside a loop'
    ),
  reason: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('With rerun: why the steps are done again, recorded with who asked'),
};

export const runResumeInputSchema = z
  .union([runTargetByRunSchema.extend(rerunFields), runTargetByItemSchema.extend(rerunFields)], {
    error: RUN_TARGET_NEEDED,
  })
  .refine(input => !(input.rerun !== undefined && 'all' in input && input.all === true), {
    message: 'Use rerun for one run, not with all',
  })
  .superRefine(({ rerun, reason }, ctx) => {
    // Reported as a key left out, so each surface names it in its own words.
    if (reason !== undefined && rerun === undefined)
      ctx.addIssue({ code: 'invalid_type', expected: 'array', input: rerun, path: ['rerun'] });
  });

/** The request to do steps again in `input`, recorded as asked by `actor` now; none without `rerun`. */
export async function rerunRequestOf(
  store: Pick<IWorkflowStore, 'getWorkflowRun'>,
  { rerun, reason }: z.infer<typeof runResumeInputSchema>,
  actor: RunActor,
  via: RecordSurface
): Promise<RerunRequest | undefined> {
  if (rerun === undefined) return undefined;
  const requested = { at: new Date().toISOString(), ...(await itemAct(store, actor, via)) };
  return { steps: rerun, reason: reason ?? null, requested };
}

/** A run resume continued: it is executing again, from the status it had (`from`). */
export const runResumedSchema = z.object({
  runId: z.string(),
  workflowName: z.string(),
  from: workflowRunStatusSchema,
});
export type RunResumed = z.infer<typeof runResumedSchema>;

export const runResumeResultSchema = z.object({
  /** Each run resumed, in start order. */
  runs: z.array(runResumedSchema),
});
