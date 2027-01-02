import { z } from '@hono/zod-openapi';
import {
  nodeSkipReasonSchema as engineNodeSkipReasonSchema,
  skipCauseSchema as engineSkipCauseSchema,
} from '@archon/workflows/schemas/workflow-run';
import {
  composedNodeOriginSchema,
  nodeExecutionMetadataSchema,
} from '@archon/workflows/schemas/node-execution';

export const skipCauseSchema = engineSkipCauseSchema.meta({ id: 'SkipCause' });
export const nodeSkipReasonSchema = engineNodeSkipReasonSchema.meta({ id: 'NodeSkipReason' });

export const dagNodeSseEventSchema = z
  .object({
    type: z.literal('dag_node'),
    runId: z.string(),
    nodeId: z.string(),
    name: z.string(),
    /** Where a node that came in through an include was written; absent otherwise. */
    composed: composedNodeOriginSchema.optional(),
    status: z.enum(['running', 'completed', 'failed', 'skipped']),
    duration: z.number().optional(),
    error: z.string().optional(),
    reason: nodeSkipReasonSchema.optional(),
    cause: skipCauseSchema.optional(),
    execution: nodeExecutionMetadataSchema.optional(),
    timestamp: z.number(),
  })
  .openapi('DagNodeSseEvent');

export type DagNodeSseEvent = z.infer<typeof dagNodeSseEventSchema>;

export const workflowStepSseEventSchema = z
  .object({
    type: z.literal('workflow_step'),
    runId: z.string(),
    nodeId: z.string().openapi({
      description: "The loop node, by the id this stream's `dag_node` messages give it.",
    }),
    step: z.number().int().nonnegative().openapi({ description: '`iteration` minus 1.' }),
    total: z.number().int().nonnegative().openapi({
      description: "The loop's iteration limit on `running`; 0, for not given, on the others.",
    }),
    name: z.string(),
    status: z.enum(['running', 'completed', 'failed']),
    duration: z.number().optional(),
    iteration: z.number().int().positive().openapi({ description: 'Counts from 1.' }),
    error: z.string().optional(),
    timestamp: z.number(),
  })
  .openapi('WorkflowStepSseEvent', {
    description: 'One iteration of a loop started, completed or failed; the loop node goes on.',
  });

export type WorkflowStepSseEvent = z.infer<typeof workflowStepSseEventSchema>;

export const startsChangedSseEventSchema = z
  .object({ type: z.literal('starts_changed'), timestamp: z.number() })
  .openapi('StartsChangedSseEvent', {
    description:
      'A start, a hold or a run row may have changed, in any process: read the lists of runs and starts again. It names nothing, and it also comes for writes that changed neither.',
  });

export type StartsChangedSseEvent = z.infer<typeof startsChangedSseEventSchema>;
