/** What POST /api/workflows/runs/:runId/resume answers when the run does not continue. */
import { z } from '@hono/zod-openapi';
import type { ResumeRefusal } from '@archon/core/operations/workflow-operations';
import { holdSchema } from '@archon/workflows/schemas/hold';
import { errorSchema } from './common.schemas';

/**
 * The status each resume refusal answers with. 409: the run conflicts with other work. For a
 * busy resource, a held item or checkout, a full run limit or a lost claim, the same request
 * can succeed once that work ends. A released checkout is final once the worktree is gone (the
 * run is restarted from its record; the message names the command) and can clear only if a
 * removal in progress fails; a missing working path is final the same way. 400: the run
 * itself cannot continue as asked, as a run holding an unknown outcome cannot by itself.
 */
export const RESUME_REFUSAL_STATUS = {
  not_resumable: 400,
  awaiting_answer: 400,
  live_owner: 400,
  owner_unreachable: 400,
  run_files_retired: 400,
  outcome_unknown: 400,
  already_continuing: 409,
  resource_busy: 409,
  item_held: 409,
  checkout_held: 409,
  run_limit_full: 409,
  held: 409,
  checkout_released: 409,
  checkout_missing: 409,
} as const satisfies Record<ResumeRefusal['kind'], 400 | 409>;

const resumeRefusalKindSchema = z.enum(
  Object.keys(RESUME_REFUSAL_STATUS) as [ResumeRefusal['kind'], ...ResumeRefusal['kind'][]]
);

/** POST /api/workflows/runs/:runId/resume 400 and 409 body. */
export const resumeWorkflowRunErrorSchema = z
  .object({
    ...errorSchema.shape,
    /** Set when the resume was refused and the run left unchanged. */
    refusal: z
      .object({
        kind: resumeRefusalKindSchema,
        /** The run that holds the item, checkout or resource. */
        holderRunId: z.string().optional(),
        /** For `held`: every hold that keeps the run. */
        holds: z.array(holdSchema).optional(),
      })
      .openapi('ResumeRefusal')
      .optional(),
  })
  .openapi('ResumeWorkflowRunError');
export type ResumeWorkflowRunError = z.infer<typeof resumeWorkflowRunErrorSchema>;
