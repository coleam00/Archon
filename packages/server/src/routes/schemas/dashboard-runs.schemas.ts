/**
 * The `GET /api/dashboard/runs` response: dashboard rows, each with why a binding started it.
 * Only this list reads start receipts; the attention rows stay plain `DashboardWorkflowRun`.
 */
import { z } from '@hono/zod-openapi';
import { runStartOriginSchema, startCauseSchema } from '@archon/workflows/schemas/resource-start';
import { dashboardWorkflowRunSchema, dashboardWorkflowRunSummarySchema } from './workflow.schemas';

export const START_CAUSE_SCHEMA_NAME = 'StartCause';
export const startCauseApiSchema = startCauseSchema.meta({ id: START_CAUSE_SCHEMA_NAME });
const startOriginFieldSchema = runStartOriginSchema
  .extend({
    // The same null arm as `attention`: without it the generated union erases to `unknown`.
    cause: z.union([startCauseApiSchema, z.literal(null)]).openapi({
      anyOf: [
        { $ref: `#/components/schemas/${START_CAUSE_SCHEMA_NAME}` },
        { type: 'object', nullable: true, enum: [null] },
      ],
    }),
    // The wording `startOriginText` renders, so the console shows the CLI's words for the
    // run instead of restating them.
    text: z.string(),
  })
  .openapi('RunStartOrigin')
  .nullable();

/** A run as `GET /api/dashboard/runs` lists it: a dashboard row and why a binding started it. */
export const listedWorkflowRunSchema = dashboardWorkflowRunSchema
  .extend({ start_origin: startOriginFieldSchema })
  .openapi('ListedWorkflowRun');

/** A summary dashboard run and why a binding started it. */
export const listedWorkflowRunSummarySchema = dashboardWorkflowRunSummarySchema
  .extend({ start_origin: startOriginFieldSchema })
  .openapi('ListedWorkflowRunSummary');

const dashboardRunCountsSchema = z.object({
  all: z.number(),
  running: z.number(),
  completed: z.number(),
  failed: z.number(),
  cancelled: z.number(),
  pending: z.number(),
  paused: z.number(),
});

/** GET /api/dashboard/runs response. */
export const dashboardRunsResponseSchema = z
  .object({
    runs: z.array(listedWorkflowRunSchema),
    total: z.number(),
    counts: dashboardRunCountsSchema,
  })
  .openapi('DashboardRunsResponse');

/** GET /api/dashboard/runs?view=summary response. */
export const dashboardRunsSummaryResponseSchema = z
  .object({
    runs: z.array(listedWorkflowRunSummarySchema),
    total: z.number(),
    counts: dashboardRunCountsSchema,
  })
  .openapi('DashboardRunsSummaryResponse');
